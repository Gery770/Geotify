// claims-service: drawing and owning zones on the map (geofences), the daily
// claim limit, expiry, and reclaiming. Mounted by the gateway at /api/claims.
import {
  createApp, finish, start, ah, query, tx, config, HttpError,
  requireAuth, optionalAuth, readLocation, intParam, nearSql, isInsideClaim,
  requireAdmin, PERMANENT_EXPIRY, PERMANENT_SQL,
} from '../common/index.js';

const SERVICE = 'claims';
const app = createApp(SERVICE);

// Columns returned for a claim on the map / in the side panel.
const CLAIM_SELECT = `
  c.id, c.name, c.tagline, c.owner_id, u.username AS owner,
  ST_AsGeoJSON(c.area)::json AS area,
  ST_Y(ST_Centroid(c.area)) AS center_lat, ST_X(ST_Centroid(c.area)) AS center_lng,
  round(ST_Area(c.area::geography))::int AS area_m2,
  c.created_at, c.last_claimed_at, c.expires_at, (c.expires_at <= now()) AS expired,
  ${PERMANENT_SQL} AS permanent, c.song_locked,
  c.current_track_id, c.current_track_name, c.current_track_artist, c.current_track_image,
  c.current_set_at, setter.username AS current_set_by,
  COALESCE((SELECT sum(v.value) FROM song_votes v
             WHERE v.claim_id = c.id AND v.track_id = c.current_track_id), 0)::int AS song_score,
  (SELECT count(*) FROM song_requests r WHERE r.claim_id = c.id AND r.status = 'open')::int AS open_requests
`;
const CLAIM_FROM = `
  FROM claims c
  JOIN users u ON u.id = c.owner_id
  LEFT JOIN users setter ON setter.id = c.current_set_by
`;

function startOfUtcDaySql() {
  return `date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`;
}

async function quotaFor(user, db = { query }) {
  const userId = user.id;
  const { rows } = await db.query(
    `SELECT count(*)::int AS used,
            (${startOfUtcDaySql()} + interval '1 day') AS resets_at
       FROM claim_actions
      WHERE user_id = $1 AND created_at >= ${startOfUtcDaySql()}`,
    [userId],
  );
  const used = rows[0].used;
  // Admins have no daily limit.
  if (user.role === 'admin') return { used, limit: null, remaining: null, unlimited: true, resetsAt: rows[0].resets_at };
  return {
    used,
    limit: config.claimsPerDay,
    remaining: Math.max(0, config.claimsPerDay - used),
    resetsAt: rows[0].resets_at,
  };
}

/** Use one daily claim inside a transaction (locks per user to avoid races). */
async function spendClaim(client, user, claimId, action) {
  await client.query('SELECT pg_advisory_xact_lock(1, $1)', [user.id]);
  if (user.role !== 'admin') {
    const q = await quotaFor(user, client);
    if (q.remaining <= 0) {
      throw new HttpError(429, `You've used all ${q.limit} claims for today. They reset at midnight UTC.`);
    }
  }
  await client.query(
    'INSERT INTO claim_actions (user_id, claim_id, action) VALUES ($1, $2, $3)',
    [user.id, claimId, action],
  );
}

/** Turn [[lat, lng], ...] from the client into a closed GeoJSON polygon. */
function toPolygon(points) {
  if (!Array.isArray(points) || points.length < 3 || points.length > 60) {
    throw new HttpError(400, 'A zone needs between 3 and 60 corner points');
  }
  const ring = points.map((p) => {
    const [lat, lng] = Array.isArray(p) ? p.map(Number) : [Number(p?.lat), Number(p?.lng)];
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      throw new HttpError(400, 'Invalid corner point');
    }
    return [lng, lat];
  });
  const [first, last] = [ring[0], ring[ring.length - 1]];
  if (first[0] !== last[0] || first[1] !== last[1]) ring.push(first);
  return JSON.stringify({ type: 'Polygon', coordinates: [ring] });
}

async function getClaim(id) {
  const { rows } = await query(`SELECT ${CLAIM_SELECT} ${CLAIM_FROM} WHERE c.id = $1`, [id]);
  return rows[0];
}

