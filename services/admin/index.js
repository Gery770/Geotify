// admin-service: user reports and moderation (remove songs, clear requests,
// ban users). Mounted by the gateway at /api/admin.
import {
  createApp, finish, start, ah, query, tx, HttpError, requireAuth, requireAdmin, intParam,
} from '../common/index.js';

const SERVICE = 'admin';
const app = createApp(SERVICE);

// Any logged-in user can report a zone. We snapshot what was playing and who
// put it there, so the admin sees the problem even if the song changes later.
app.post('/reports', requireAuth, ah(async (req, res) => {
  const claimId = intParam(req.body?.claimId, 'zone');
  const reason = String(req.body?.reason || '').trim();
  if (reason.length < 3 || reason.length > 500) throw new HttpError(400, 'Describe the problem (3-500 characters)');
  const { rows: [claim] } = await query('SELECT * FROM claims WHERE id = $1', [claimId]);
  if (!claim) throw new HttpError(404, 'Zone not found');
  const { rows: [recent] } = await query(
    `SELECT count(*)::int AS n FROM reports WHERE reporter_id = $1 AND created_at > now() - interval '1 hour'`,
    [req.user.id],
  );
  if (recent.n >= 10) throw new HttpError(429, 'Too many reports, try again later');
  const { rows } = await query(
    `INSERT INTO reports (claim_id, reporter_id, reason, track_id, track_name, track_set_by)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [claimId, req.user.id, reason, claim.current_track_id, claim.current_track_name, claim.current_set_by],
  );
  res.status(201).json({ id: rows[0].id });
}));

// --- Admin only below ------------------------------------------------------

app.get('/reports', requireAdmin, ah(async (req, res) => {
  const status = ['open', 'resolved', 'dismissed'].includes(req.query.status) ? req.query.status : 'open';
  const { rows } = await query(
    `SELECT r.id, r.reason, r.status, r.admin_note, r.created_at, r.resolved_at,
            r.track_id, r.track_name,
            reporter.username AS reporter,
            setter.id AS track_set_by_id, setter.username AS track_set_by, setter.banned AS track_set_by_banned,
            c.id AS claim_id, c.name AS claim_name, owner.username AS claim_owner, owner.id AS claim_owner_id,
            c.current_track_id, c.current_track_name,
            ST_AsGeoJSON(c.area)::json AS area,
            ST_Y(ST_Centroid(c.area)) AS center_lat, ST_X(ST_Centroid(c.area)) AS center_lng,
            (SELECT count(*) FROM song_requests sr WHERE sr.claim_id = c.id AND sr.status = 'open')::int AS open_requests
       FROM reports r
       LEFT JOIN claims c ON c.id = r.claim_id
       LEFT JOIN users owner ON owner.id = c.owner_id
       LEFT JOIN users reporter ON reporter.id = r.reporter_id
       LEFT JOIN users setter ON setter.id = r.track_set_by
      WHERE r.status = $1
      ORDER BY r.created_at DESC
      LIMIT 200`,
    [status],
  );
  res.json({ reports: rows });
}));

app.post('/reports/:id/:action(resolve|dismiss)', requireAdmin, ah(async (req, res) => {
  const id = intParam(req.params.id);
  const status = req.params.action === 'resolve' ? 'resolved' : 'dismissed';
  const note = String(req.body?.note || '').slice(0, 500) || null;
  const { rowCount } = await query(
    `UPDATE reports SET status = $2, admin_note = $3, resolved_at = now(), resolved_by = $4 WHERE id = $1`,
    [id, status, note, req.user.id],
  );
  if (!rowCount) throw new HttpError(404, 'Report not found');
  res.json({ ok: true });
}));

// Take the current song off a zone.
app.post('/claims/:id/clear-song', requireAdmin, ah(async (req, res) => {
  const id = intParam(req.params.id);
  const { rowCount } = await query(
    `UPDATE claims SET current_track_id = NULL, current_track_name = NULL, current_track_artist = NULL,
            current_track_image = NULL, current_set_by = NULL, current_set_at = NULL, song_locked = FALSE
      WHERE id = $1`,
    [id],
  );
  if (!rowCount) throw new HttpError(404, 'Zone not found');
  res.json({ ok: true });
}));

// Remove every open request in a zone.
app.post('/claims/:id/clear-requests', requireAdmin, ah(async (req, res) => {
  const id = intParam(req.params.id);
  const { rowCount } = await query(
    `UPDATE song_requests SET status = 'removed', resolved_at = now() WHERE claim_id = $1 AND status = 'open'`,
    [id],
  );
  res.json({ ok: true, removed: rowCount });
}));

app.get('/users', requireAdmin, ah(async (req, res) => {
  const q = `%${String(req.query.q || '').trim()}%`;
  const { rows } = await query(
    `SELECT u.id, u.username, u.role, u.banned, u.created_at,
            (SELECT count(*) FROM claims c WHERE c.owner_id = u.id AND c.expires_at > now())::int AS active_zones
       FROM users u WHERE u.username ILIKE $1 ORDER BY u.username LIMIT 100`,
    [q],
  );
  res.json({ users: rows });
}));

// Ban (or unban) a user. Banning also withdraws their open requests; their
// login stops working immediately because every service re-checks the ban.
app.post('/users/:id/:action(ban|unban)', requireAdmin, ah(async (req, res) => {
  const id = intParam(req.params.id);
  if (id === req.user.id) throw new HttpError(400, "You can't ban yourself");
  const banned = req.params.action === 'ban';
  await tx(async (client) => {
    const { rows } = await client.query('SELECT role FROM users WHERE id = $1', [id]);
    if (!rows[0]) throw new HttpError(404, 'User not found');
    if (rows[0].role === 'admin') throw new HttpError(400, "Admins can't be banned here");
    await client.query('UPDATE users SET banned = $2 WHERE id = $1', [id, banned]);
    if (banned) {
      await client.query(
        `UPDATE song_requests SET status = 'removed', resolved_at = now() WHERE requester_id = $1 AND status = 'open'`,
        [id],
      );
    }
  });
  res.json({ ok: true, banned });
}));

app.get('/stats', requireAdmin, ah(async (req, res) => {
  const { rows: [s] } = await query(`
    SELECT (SELECT count(*) FROM users)::int AS users,
           (SELECT count(*) FROM users WHERE banned)::int AS banned_users,
           (SELECT count(*) FROM claims WHERE expires_at > now())::int AS active_zones,
           (SELECT count(*) FROM song_requests WHERE status = 'open')::int AS open_requests,
           (SELECT count(*) FROM reports WHERE status = 'open')::int AS open_reports`);
  res.json(s);
}));

finish(app, SERVICE);
start(app, SERVICE);
