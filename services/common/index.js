// Shared helpers for every Geotify service: database pool, Express app setup,
// JWT auth middleware, and small utilities.
import express from 'express';
import pg from 'pg';
import jwt from 'jsonwebtoken';
import os from 'node:os';
import { MIGRATIONS } from './migrations.js';

export const config = {
  port: Number(process.env.PORT || 3000),
  jwtSecret: process.env.JWT_SECRET || 'dev-only-secret-change-me',
  claimsPerDay: Number(process.env.CLAIMS_PER_DAY || 3),
  claimTtlHours: Number(process.env.CLAIM_TTL_HOURS || 48),
  takeoverMargin: Number(process.env.TAKEOVER_MARGIN || 5),
  maxClaimAreaM2: Number(process.env.MAX_CLAIM_AREA_M2 || 20_000), // about a city block
  presenceMaxSlackM: Number(process.env.PRESENCE_MAX_SLACK_M ?? 250),
};

// Permanent zones (admins only) simply expire at the end of time, so every
// "expires_at > now()" check keeps working unchanged.
export const PERMANENT_EXPIRY = '9999-12-31T00:00:00Z';
export const PERMANENT_SQL = `(c.expires_at >= '9999-01-01')`;

export const pool = new pg.Pool({
  connectionString:
    process.env.DATABASE_URL ||
    `postgres://${process.env.PGUSER || 'geotify'}:${process.env.PGPASSWORD || 'geotify'}@${process.env.PGHOST || 'localhost'}:${process.env.PGPORT || 5432}/${process.env.PGDATABASE || 'geotify'}`,
  max: 10,
});

export const query = (text, params) => pool.query(text, params);

/** Run fn(client) inside a transaction. */
export async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Wait for Postgres to accept connections (it may start after us in Kubernetes). */
export async function waitForDb(service, attempts = 60) {
  for (let i = 1; i <= attempts; i++) {
    try {
      await pool.query('SELECT 1');
      return;
    } catch (err) {
      console.log(`[${service}] waiting for database (${i}/${attempts}): ${err.message}`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  throw new Error('database never became available');
}

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** Wrap async route handlers so thrown errors reach the error middleware. */
export const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/**
 * Create an Express app with JSON parsing, request logging, and a health check.
 * Routes are mounted by the caller; call finish(app) afterwards.
 */
export function createApp(service) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '512kb' })); // room for a profile picture
  app.use((req, res, next) => {
    const start = Date.now();
    res.on('finish', () => {
      if (req.path !== '/health') {
        console.log(`[${service}] ${req.method} ${req.originalUrl} ${res.statusCode} ${Date.now() - start}ms`);
      }
    });
    next();
  });
  // Every response says which pod answered, so you can watch the replicas share load.
  app.use((req, res, next) => {
    res.set('X-Served-By', `${service}@${os.hostname()}`);
    next();
  });
  app.get('/health', ah(async (req, res) => {
    await pool.query('SELECT 1');
    res.json({ service, pod: os.hostname(), ok: true });
  }));
  return app;
}

export function finish(app, service) {
  app.use((req, res) => res.status(404).json({ error: 'Not found' }));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    const status = err.status || 500;
    if (status >= 500) console.error(`[${service}]`, err);
    res.status(status).json({ error: status >= 500 ? 'Internal server error' : err.message });
  });
}

/** Apply common/migrations.js. Replicas take turns via an advisory lock. */
async function migrate(service) {
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock(42)');
    for (const sql of MIGRATIONS) await client.query(sql);
  } finally {
    await client.query('SELECT pg_advisory_unlock(42)').catch(() => {});
    client.release();
  }
  console.log(`[${service}] schema up to date (${MIGRATIONS.length} migration steps checked)`);
}

export async function start(app, service, init) {
  await waitForDb(service);
  await migrate(service);
  if (init) await init();
  app.listen(config.port, () => console.log(`[${service}] listening on :${config.port}`));
}

export function signToken(user) {
  return jwt.sign({ sub: user.id, username: user.username, role: user.role }, config.jwtSecret, {
    expiresIn: '7d',
  });
}

