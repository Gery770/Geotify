// music-service: Spotify search, the song playing in each zone, votes on it,
// song requests, and automatic takeover. Mounted by the gateway at /api/music.
import {
  createApp, finish, start, ah, query, tx, config, HttpError,
  requireAuth, optionalAuth, requirePresence, readLocation, isInsideClaim, intParam,
} from '../common/index.js';

const SERVICE = 'music';
const app = createApp(SERVICE);

// --- Spotify -------------------------------------------------------------
// Search uses the Client Credentials flow (an app-only token), so users never
// have to log in to Spotify here and the Development Mode user cap doesn't
// apply. Without credentials, users can still paste a Spotify track link: we
// look it up through Spotify's public oEmbed endpoint, which needs no key.

const SPOTIFY_ID = process.env.SPOTIFY_CLIENT_ID || '';
const SPOTIFY_SECRET = process.env.SPOTIFY_CLIENT_SECRET || '';
const spotifyEnabled = Boolean(SPOTIFY_ID && SPOTIFY_SECRET);

let spotifyToken = null; // { value, expiresAt }

async function getSpotifyToken() {
  if (spotifyToken && spotifyToken.expiresAt > Date.now() + 30_000) return spotifyToken.value;
  const res = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(`${SPOTIFY_ID}:${SPOTIFY_SECRET}`).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
  });
  if (!res.ok) throw new HttpError(502, `Spotify login failed (${res.status}). Check the client ID and secret.`);
  const data = await res.json();
  spotifyToken = { value: data.access_token, expiresAt: Date.now() + data.expires_in * 1000 };
  return spotifyToken.value;
}

async function spotifyGet(path) {
  const token = await getSpotifyToken();
  const res = await fetch(`https://api.spotify.com/v1${path}`, { headers: { Authorization: `Bearer ${token}` } });
  if (res.status === 401) spotifyToken = null;
  if (!res.ok) throw new HttpError(502, `Spotify returned ${res.status}`);
  return res.json();
}

function simplifyTrack(t) {
  return {
    id: t.id,
    name: t.name,
    artist: (t.artists || []).map((a) => a.name).join(', '),
    image: t.album?.images?.at(-1)?.url || t.album?.images?.[0]?.url || null,
  };
}

const TRACK_ID_RE = /^[A-Za-z0-9]{22}$/;

/** Accept a bare ID, an open.spotify.com/track/... link, or a spotify:track:... URI. */
function parseTrackId(input) {
  const s = String(input || '').trim();
  if (TRACK_ID_RE.test(s)) return s;
  const m = s.match(/(?:open\.spotify\.com\/(?:intl-[a-z-]+\/)?track\/|spotify:track:)([A-Za-z0-9]{22})/);
  return m ? m[1] : null;
}

const trackCache = new Map();

/** Look up track details on the server, so names shown to everyone can't be faked. */
async function resolveTrack(trackId) {
  if (!TRACK_ID_RE.test(trackId || '')) throw new HttpError(400, 'Invalid Spotify track');
  if (trackCache.has(trackId)) return trackCache.get(trackId);
  let track = null;
  if (spotifyEnabled) {
    try {
      track = simplifyTrack(await spotifyGet(`/tracks/${trackId}`));
    } catch (err) {
      console.warn(`[${SERVICE}] track lookup via API failed, trying oEmbed: ${err.message}`);
    }
  }
  if (!track) {
    const url = `https://open.spotify.com/oembed?url=${encodeURIComponent(`https://open.spotify.com/track/${trackId}`)}`;
    const res = await fetch(url);
    if (!res.ok) throw new HttpError(404, "Couldn't find that track on Spotify");
    const data = await res.json();
    track = { id: trackId, name: data.title || 'Unknown track', artist: '', image: data.thumbnail_url || null };
  }
  trackCache.set(trackId, track);
  return track;
}

app.get('/status', (req, res) => {
  res.json({ spotifySearch: spotifyEnabled, takeoverMargin: config.takeoverMargin });
});