// --- Routes ---------------------------------------------------------------

// All active zones, optionally limited to a map viewport: ?bbox=minLng,minLat,maxLng,maxLat
app.get('/', ah(async (req, res) => {
  const params = [];
  let where = 'c.expires_at > now()';
  if (req.query.bbox) {
    const b = String(req.query.bbox).split(',').map(Number);
    if (b.length !== 4 || b.some((n) => !Number.isFinite(n))) throw new HttpError(400, 'Invalid bbox');
    params.push(...b);
    where += ' AND c.area && ST_MakeEnvelope($1, $2, $3, $4, 4326)';
  }
  const { rows } = await query(
    `SELECT ${CLAIM_SELECT} ${CLAIM_FROM} WHERE ${where} ORDER BY c.id LIMIT 500`,
    params,
  );
  res.json({ claims: rows });
}));

// Game rules, so the frontend can match the server's checks.
app.get('/rules', (req, res) => {
  res.json({
    claimsPerDay: config.claimsPerDay,
    claimTtlHours: config.claimTtlHours,
    takeoverMargin: config.takeoverMargin,
    presenceMaxSlackM: config.presenceMaxSlackM,
    maxClaimAreaM2: config.maxClaimAreaM2,
  });
});

// The zone(s) you are in: ?lat=&lng=&acc= (closest first)
app.get('/at', ah(async (req, res) => {
  const loc = readLocation(req);
  if (!loc) throw new HttpError(400, 'lat and lng are required');
  const { rows } = await query(
    `SELECT ${CLAIM_SELECT} ${CLAIM_FROM}
      WHERE c.expires_at > now()
        AND ${nearSql('c.area', '$1', '$2', '$3')}
      ORDER BY ST_Distance(c.area::geography, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography), ST_Area(c.area)`,
    [loc.lng, loc.lat, loc.slack],
  );
  res.json({ claims: rows });
}));

app.get('/quota', requireAuth, ah(async (req, res) => {
  res.json(await quotaFor(req.user));
}));

// Zone stats for a profile page.
app.get('/users/:id/stats', ah(async (req, res) => {
  const id = intParam(req.params.id);
  const { rows: [s] } = await query(
    `SELECT count(*) FILTER (WHERE action = 'create')::int AS zones_claimed,
            count(*) FILTER (WHERE action = 'reclaim')::int AS reclaims
       FROM claim_actions WHERE user_id = $1`,
    [id],
  );
  const { rows: active } = await query(
    `SELECT c.id, c.name, c.tagline, c.expires_at, c.current_track_name,
            ST_Y(ST_Centroid(c.area)) AS center_lat, ST_X(ST_Centroid(c.area)) AS center_lng
       FROM claims c WHERE c.owner_id = $1 AND c.expires_at > now()
      ORDER BY c.last_claimed_at DESC LIMIT 20`,
    [id],
  );
  res.json({ zonesClaimed: s.zones_claimed, reclaims: s.reclaims, activeZones: active });
}));

// Zones the logged-in user owns, including expired ones they can reclaim.
app.get('/mine', requireAuth, ah(async (req, res) => {
  const { rows } = await query(
    `SELECT ${CLAIM_SELECT} ${CLAIM_FROM} WHERE c.owner_id = $1 ORDER BY c.expires_at DESC LIMIT 100`,
    [req.user.id],
  );
  res.json({ claims: rows });
}));

app.get('/:id', optionalAuth, ah(async (req, res) => {
  const claim = await getClaim(intParam(req.params.id));
  if (!claim) throw new HttpError(404, 'Zone not found');
  const inside = await isInsideClaim(claim.id, readLocation(req));
  res.json({ claim, inside, isOwner: req.user?.id === claim.owner_id });
}));

