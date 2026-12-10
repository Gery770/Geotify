// auth-service: accounts, login tokens, and the seeded admin account.
// Mounted by the gateway at /api/auth.
import bcrypt from 'bcryptjs';
import { createApp, finish, start, ah, query, HttpError, signToken, requireAuth } from '../common/index.js';

const SERVICE = 'auth';
const app = createApp(SERVICE);

const USERNAME_RE = /^[a-zA-Z0-9_.-]{3,24}$/;

function publicUser(u) {
  return { id: u.id, username: u.username, role: u.role };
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
     RETURNING id, username, role`,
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

app.get('/me', requireAuth, (req, res) => {
  res.json({ user: publicUser(req.user) });
});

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
