// auth-service: accounts, login tokens, profiles (bio, avatar, streaks),
// and the seeded admin account.
// Mounted by the gateway at /api/auth.
import bcrypt from 'bcryptjs';
import {
  createApp, finish, start, ah, query, HttpError, signToken, requireAuth, optionalAuth, intParam,
} from '../common/index.js';

const SERVICE = 'auth';
const app = createApp(SERVICE);

const USERNAME_RE = /^[a-zA-Z0-9_.-]{3,24}$/;

function publicUser(u) {
  return { id: u.id, username: u.username, role: u.role, avatarVersion: u.avatar_version ?? null };
}

app.post('/register', ah(async (req, res) => {
  const { username, password } = req.body || {};
  if (!USERNAME_RE.test(username || '')) {
    throw new HttpError(400, 'Username must be 3-24 letters, numbers, _ . or -');
  }
  if (typeof password !== 'string' || password.length < 6) {
    throw new HttpError(400, 'Password must be at least 6 characters');
  }
  const hash = await bcrypt.hash(password, 10);
  const { rows } = await query(
    `INSERT INTO users (username, password_hash) VALUES ($1, $2)
     ON CONFLICT (username) DO NOTHING
     RETURNING id, username, role, avatar_version`,
    [username, hash],
  );
  if (!rows[0]) throw new HttpError(409, 'That username is taken');
  res.status(201).json({ token: signToken(rows[0]), user: publicUser(rows[0]) });
}));

app.post('/login', ah(async (req, res) => {
  const { username, password } = req.body || {};
  const { rows } = await query('SELECT * FROM users WHERE username = $1', [username || '']);
  const user = rows[0];
  if (!user || !(await bcrypt.compare(password || '', user.password_hash))) {
    throw new HttpError(401, 'Wrong username or password');
  }
  if (user.banned) throw new HttpError(403, 'This account has been banned');
  res.json({ token: signToken(user), user: publicUser(user) });
}));

app.get('/me', requireAuth, ah(async (req, res) => {
  const { rows } = await query('SELECT id, username, role, avatar_version FROM users WHERE id = $1', [req.user.id]);
  res.json({ user: publicUser(rows[0]) });
}));

// --- Profiles ------------------------------------------------------------------

/** Streaks from user_days: runs of consecutive UTC days ("gaps and islands"). */
async function streaksFor(userId) {
  const { rows: [s] } = await query(
    `WITH d AS (SELECT day FROM user_days WHERE user_id = $1),
          g AS (SELECT day, day - (ROW_NUMBER() OVER (ORDER BY day))::int AS grp FROM d),
          runs AS (SELECT count(*)::int AS len, max(day) AS last_day FROM g GROUP BY grp)
     SELECT COALESCE((SELECT max(len) FROM runs), 0) AS longest,
            COALESCE((SELECT len FROM runs
                       WHERE last_day >= (now() AT TIME ZONE 'UTC')::date - 1
                       ORDER BY last_day DESC LIMIT 1), 0) AS current,
            (SELECT count(*)::int FROM d) AS total_days`,
    [userId],
  );
  return { current: s.current, longest: s.longest, daysPlayed: s.total_days };
}

// Public profile. Stats about zones and songs come from claims-service and
// music-service (/api/claims/users/:id/stats, /api/music/users/:id/stats).
app.get('/users/:id', optionalAuth, ah(async (req, res) => {
  const id = intParam(req.params.id);
  const { rows: [u] } = await query(
    'SELECT id, username, role, banned, bio, show_presence, avatar_version, created_at FROM users WHERE id = $1',
    [id],
  );
  if (!u) throw new HttpError(404, 'User not found');
  const isMe = req.user?.id === u.id;
  res.json({
    profile: {
      id: u.id,
      username: u.username,
      role: u.role,
      banned: u.banned,
      bio: u.bio,
      avatarVersion: u.avatar_version,
      memberSince: u.created_at,
      streak: await streaksFor(u.id),
      ...(isMe ? { showPresence: u.show_presence } : {}),
    },
    isMe,
  });
}));