// Draw and claim a new zone. You must be standing inside it.
app.post('/', requireAuth, ah(async (req, res) => {
  const { name, tagline = '', points, permanent = false } = req.body || {};
  if (permanent && req.user.role !== 'admin') throw new HttpError(403, 'Only admins can make permanent zones');
  if (typeof name !== 'string' || !name.trim() || name.length > 60) {
    throw new HttpError(400, 'Give your zone a name (up to 60 characters)');
  }
  if (typeof tagline !== 'string' || tagline.length > 140) throw new HttpError(400, 'Tagline is too long');
  const geojson = toPolygon(points);
  const loc = readLocation(req);
  if (!loc) throw new HttpError(400, 'Your location is required to claim a zone');

  const id = await tx(async (client) => {
    // One claim creation at a time so two people can't grab the same spot at once.
    await client.query('SELECT pg_advisory_xact_lock(2, 0)');

    const { rows: [shape] } = await client.query(
      `SELECT ST_IsValid(g) AS valid, ST_Area(g::geography) AS m2,
              ${nearSql('g', '$2::float8', '$3::float8', '$4::float8')} AS contains_user
         FROM (SELECT ST_SetSRID(ST_GeomFromGeoJSON($1), 4326) AS g) s`,
      [geojson, loc.lng, loc.lat, loc.slack],
    );
    if (!shape.valid) throw new HttpError(400, "The zone's edges cross each other. Try drawing it again.");
    if (shape.m2 > config.maxClaimAreaM2) {
      throw new HttpError(400, `That zone is too big: ${Math.round(shape.m2).toLocaleString('en-US')} m² (max ${config.maxClaimAreaM2.toLocaleString('en-US')} m²)`);
    }
    if (shape.m2 < 25) throw new HttpError(400, 'That zone is too small');
    if (!shape.contains_user) {
      throw new HttpError(403, 'You need to be standing in (or, allowing for your location accuracy, right next to) the zone you claim');
    }

    const { rows: overlaps } = await client.query(
      `SELECT name FROM claims
        WHERE expires_at > now()
          AND ST_Intersects(area, ST_SetSRID(ST_GeomFromGeoJSON($1), 4326))
          AND NOT ST_Touches(area, ST_SetSRID(ST_GeomFromGeoJSON($1), 4326))
        LIMIT 1`,
      [geojson],
    );
    if (overlaps[0]) throw new HttpError(409, `That overlaps "${overlaps[0].name}", which is already claimed`);

    const { rows: [created] } = await client.query(
      `INSERT INTO claims (owner_id, name, tagline, area, expires_at)
       VALUES ($1, $2, $3, ST_SetSRID(ST_GeomFromGeoJSON($4), 4326),
               CASE WHEN $6 THEN $7::timestamptz ELSE now() + make_interval(hours => $5) END)
       RETURNING id`,
      [req.user.id, name.trim(), tagline.trim(), geojson, config.claimTtlHours, Boolean(permanent), PERMANENT_EXPIRY],
    );
    await spendClaim(client, req.user, created.id, 'create');
    return created.id;
  });

  res.status(201).json({ claim: await getClaim(id), quota: await quotaFor(req.user) });
}));

// Keep a zone alive for another CLAIM_TTL_HOURS. Uses one daily claim.
app.post('/:id/reclaim', requireAuth, ah(async (req, res) => {
  const id = intParam(req.params.id);
  await tx(async (client) => {
    const { rows: [claim] } = await client.query('SELECT * FROM claims WHERE id = $1 FOR UPDATE', [id]);
    if (!claim) throw new HttpError(404, 'Zone not found');
    if (claim.owner_id !== req.user.id) throw new HttpError(403, 'Only the owner can reclaim this zone');
    if (new Date(claim.expires_at).getUTCFullYear() >= 9999) throw new HttpError(409, 'This zone is permanent');
    if (new Date(claim.expires_at) <= new Date()) {
      // It lapsed. Someone else may have claimed the spot in the meantime.
      const { rows } = await client.query(
        `SELECT name FROM claims o
          WHERE o.id <> $1 AND o.expires_at > now()
            AND ST_Intersects(o.area, (SELECT area FROM claims WHERE id = $1))
            AND NOT ST_Touches(o.area, (SELECT area FROM claims WHERE id = $1)) LIMIT 1`,
        [id],
      );
      if (rows[0]) throw new HttpError(409, `This spot is now part of "${rows[0].name}"`);
    }
    await spendClaim(client, req.user, id, 'reclaim');
    await client.query(
      `UPDATE claims SET last_claimed_at = now(), expires_at = now() + make_interval(hours => $2) WHERE id = $1`,
      [id, config.claimTtlHours],
    );
  });
  res.json({ claim: await getClaim(id), quota: await quotaFor(req.user) });
}));