/** Decode the bearer token if present; sets req.user or leaves it undefined. */
async function loadUser(req) {
  const header = req.get('authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return null;
  let payload;
  try {
    payload = jwt.verify(token, config.jwtSecret);
  } catch {
    throw new HttpError(401, 'Invalid or expired session, please log in again');
  }
  // Re-check the database so bans and role changes apply immediately.
  const { rows } = await query('SELECT id, username, role, banned FROM users WHERE id = $1', [payload.sub]);
  const user = rows[0];
  if (!user) throw new HttpError(401, 'Account no longer exists');
  if (user.banned) throw new HttpError(403, 'This account has been banned');
  recordActiveDay(user.id);
  return user;
}

// Remember each (user, UTC day) once per pod, for streaks and "days played".
const seenToday = new Set();
function recordActiveDay(userId) {
  const day = new Date().toISOString().slice(0, 10);
  const key = `${userId}:${day}`;
  if (seenToday.has(key)) return;
  if (seenToday.size > 50_000) seenToday.clear();
  seenToday.add(key);
  query('INSERT INTO user_days (user_id, day) VALUES ($1, $2) ON CONFLICT DO NOTHING', [userId, day])
    .catch((err) => {
      seenToday.delete(key);
      console.warn('could not record active day:', err.message);
    });
}

export const optionalAuth = ah(async (req, res, next) => {
  req.user = (await loadUser(req)) || undefined;
  next();
});

export const requireAuth = ah(async (req, res, next) => {
  const user = await loadUser(req);
  if (!user) throw new HttpError(401, 'Log in first');
  req.user = user;
  next();
});

export const requireAdmin = ah(async (req, res, next) => {
  const user = await loadUser(req);
  if (!user) throw new HttpError(401, 'Log in first');
  if (user.role !== 'admin') throw new HttpError(403, 'Admins only');
  req.user = user;
  next();
});

/**
 * Read {lat, lng, slack} from the body or query string. Returns null if absent.
 *
 * `acc` is the browser's reported accuracy in meters (the radius of the blue
 * circle). Laptops locate themselves by Wi-Fi and can be off by hundreds of
 * meters, so you count as "in" a zone if your accuracy circle reaches it.
 * The allowance is capped at PRESENCE_MAX_SLACK_M.
 */
export function readLocation(req) {
  const src = req.method === 'GET' ? req.query : { ...req.query, ...req.body };
  const lat = Number(src.lat);
  const lng = Number(src.lng);
  if (src.lat === undefined || src.lng === undefined || Number.isNaN(lat) || Number.isNaN(lng)) return null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) throw new HttpError(400, 'Location out of range');
  const acc = Number(src.acc);
  const slack = Number.isFinite(acc) && acc > 0 ? Math.min(acc, config.presenceMaxSlackM) : 0;
  return { lat, lng, slack };
}

/**
 * SQL condition: the point ($lng, $lat) is within $slack meters of `area`
 * (inside it when slack is 0). Pass the parameter placeholders to use.
 */
export const nearSql = (area, lng, lat, slack) =>
  `ST_DWithin(${area}::geography, ST_SetSRID(ST_MakePoint(${lng}, ${lat}), 4326)::geography, ${slack})`;

/** True if the location is in (or, allowing for accuracy, near enough to) the claim. */
export async function isInsideClaim(claimId, loc) {
  if (!loc) return false;
  const { rows } = await query(
    `SELECT ${nearSql('area', '$2', '$3', '$4')} AS inside FROM claims WHERE id = $1`,
    [claimId, loc.lng, loc.lat, loc.slack],
  );
  return Boolean(rows[0]?.inside);
}

/**
 * Throw 403 unless the user is standing in the claim. This applies to admins
 * too: they moderate from anywhere (admin-service routes don't call this),
 * but listening, voting and requesting follow the same rules as everyone.
 */
export async function requirePresence(req, claimId) {
  const loc = readLocation(req);
  if (!loc) throw new HttpError(400, 'Your location is required for this action');
  if (!(await isInsideClaim(claimId, loc))) {
    throw new HttpError(403, 'You need to be inside this zone to do that');
  }
}

export function intParam(value, name = 'id') {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, `Invalid ${name}`);
  return n;
}