app.get('/search', ah(async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) return res.json({ tracks: [] });
  // A pasted link works with or without API credentials.
  const pastedId = parseTrackId(q);
  if (pastedId) return res.json({ tracks: [await resolveTrack(pastedId)] });
  if (!spotifyEnabled) {
    throw new HttpError(503, 'Spotify search is not configured on this server. Paste a Spotify track link instead.');
  }
  const data = await spotifyGet(`/search?type=track&limit=10&q=${encodeURIComponent(q)}`);
  const tracks = (data.tracks?.items || []).filter(Boolean).map(simplifyTrack);
  tracks.forEach((t) => trackCache.set(t.id, t));
  res.json({ tracks });
}));

// --- Helpers -------------------------------------------------------------

async function loadClaim(db, id, lock = false) {
  const { rows } = await db.query(
    `SELECT * FROM claims WHERE id = $1 AND expires_at > now() ${lock ? 'FOR UPDATE' : ''}`,
    [id],
  );
  if (!rows[0]) throw new HttpError(404, 'Zone not found or expired');
  return rows[0];
}

async function songScore(db, claim) {
  if (!claim.current_track_id) return 0;
  const { rows } = await db.query(
    'SELECT COALESCE(sum(value), 0)::int AS s FROM song_votes WHERE claim_id = $1 AND track_id = $2',
    [claim.id, claim.current_track_id],
  );
  return rows[0].s;
}

async function setSong(db, claimId, track, userId) {
  await db.query(
    `UPDATE claims SET current_track_id = $2, current_track_name = $3, current_track_artist = $4,
            current_track_image = $5, current_set_by = $6, current_set_at = now()
      WHERE id = $1`,
    [claimId, track.id, track.name, track.artist, track.image, userId],
  );
}

function canManage(user, claim) {
  return user && (user.id === claim.owner_id || user.role === 'admin');
}

/** Votes a request needs before it takes over automatically. */
function takeoverTarget(currentScore) {
  return Math.max(currentScore, 0) + config.takeoverMargin;
}

// --- Now playing & votes on it ----------------------------------------------

app.get('/claims/:id/now', optionalAuth, ah(async (req, res) => {
  const claim = await loadClaim({ query }, intParam(req.params.id));
  const score = await songScore({ query }, claim);
  let myVote = 0;
  if (req.user && claim.current_track_id) {
    const { rows } = await query(
      'SELECT value FROM song_votes WHERE claim_id = $1 AND track_id = $2 AND user_id = $3',
      [claim.id, claim.current_track_id, req.user.id],
    );
    myVote = rows[0]?.value || 0;
  }
  const loc = readLocation(req);
  const inside = req.user?.role === 'admin' || (loc ? await isInsideClaim(claim.id, loc) : false);
  res.json({
    track: claim.current_track_id
      ? { id: claim.current_track_id, name: claim.current_track_name, artist: claim.current_track_artist, image: claim.current_track_image }
      : null,
    score,
    myVote,
    canPlay: inside,
    takeoverTarget: takeoverTarget(score),
  });
}));

// Owner (or admin) picks the song directly, e.g. Claire's "song of the day".
app.put('/claims/:id/song', requireAuth, ah(async (req, res) => {
  const id = intParam(req.params.id);
  const track = await resolveTrack(parseTrackId(req.body?.trackId));
  await tx(async (client) => {
    const claim = await loadClaim(client, id, true);
    if (!canManage(req.user, claim)) throw new HttpError(403, 'Only the zone owner can set the song directly. Try a request instead.');
    await setSong(client, id, track, req.user.id);
    // If this song was also requested, that request is now fulfilled.
    await client.query(
      `UPDATE song_requests SET status = 'accepted', resolved_at = now()
        WHERE claim_id = $1 AND track_id = $2 AND status = 'open'`,
      [id, track.id],
    );
  });
  res.json({ ok: true, track });
}));

