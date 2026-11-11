import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS members (
  id                   TEXT PRIMARY KEY,
  birth_date           TEXT NOT NULL,
  parental_consent_ref TEXT,
  token_hash           TEXT NOT NULL UNIQUE,
  sim_id               TEXT NOT NULL UNIQUE,
  activation_code      TEXT NOT NULL,
  bucket_mb            INTEGER NOT NULL DEFAULT 0 CHECK (bucket_mb >= 0),
  bucket_updated_at    TEXT NOT NULL,
  applied_profile      TEXT CHECK (applied_profile IN ('LIFELINE_128K', 'FREE_1M', 'PREMIUM_MAX')),
  created_at           TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS subscriptions (
  member_id       TEXT PRIMARY KEY REFERENCES members(id),
  status          TEXT NOT NULL CHECK (status IN ('active', 'past_due', 'lapsed', 'cancelled')),
  paid_through    TEXT,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_at   TEXT,
  updated_at      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS payment_accounts (
  member_id        TEXT PRIMARY KEY REFERENCES members(id),
  customer_id      TEXT NOT NULL UNIQUE,
  subscription_id  TEXT,
  first_payment_id TEXT
);

CREATE TABLE IF NOT EXISTS payment_events (
  event_id    TEXT PRIMARY KEY,
  member_id   TEXT NOT NULL REFERENCES members(id),
  type        TEXT NOT NULL,
  received_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS credits (
  transaction_id TEXT PRIMARY KEY,
  member_id      TEXT NOT NULL REFERENCES members(id),
  source         TEXT NOT NULL CHECK (source IN ('welcome', 'courtesy', 'admob', 'direct')),
  outcome        TEXT NOT NULL CHECK (outcome IN ('credited', 'daily_cap', 'not_eligible')),
  mb             INTEGER NOT NULL CHECK (mb >= 0),
  local_day      TEXT NOT NULL,
  pushed_at      TEXT,
  created_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS credits_member_day ON credits(member_id, local_day);
CREATE INDEX IF NOT EXISTS credits_unpushed ON credits(member_id) WHERE pushed_at IS NULL AND mb > 0;

CREATE TABLE IF NOT EXISTS campaigns (
  id           TEXT PRIMARY KEY,
  sponsor      TEXT NOT NULL,
  creative_url TEXT NOT NULL,
  duration_sec INTEGER NOT NULL CHECK (duration_sec > 0),
  category     TEXT NOT NULL,
  min_age      INTEGER NOT NULL DEFAULT 0,
  active       INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS views (
  id           TEXT PRIMARY KEY,
  member_id    TEXT NOT NULL REFERENCES members(id),
  campaign_id  TEXT NOT NULL REFERENCES campaigns(id),
  token_hash   TEXT NOT NULL,
  started_at   TEXT NOT NULL,
  duration_sec INTEGER NOT NULL,
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS views_member_started ON views(member_id, started_at);

CREATE TABLE IF NOT EXISTS events (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id TEXT,
  type      TEXT NOT NULL,
  detail    TEXT,
  at        TEXT NOT NULL
);
`;

export function openDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON;');
  if (path !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);
  return db;
}

export function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