// Rename / change tagline ("SONG OF THE DAY!"). Owner or admin.
app.patch('/:id', requireAuth, ah(async (req, res) => {
  const id = intParam(req.params.id);
  const claim = await getClaim(id);
  if (!claim) throw new HttpError(404, 'Zone not found');
  if (claim.owner_id !== req.user.id && req.user.role !== 'admin') throw new HttpError(403, 'Not your zone');
  const { name, tagline } = req.body || {};
  if (name !== undefined && (typeof name !== 'string' || !name.trim() || name.length > 60)) {
    throw new HttpError(400, 'Invalid name');
  }
  if (tagline !== undefined && (typeof tagline !== 'string' || tagline.length > 140)) {
    throw new HttpError(400, 'Invalid tagline');
  }
  await query(
    'UPDATE claims SET name = COALESCE($2, name), tagline = COALESCE($3, tagline) WHERE id = $1',
    [id, name?.trim() ?? null, tagline?.trim() ?? null],
  );
  res.json({ claim: await getClaim(id) });
}));

// Admins: make a zone permanent (never expires) or put it back on the normal timer.
app.post('/:id/permanent', requireAdmin, ah(async (req, res) => {
  const id = intParam(req.params.id);
  const permanent = req.body?.permanent !== false;
  const { rowCount } = await query(
    `UPDATE claims SET last_claimed_at = now(),
            expires_at = CASE WHEN $2 THEN $3::timestamptz ELSE now() + make_interval(hours => $4) END
      WHERE id = $1 AND expires_at > now()`,
    [id, permanent, PERMANENT_EXPIRY, config.claimTtlHours],
  );
  if (!rowCount) throw new HttpError(404, 'Zone not found or expired (reclaim it first)');
  res.json({ claim: await getClaim(id) });
}));

// Admins: add days to a zone's timer (e.g. keep friends' zones alive until a demo).
// Counts from the current expiry, or from now if the zone already lapsed.
app.post('/:id/extend', requireAdmin, ah(async (req, res) => {
  const id = intParam(req.params.id);
  const days = Number(req.body?.days);
  if (!Number.isInteger(days) || days < 1 || days > 365) throw new HttpError(400, 'Add between 1 and 365 days');
  await tx(async (client) => {
    const { rows: [claim] } = await client.query('SELECT * FROM claims WHERE id = $1 FOR UPDATE', [id]);
    if (!claim) throw new HttpError(404, 'Zone not found');
    if (new Date(claim.expires_at).getUTCFullYear() >= 9999) throw new HttpError(409, 'This zone is permanent already');
    if (new Date(claim.expires_at) <= new Date()) {
      // Lapsed: someone may have claimed the spot since.
      const { rows } = await client.query(
        `SELECT name FROM claims o
          WHERE o.id <> $1 AND o.expires_at > now()
            AND ST_Intersects(o.area, (SELECT area FROM claims WHERE id = $1))
            AND NOT ST_Touches(o.area, (SELECT area FROM claims WHERE id = $1)) LIMIT 1`,
        [id],
      );
      if (rows[0]) throw new HttpError(409, `This spot is now part of "${rows[0].name}"`);
    }
    await client.query(
      `UPDATE claims SET expires_at = GREATEST(expires_at, now()) + make_interval(days => $2) WHERE id = $1`,
      [id, days],
    );
  });
  res.json({ claim: await getClaim(id) });
}));

// Give up a zone. Owner or admin.
app.delete('/:id', requireAuth, ah(async (req, res) => {
  const id = intParam(req.params.id);
  const claim = await getClaim(id);
  if (!claim) throw new HttpError(404, 'Zone not found');
  if (claim.owner_id !== req.user.id && req.user.role !== 'admin') throw new HttpError(403, 'Not your zone');
  await query('DELETE FROM claims WHERE id = $1', [id]);
  res.json({ ok: true });
}));

finish(app, SERVICE);
start(app, SERVICE);