// Up/downvote the current song. value: 1, -1, or 0 to clear. Must be in the zone.
app.post('/claims/:id/vote', requireAuth, ah(async (req, res) => {
  const id = intParam(req.params.id);
  const value = Number(req.body?.value);
  if (![1, -1, 0].includes(value)) throw new HttpError(400, 'Vote must be 1, -1, or 0');
  await requirePresence(req, id);
  const claim = await loadClaim({ query }, id);
  if (!claim.current_track_id) throw new HttpError(400, 'Nothing is playing here yet');
  if (value === 0) {
    await query('DELETE FROM song_votes WHERE claim_id = $1 AND track_id = $2 AND user_id = $3',
      [id, claim.current_track_id, req.user.id]);
  } else {
    await query(
      `INSERT INTO song_votes (claim_id, track_id, user_id, value) VALUES ($1, $2, $3, $4)
       ON CONFLICT (claim_id, track_id, user_id) DO UPDATE SET value = EXCLUDED.value, created_at = now()`,
      [id, claim.current_track_id, req.user.id, value],
    );
  }
  const score = await songScore({ query }, claim);
  res.json({ score, myVote: value, takeoverTarget: takeoverTarget(score) });
}));

// --- Requests ------------------------------------------------------------------

// Everyone can see the request list for a zone.
app.get('/claims/:id/requests', optionalAuth, ah(async (req, res) => {
  const id = intParam(req.params.id);
  const { rows } = await query(
    `SELECT r.id, r.track_id, r.track_name, r.track_artist, r.track_image, r.created_at,
            u.username AS requester, r.requester_id,
            COALESCE((SELECT sum(value) FROM request_votes v WHERE v.request_id = r.id), 0)::int AS score,
            COALESCE((SELECT value FROM request_votes v WHERE v.request_id = r.id AND v.user_id = $2), 0)::int AS my_vote
       FROM song_requests r JOIN users u ON u.id = r.requester_id
      WHERE r.claim_id = $1 AND r.status = 'open'
      ORDER BY score DESC, r.created_at ASC`,
    [id, req.user?.id ?? 0],
  );
  res.json({ requests: rows });
}));