// Edit your bio and whether you appear in zones' "Listening now" lists.
app.patch('/me', requireAuth, ah(async (req, res) => {
  const { bio, showPresence } = req.body || {};
  if (bio !== undefined && (typeof bio !== 'string' || bio.length > 160)) throw new HttpError(400, 'Bio can be up to 160 characters');
  if (showPresence !== undefined && typeof showPresence !== 'boolean') throw new HttpError(400, 'showPresence must be true or false');
  await query(
    'UPDATE users SET bio = COALESCE($2, bio), show_presence = COALESCE($3, show_presence) WHERE id = $1',
    [req.user.id, bio?.trim() ?? null, showPresence ?? null],
  );
  if (showPresence === false) await query('DELETE FROM presence WHERE user_id = $1', [req.user.id]);
  res.json({ ok: true });
}));

app.put('/me/password', requireAuth, ah(async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (typeof newPassword !== 'string' || newPassword.length < 6) {
    throw new HttpError(400, 'New password must be at least 6 characters');
  }
  const { rows: [u] } = await query('SELECT password_hash FROM users WHERE id = $1', [req.user.id]);
  if (!(await bcrypt.compare(currentPassword || '', u.password_hash))) {
    throw new HttpError(403, 'Your current password is wrong');
  }
  await query('UPDATE users SET password_hash = $2 WHERE id = $1', [req.user.id, await bcrypt.hash(newPassword, 10)]);
  res.json({ ok: true });
}));

// Profile pictures. The browser crops and shrinks the image to 256x256 first,
// then sends it as a data URL. We check it really is an image and store it in
// Postgres (small enough that a separate file store isn't worth it).
const MAX_AVATAR_BYTES = 300 * 1024;
const SIGNATURES = {
  'image/jpeg': (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/png': (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47,
  'image/webp': (b) => b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP',
};

app.put('/me/avatar', requireAuth, ah(async (req, res) => {
  const m = String(req.body?.image || '').match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
  if (!m) throw new HttpError(400, 'Send a JPEG, PNG or WebP image');
  const data = Buffer.from(m[2], 'base64');
  if (data.length > MAX_AVATAR_BYTES) throw new HttpError(413, 'That image is too large (max 300 KB)');
  if (!SIGNATURES[m[1]](data)) throw new HttpError(400, "That file isn't a valid image");
  const version = Date.now();
  await query(
    `INSERT INTO avatars (user_id, mime, data, updated_at) VALUES ($1, $2, $3, now())
     ON CONFLICT (user_id) DO UPDATE SET mime = EXCLUDED.mime, data = EXCLUDED.data, updated_at = now()`,
    [req.user.id, m[1], data],
  );
  await query('UPDATE users SET avatar_version = $2 WHERE id = $1', [req.user.id, version]);
  res.json({ avatarVersion: version });
}));

app.delete('/me/avatar', requireAuth, ah(async (req, res) => {
  await query('DELETE FROM avatars WHERE user_id = $1', [req.user.id]);
  await query('UPDATE users SET avatar_version = NULL WHERE id = $1', [req.user.id]);
  res.json({ ok: true });
}));

// The image itself. URLs carry ?v=<avatarVersion>, so browsers can cache forever.
app.get('/users/:id/avatar', ah(async (req, res) => {
  const { rows: [a] } = await query('SELECT mime, data FROM avatars WHERE user_id = $1', [intParam(req.params.id)]);
  if (!a) throw new HttpError(404, 'No profile picture');
  res.set('Content-Type', a.mime);
  res.set('Cache-Control', 'public, max-age=31536000, immutable');
  res.set('X-Content-Type-Options', 'nosniff');
  res.send(a.data);
}));

finish(app, SERVICE);

// Create (or promote) the admin account from environment variables, so the
// moderator (Gery) can log in on a fresh database.
async function seedAdmin() {
  const username = process.env.ADMIN_USERNAME;
  const password = process.env.ADMIN_PASSWORD;
  if (!username || !password) return;
  const hash = await bcrypt.hash(password, 10);
  await query(
    `INSERT INTO users (username, password_hash, role) VALUES ($1, $2, 'admin')
     ON CONFLICT (username) DO UPDATE SET role = 'admin'`,
    [username, hash],
  );
  console.log(`[${SERVICE}] admin account "${username}" ready`);
}

start(app, SERVICE, seedAdmin);
