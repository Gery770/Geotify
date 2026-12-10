-- Geotify database schema (PostgreSQL + PostGIS)
-- Runs once, the first time the Postgres data volume is created.
-- Table ownership by service:
--   auth-service   : users
--   claims-service : claims (area, ownership, expiry), claim_actions
--   music-service  : claims.current_* columns, song_votes, song_requests, request_votes
--   admin-service  : reports (+ moderation writes)

CREATE EXTENSION IF NOT EXISTS postgis;

CREATE TABLE IF NOT EXISTS users (
    id            SERIAL PRIMARY KEY,
    username      TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    role          TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
    banned        BOOLEAN NOT NULL DEFAULT FALSE,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS claims (
    id                   SERIAL PRIMARY KEY,
    owner_id             INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name                 TEXT NOT NULL,
    tagline              TEXT NOT NULL DEFAULT '',
    area                 GEOMETRY(Polygon, 4326) NOT NULL,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_claimed_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at           TIMESTAMPTZ NOT NULL,
    current_track_id     TEXT,
    current_track_name   TEXT,
    current_track_artist TEXT,
    current_track_image  TEXT,
    current_set_by       INTEGER REFERENCES users(id) ON DELETE SET NULL,
    current_set_at       TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS claims_area_idx ON claims USING GIST (area);
CREATE INDEX IF NOT EXISTS claims_expires_idx ON claims (expires_at);

-- Every create or reclaim uses one of the user's daily claims.
CREATE TABLE IF NOT EXISTS claim_actions (
    id         SERIAL PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    claim_id   INTEGER REFERENCES claims(id) ON DELETE SET NULL,
    action     TEXT NOT NULL CHECK (action IN ('create', 'reclaim')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS claim_actions_user_idx ON claim_actions (user_id, created_at);

-- Votes on whatever song is currently playing in a claim (keyed by track, so
-- a new song starts at zero).
CREATE TABLE IF NOT EXISTS song_votes (
    claim_id   INTEGER NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
    track_id   TEXT NOT NULL,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    value      SMALLINT NOT NULL CHECK (value IN (-1, 1)),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (claim_id, track_id, user_id)
);

CREATE TABLE IF NOT EXISTS song_requests (
    id           SERIAL PRIMARY KEY,
    claim_id     INTEGER NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
    requester_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    track_id     TEXT NOT NULL,
    track_name   TEXT NOT NULL,
    track_artist TEXT NOT NULL DEFAULT '',
    track_image  TEXT,
    status       TEXT NOT NULL DEFAULT 'open'
                 CHECK (status IN ('open', 'accepted', 'rejected', 'removed', 'auto')),
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    resolved_at  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS song_requests_claim_idx ON song_requests (claim_id, status);

CREATE TABLE IF NOT EXISTS request_votes (
    request_id INTEGER NOT NULL REFERENCES song_requests(id) ON DELETE CASCADE,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    value      SMALLINT NOT NULL CHECK (value IN (-1, 1)),
    PRIMARY KEY (request_id, user_id)
);

CREATE TABLE IF NOT EXISTS reports (
    id          SERIAL PRIMARY KEY,
    claim_id    INTEGER REFERENCES claims(id) ON DELETE CASCADE,
    reporter_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    reason      TEXT NOT NULL,
    -- Snapshot of what was playing when the report was filed.
    track_id    TEXT,
    track_name  TEXT,
    track_set_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'dismissed')),
    admin_note  TEXT,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    resolved_at TIMESTAMPTZ,
    resolved_by INTEGER REFERENCES users(id) ON DELETE SET NULL
);
