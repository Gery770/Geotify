// Schema changes added after db/init.sql (which Postgres only runs when the
// database is first created). Every service applies these at startup. Each
// statement is idempotent, and an advisory lock makes replicas take turns,
// so an existing database is upgraded in place without losing data.
//
// Add new changes to the END of this list; never edit old entries.
export const MIGRATIONS = [
  // --- Profiles (auth-service) ---
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS bio TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS show_presence BOOLEAN NOT NULL DEFAULT TRUE`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_version BIGINT`,
  `CREATE TABLE IF NOT EXISTS avatars (
     user_id    INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
     mime       TEXT NOT NULL,
     data       BYTEA NOT NULL,
     updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  // One row per user per (UTC) day they used the app: streaks and days played.
  `CREATE TABLE IF NOT EXISTS user_days (
     user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     day     DATE NOT NULL,
     PRIMARY KEY (user_id, day)
   )`,

  // --- Favorites, song history, upvote credit, listeners (music-service) ---
  `CREATE TABLE IF NOT EXISTS favorites (
     user_id    INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
     kind       TEXT NOT NULL CHECK (kind IN ('track', 'album')),
     spotify_id TEXT NOT NULL,
     name       TEXT NOT NULL,
     artist     TEXT NOT NULL DEFAULT '',
     image      TEXT,
     updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE TABLE IF NOT EXISTS song_history (
     id           SERIAL PRIMARY KEY,
     claim_id     INTEGER REFERENCES claims(id) ON DELETE CASCADE,
     track_id     TEXT NOT NULL,
     track_name   TEXT NOT NULL,
     track_artist TEXT NOT NULL DEFAULT '',
     set_by       INTEGER REFERENCES users(id) ON DELETE SET NULL,
     how          TEXT NOT NULL CHECK (how IN ('owner', 'accepted', 'auto')),
     created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS song_history_set_by_idx ON song_history (set_by)`,
  // Who picked the song being voted on, so they get credit for upvotes.
  `ALTER TABLE song_votes ADD COLUMN IF NOT EXISTS setter_id INTEGER REFERENCES users(id) ON DELETE SET NULL`,
  `UPDATE song_votes v SET setter_id = c.current_set_by
     FROM claims c
    WHERE v.setter_id IS NULL AND c.id = v.claim_id AND c.current_track_id = v.track_id`,
  // Last heartbeat from each open app: who is listening where right now.
  `CREATE TABLE IF NOT EXISTS presence (
     user_id    INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
     claim_id   INTEGER REFERENCES claims(id) ON DELETE SET NULL,
     updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS presence_claim_idx ON presence (claim_id, updated_at)`,
  // An admin can lock a zone's song: no requests, no takeovers, owner can't change it.
  `ALTER TABLE claims ADD COLUMN IF NOT EXISTS song_locked BOOLEAN NOT NULL DEFAULT FALSE`,
  // A zone can also have a playlist (e.g. a cafe's house playlist) next to its voted song.
  `ALTER TABLE claims ADD COLUMN IF NOT EXISTS playlist_id TEXT`,
  `ALTER TABLE claims ADD COLUMN IF NOT EXISTS playlist_name TEXT`,
  `ALTER TABLE claims ADD COLUMN IF NOT EXISTS playlist_image TEXT`,
  // Whether the person's Spotify player is actually playing (from the player's events).
  `ALTER TABLE presence ADD COLUMN IF NOT EXISTS playing BOOLEAN NOT NULL DEFAULT FALSE`,
];