// Request a replacement song. Must be in the zone; one open request per person per zone.
app.post('/claims/:id/requests', requireAuth, ah(async (req, res) => {
  const id = intParam(req.params.id);
  await requirePresence(req, id);
  const track = await resolveTrack(parseTrackId(req.body?.trackId));
  const created = await tx(async (client) => {
    const claim = await loadClaim(client, id, true);
    if (claim.current_track_id === track.id) throw new HttpError(409, "That's already playing here");
    const { rows: dup } = await client.query(
      `SELECT id FROM song_requests WHERE claim_id = $1 AND status = 'open' AND track_id = $2`,
      [id, track.id],
    );
    if (dup[0]) throw new HttpError(409, 'Someone already requested that song. Upvote it instead!');
    const { rows: mine } = await client.query(
      `SELECT id FROM song_requests WHERE claim_id = $1 AND status = 'open' AND requester_id = $2`,
      [id, req.user.id],
    );
    if (mine[0]) throw new HttpError(409, 'You already have an open request here. Withdraw it first.');
    const { rows } = await client.query(
      `INSERT INTO song_requests (claim_id, requester_id, track_id, track_name, track_artist, track_image)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [id, req.user.id, track.id, track.name, track.artist, track.image],
    );
    // Requesting a song counts as your upvote for it.
    await client.query('INSERT INTO request_votes (request_id, user_id, value) VALUES ($1, $2, 1)',
      [rows[0].id, req.user.id]);
    return rows[0];
  });
  res.status(201).json({ id: created.id, track });
}));

async function loadRequest(db, rid, lock = false) {
  const { rows } = await db.query(
    `SELECT * FROM song_requests WHERE id = $1 ${lock ? 'FOR UPDATE' : ''}`, [rid]);
  if (!rows[0]) throw new HttpError(404, 'Request not found');
  return rows[0];
}

/** Replace the zone's song with a request and close it. */
async function fulfil(client, request, status) {
  await setSong(client, request.claim_id,
    { id: request.track_id, name: request.track_name, artist: request.track_artist, image: request.track_image },
    request.requester_id);
  await client.query(
    'UPDATE song_requests SET status = $2, resolved_at = now() WHERE id = $1', [request.id, status]);
}

// Vote on a request. If it gets enough net votes, it takes over automatically.
app.post('/requests/:rid/vote', requireAuth, ah(async (req, res) => {
  const rid = intParam(req.params.rid, 'request id');
  const value = Number(req.body?.value);
  if (![1, -1, 0].includes(value)) throw new HttpError(400, 'Vote must be 1, -1, or 0');
  const pre = await loadRequest({ query }, rid);
  await requirePresence(req, pre.claim_id);

  const result = await tx(async (client) => {
    const claim = await loadClaim(client, pre.claim_id, true); // serialises takeovers per zone
    const request = await loadRequest(client, rid, true);
    if (request.status !== 'open') throw new HttpError(409, 'This request is closed');
    if (value === 0) {
      await client.query('DELETE FROM request_votes WHERE request_id = $1 AND user_id = $2', [rid, req.user.id]);
    } else {
      await client.query(
        `INSERT INTO request_votes (request_id, user_id, value) VALUES ($1, $2, $3)
         ON CONFLICT (request_id, user_id) DO UPDATE SET value = EXCLUDED.value`,
        [rid, req.user.id, value],
      );
    }
    const { rows: [{ s: score }] } = await client.query(
      'SELECT COALESCE(sum(value), 0)::int AS s FROM request_votes WHERE request_id = $1', [rid]);
    const target = takeoverTarget(await songScore(client, claim));
    if (score >= target) {
      await fulfil(client, request, 'auto');
      return { score, target, tookOver: true };
    }
    return { score, target, tookOver: false };
  });
  res.json(result);
}));

// Owner (or admin) accepts a request: it plays now.
app.post('/requests/:rid/accept', requireAuth, ah(async (req, res) => {
  const rid = intParam(req.params.rid, 'request id');
  await tx(async (client) => {
    const pre = await loadRequest(client, rid);
    const claim = await loadClaim(client, pre.claim_id, true);
    if (!canManage(req.user, claim)) throw new HttpError(403, 'Only the zone owner can accept requests');
    const request = await loadRequest(client, rid, true);
    if (request.status !== 'open') throw new HttpError(409, 'This request is closed');
    await fulfil(client, request, 'accepted');
  });
  res.json({ ok: true });
}));

// Owner (or admin) rejects a request.
app.post('/requests/:rid/reject', requireAuth, ah(async (req, res) => {
  const rid = intParam(req.params.rid, 'request id');
  const request = await loadRequest({ query }, rid);
  const claim = await loadClaim({ query }, request.claim_id);
  if (!canManage(req.user, claim)) throw new HttpError(403, 'Only the zone owner can reject requests');
  await query(`UPDATE song_requests SET status = 'rejected', resolved_at = now() WHERE id = $1 AND status = 'open'`, [rid]);
  res.json({ ok: true });
}));

// The requester withdraws their own request.
app.delete('/requests/:rid', requireAuth, ah(async (req, res) => {
  const rid = intParam(req.params.rid, 'request id');
  const request = await loadRequest({ query }, rid);
  if (request.requester_id !== req.user.id && req.user.role !== 'admin') throw new HttpError(403, 'Not your request');
  await query(`UPDATE song_requests SET status = 'removed', resolved_at = now() WHERE id = $1 AND status = 'open'`, [rid]);
  res.json({ ok: true });
}));

finish(app, SERVICE);
start(app, SERVICE, async () => {
  console.log(`[${SERVICE}] Spotify search ${spotifyEnabled ? 'enabled' : 'disabled (link pasting only)'}`);
});
