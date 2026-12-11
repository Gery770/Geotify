// music-service: Spotify search, the song playing in each zone, votes on it,
// song requests, automatic takeover, favorites, profile stats, and who is
// listening in each zone. Mounted by the gateway at /api/music.
import {
  createApp, finish, start, ah, query, tx, config, HttpError,
  requireAuth, optionalAuth, requirePresence, readLocation, isInsideClaim, intParam, nearSql, requireAdmin,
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

// Spotify's rules for Personal-tier apps: on 429 with reason QUOTA_EXCEEDED,
// stop calling (no automatic retries); on any other 429, wait Retry-After and
// retry a few times at most. A 403 usually means the app owner lacks Premium.
let pausedUntil = 0;

async function spotifyGet(path, attempt = 1) {
  if (Date.now() < pausedUntil) {
    throw new HttpError(503, 'Spotify search is paused for a while (usage limit reached). You can still paste a Spotify link.');
  }
  const token = await getSpotifyToken();
  const res = await fetch(`https://api.spotify.com/v1${path}`, { headers: { Authorization: `Bearer ${token}` } });
  if (res.ok) return res.json();

  const retryAfter = Number(res.headers.get('retry-after')) || 30;
  if (res.status === 429) {
    const body = await res.json().catch(() => ({}));
    if (body?.error?.reason === 'QUOTA_EXCEEDED') {
      pausedUntil = Date.now() + retryAfter * 1000;
      console.warn(`[${SERVICE}] Spotify quota exceeded; pausing API calls for ${retryAfter}s`);
      throw new HttpError(503, 'Spotify search is paused for a while (usage limit reached). You can still paste a Spotify link.');
    }
    if (attempt <= 3 && retryAfter <= 5) {
      await new Promise((r) => setTimeout(r, retryAfter * 1000));
      return spotifyGet(path, attempt + 1);
    }
    throw new HttpError(503, 'Spotify is busy right now. Try again in a moment, or paste a Spotify link.');
  }
  if (res.status === 401) {
    spotifyToken = null;
    if (attempt === 1) return spotifyGet(path, 2);
  }
  if (res.status === 403) {
    console.warn(`[${SERVICE}] Spotify returned 403: the app owner's account may need Premium`);
    throw new HttpError(502, "Spotify refused the request. The Spotify account that owns this app needs Premium. Pasting a link still works.");
  }
  if (res.status === 404) throw new HttpError(404, "Couldn't find that on Spotify");
  throw new HttpError(502, `Spotify had a problem (${res.status}). Try again, or paste a Spotify link.`);
}

// Recent searches, so typing the same thing twice doesn't use quota twice.
const searchCache = new Map(); // key -> { at, results }
const SEARCH_TTL_MS = 10 * 60_000;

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

const ALBUM_RE = /(?:open\.spotify\.com\/(?:intl-[a-z-]+\/)?album\/|spotify:album:)([A-Za-z0-9]{22})/;

/** An album link, or null. */
function parseAlbumId(input) {
  const m = String(input || '').match(ALBUM_RE);
  return m ? m[1] : null;
}

const PLAYLIST_RE = /(?:open\.spotify\.com\/(?:intl-[a-z-]+\/)?playlist\/|spotify:playlist:)([A-Za-z0-9]{22})/;

function simplifyAlbum(a) {
  return { id: a.id, kind: 'album', name: a.name, artist: (a.artists || []).map((x) => x.name).join(', '), image: a.images?.at(-1)?.url || a.images?.[0]?.url || null };
}

const trackCache = new Map();
const albumCache = new Map();

/**
 * Playlists are looked up through oEmbed only: it works for every public
 * playlist, while the Web API no longer serves Spotify's own editorial
 * playlists to new apps.
 */
async function resolvePlaylist(link) {
  const bare = String(link || '').trim();
  const m = TRACK_ID_RE.test(bare) ? [bare, bare] : bare.match(PLAYLIST_RE);
  if (!m) throw new HttpError(400, 'Paste a Spotify playlist link (Share → Copy link to playlist)');
  const url = `https://open.spotify.com/oembed?url=${encodeURIComponent(`https://open.spotify.com/playlist/${m[1]}`)}`;
  const res = await fetch(url);
  if (!res.ok) throw new HttpError(404, "Couldn't find that playlist. Is it public?");
  const data = await res.json();
  return { id: m[1], kind: 'playlist', name: data.title || 'Playlist', artist: '', image: data.thumbnail_url || null };
}

function simplifyPlaylist(p) {
  return {
    id: p.id,
    kind: 'playlist',
    name: p.name,
    artist: p.owner?.display_name ? `by ${p.owner.display_name}` : '',
    image: p.images?.at(-1)?.url || p.images?.[0]?.url || null,
  };
}

async function resolveAlbum(albumId) {
  if (!TRACK_ID_RE.test(albumId || '')) throw new HttpError(400, 'Invalid Spotify album');
  if (albumCache.has(albumId)) return albumCache.get(albumId);
  let album = null;
  if (spotifyEnabled) {
    try {
      album = simplifyAlbum(await spotifyGet(`/albums/${albumId}`));
    } catch (err) {
      console.warn(`[${SERVICE}] album lookup via API failed, trying oEmbed: ${err.message}`);
    }
  }
  if (!album) {
    const url = `https://open.spotify.com/oembed?url=${encodeURIComponent(`https://open.spotify.com/album/${albumId}`)}`;
    const res = await fetch(url);
    if (!res.ok) throw new HttpError(404, "Couldn't find that album on Spotify");
    const data = await res.json();
    album = { id: albumId, kind: 'album', name: data.title || 'Unknown album', artist: '', image: data.thumbnail_url || null };
  }
  albumCache.set(albumId, album);
  return album;
}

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
  // Playlist mode (?playlists=1) is for zone playlists: only playlists come back.
  if (req.query.playlists) {
    if (PLAYLIST_RE.test(q)) return res.json({ tracks: [await resolvePlaylist(q)] });
    if (!spotifyEnabled) throw new HttpError(503, 'Spotify search is not configured on this server. Paste a Spotify playlist link instead.');
    const cacheKey = `playlist:${q.toLowerCase()}`;
    const hit = searchCache.get(cacheKey);
    if (hit && Date.now() - hit.at < SEARCH_TTL_MS) return res.json({ tracks: hit.results });
    const data = await spotifyGet(`/search?type=playlist&limit=10&q=${encodeURIComponent(q)}`);
    // Spotify's playlist results can contain nulls; skip them.
    const results = (data.playlists?.items || []).filter((p) => p?.id).map(simplifyPlaylist);
    if (searchCache.size > 500) searchCache.clear();
    searchCache.set(cacheKey, { at: Date.now(), results });
    return res.json({ tracks: results });
  }
  const pastedId = parseTrackId(q);
  if (pastedId) return res.json({ tracks: [await resolveTrack(pastedId)] });
  // Albums are only for profile favorites (?albums=1), never zone songs.
  const albumId = req.query.albums ? parseAlbumId(q) : null;
  if (albumId) return res.json({ tracks: [await resolveAlbum(albumId)] });
  if (!spotifyEnabled) {
    throw new HttpError(503, 'Spotify search is not configured on this server. Paste a Spotify track link instead.');
  }
  const types = req.query.albums ? 'track,album' : 'track';
  const cacheKey = `${types}:${q.toLowerCase()}`;
  const hit = searchCache.get(cacheKey);
  if (hit && Date.now() - hit.at < SEARCH_TTL_MS) return res.json({ tracks: hit.results });
  const data = await spotifyGet(`/search?type=${types}&limit=10&q=${encodeURIComponent(q)}`);
  const tracks = (data.tracks?.items || []).filter(Boolean).map(simplifyTrack);
  tracks.forEach((t) => trackCache.set(t.id, t));
  const albums = (data.albums?.items || []).filter(Boolean).map(simplifyAlbum);
  albums.forEach((a) => albumCache.set(a.id, a));
  // Songs first, then a few albums (favorites only).
  const results = [...tracks, ...albums.slice(0, 5)];
  if (searchCache.size > 500) searchCache.clear();
  searchCache.set(cacheKey, { at: Date.now(), results });
  res.json({ tracks: results });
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

/** Make `track` the zone's song. `how`: owner | accepted | auto (for history and stats). */
async function setSong(db, claimId, track, userId, how) {
  await db.query(
    `INSERT INTO song_history (claim_id, track_id, track_name, track_artist, set_by, how)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [claimId, track.id, track.name, track.artist || '', userId, how],
  );
  await db.query(
    `UPDATE claims SET current_track_id = $2, current_track_name = $3, current_track_artist = $4,
            current_track_image = $5, current_set_by = $6, current_set_at = now()
      WHERE id = $1`,
    [claimId, track.id, track.name, track.artist, track.image, userId],
  );
}

const LOCKED = 'An admin locked the song in this zone';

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
  const inside = loc ? await isInsideClaim(claim.id, loc) : false;
  res.json({
    track: claim.current_track_id
      ? { id: claim.current_track_id, name: claim.current_track_name, artist: claim.current_track_artist, image: claim.current_track_image }
      : null,
    score,
    myVote,
    canPlay: inside,
    locked: claim.song_locked,
    playlist: claim.playlist_id ? { id: claim.playlist_id, name: claim.playlist_name, image: claim.playlist_image } : null,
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
    if (claim.song_locked && req.user.role !== 'admin') throw new HttpError(423, LOCKED);
    await setSong(client, id, track, req.user.id, 'owner');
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
      `INSERT INTO song_votes (claim_id, track_id, user_id, value, setter_id) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (claim_id, track_id, user_id) DO UPDATE SET value = EXCLUDED.value, created_at = now()`,
      [id, claim.current_track_id, req.user.id, value, claim.current_set_by],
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
    if (claim.song_locked) throw new HttpError(423, LOCKED);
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
    request.requester_id, status);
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
    if (claim.song_locked) throw new HttpError(423, LOCKED);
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
    if (claim.song_locked) throw new HttpError(423, LOCKED);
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

// Admins: lock the current song in place (or unlock it). Locking closes open requests.
app.post('/claims/:id/lock', requireAdmin, ah(async (req, res) => {
  const id = intParam(req.params.id);
  const locked = req.body?.locked !== false;
  await tx(async (client) => {
    const claim = await loadClaim(client, id, true);
    if (locked && !claim.current_track_id) throw new HttpError(400, 'Set a song first, then lock it');
    await client.query('UPDATE claims SET song_locked = $2 WHERE id = $1', [id, locked]);
    if (locked) {
      await client.query(
        `UPDATE song_requests SET status = 'removed', resolved_at = now() WHERE claim_id = $1 AND status = 'open'`, [id]);
    }
  });
  res.json({ locked });
}));

// The requester withdraws their own request.
app.delete('/requests/:rid', requireAuth, ah(async (req, res) => {
  const rid = intParam(req.params.rid, 'request id');
  const request = await loadRequest({ query }, rid);
  if (request.requester_id !== req.user.id && req.user.role !== 'admin') throw new HttpError(403, 'Not your request');
  await query(`UPDATE song_requests SET status = 'removed', resolved_at = now() WHERE id = $1 AND status = 'open'`, [rid]);
  res.json({ ok: true });
}));

// Owner (or admin) sets a playlist for the zone, or clears it with { link: null }.
app.put('/claims/:id/playlist', requireAuth, ah(async (req, res) => {
  const id = intParam(req.params.id);
  const claim = await loadClaim({ query }, id);
  if (!canManage(req.user, claim)) throw new HttpError(403, 'Only the zone owner can set the playlist');
  // { id } from search, { link } pasted, or { link: null } to remove.
  const source = req.body?.id || req.body?.link;
  const playlist = source ? await resolvePlaylist(source) : null;
  await query('UPDATE claims SET playlist_id = $2, playlist_name = $3, playlist_image = $4 WHERE id = $1',
    [id, playlist?.id ?? null, playlist?.name ?? null, playlist?.image ?? null]);
  res.json({ playlist });
}));

// --- Profiles: favorite song/album and stats --------------------------------

async function favoriteFor(userId) {
  const { rows: [f] } = await query(
    'SELECT kind, spotify_id AS id, name, artist, image FROM favorites WHERE user_id = $1', [userId]);
  return f || null;
}

// Set your favorite: { link } (a Spotify song or album link) or { kind, id }.
app.put('/me/favorite', requireAuth, ah(async (req, res) => {
  const { link, kind, id } = req.body || {};
  let item;
  if (link) {
    const albumId = parseAlbumId(link);
    const trackId = albumId ? null : parseTrackId(link);
    if (!albumId && !trackId) throw new HttpError(400, 'Paste a Spotify song or album link');
    item = albumId ? await resolveAlbum(albumId) : { ...(await resolveTrack(trackId)), kind: 'track' };
  } else if (kind === 'album') {
    item = await resolveAlbum(id);
  } else {
    item = { ...(await resolveTrack(id)), kind: 'track' };
  }
  await query(
    `INSERT INTO favorites (user_id, kind, spotify_id, name, artist, image, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, now())
     ON CONFLICT (user_id) DO UPDATE SET kind = EXCLUDED.kind, spotify_id = EXCLUDED.spotify_id,
       name = EXCLUDED.name, artist = EXCLUDED.artist, image = EXCLUDED.image, updated_at = now()`,
    [req.user.id, item.kind, item.id, item.name, item.artist || '', item.image],
  );
  res.json({ favorite: await favoriteFor(req.user.id) });
}));

app.delete('/me/favorite', requireAuth, ah(async (req, res) => {
  await query('DELETE FROM favorites WHERE user_id = $1', [req.user.id]);
  res.json({ ok: true });
}));

app.get('/users/:id/stats', ah(async (req, res) => {
  const id = intParam(req.params.id);
  const { rows: [s] } = await query(
    `SELECT
       -- upvotes from other people on songs this user put on, and on their requests
       (SELECT count(*) FROM song_votes WHERE setter_id = $1 AND user_id <> $1 AND value = 1)
       + (SELECT count(*) FROM request_votes rv JOIN song_requests r ON r.id = rv.request_id
           WHERE r.requester_id = $1 AND rv.user_id <> $1 AND rv.value = 1) AS upvotes,
       (SELECT count(*) FROM song_votes WHERE setter_id = $1 AND user_id <> $1 AND value = -1)
       + (SELECT count(*) FROM request_votes rv JOIN song_requests r ON r.id = rv.request_id
           WHERE r.requester_id = $1 AND rv.user_id <> $1 AND rv.value = -1) AS downvotes,
       (SELECT count(*) FROM song_history WHERE set_by = $1) AS songs_played,
       (SELECT count(*) FROM song_history WHERE set_by = $1 AND how = 'auto') AS takeovers,
       (SELECT count(*) FROM song_requests WHERE requester_id = $1) AS requests`,
    [id],
  );
  res.json({
    upvotesReceived: Number(s.upvotes),
    downvotesReceived: Number(s.downvotes),
    songsPlayed: Number(s.songs_played),
    takeoversWon: Number(s.takeovers),
    requestsMade: Number(s.requests),
    favorite: await favoriteFor(id),
  });
}));

// --- Who is listening where --------------------------------------------------
// Open apps send a heartbeat with their location every ~20 s. We work out
// which zone they're in and remember it; a zone's "Listening now" list is
// everyone whose last heartbeat (within 60 s) put them there.

const LISTENER_WINDOW = "interval '60 seconds'";

app.post('/presence', requireAuth, ah(async (req, res) => {
  const loc = readLocation(req);
  let claimId = null;
  if (loc) {
    const { rows } = await query(
      `SELECT id FROM claims
        WHERE expires_at > now() AND ${nearSql('area', '$1', '$2', '$3')}
        ORDER BY ST_Distance(area::geography, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography), ST_Area(area)
        LIMIT 1`,
      [loc.lng, loc.lat, loc.slack],
    );
    claimId = rows[0]?.id ?? null;
  }
  const playing = Boolean(claimId && req.body?.playing === true);
  await query(
    `INSERT INTO presence (user_id, claim_id, playing, updated_at) VALUES ($1, $2, $3, now())
     ON CONFLICT (user_id) DO UPDATE SET claim_id = EXCLUDED.claim_id, playing = EXCLUDED.playing, updated_at = now()`,
    [req.user.id, claimId, playing],
  );
  res.json({ claimId });
}));

app.get('/claims/:id/listeners', ah(async (req, res) => {
  const { rows } = await query(
    `SELECT u.id, u.username, u.avatar_version, u.role, p.playing
       FROM presence p JOIN users u ON u.id = p.user_id
      WHERE p.claim_id = $1 AND p.updated_at > now() - ${LISTENER_WINDOW}
        AND u.show_presence AND NOT u.banned
      ORDER BY p.playing DESC, p.updated_at DESC LIMIT 50`,
    [intParam(req.params.id)],
  );
  res.json({ listeners: rows.map((r) => ({ id: r.id, username: r.username, avatarVersion: r.avatar_version, role: r.role, playing: r.playing })) });
}));

finish(app, SERVICE);
start(app, SERVICE, async () => {
  console.log(`[${SERVICE}] Spotify search ${spotifyEnabled ? 'enabled' : 'disabled (link pasting only)'}`);
});
