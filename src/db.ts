import { chmodSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS members (
  id                   TEXT PRIMARY KEY,
  -- Personal fields are sealed by the Vault (src/vault.ts): *_enc is AES-256-GCM ciphertext, *_idx a keyed blind
  -- index. BOLT keeps no phone number: the network knows the eSIM by sim_id.
  birth_date_enc       TEXT,
  consent_ref_enc      TEXT,
  gender_enc           TEXT,
  country_enc          TEXT,
  token_hash           TEXT NOT NULL UNIQUE,
  sim_id               TEXT UNIQUE,
  activation_code_enc  TEXT,
  -- Hash of the member's recovery code (shown to them once). See src/access.ts.
  recovery_code_hash   TEXT UNIQUE,
  -- The logged-in phone's push token (sealed: it identifies a device) and its language, for notifications.
  push_token_enc       TEXT,
  push_lang            TEXT,
  bucket_mb            INTEGER NOT NULL DEFAULT 0 CHECK (bucket_mb >= 0),
  -- Data used at the 32 kbit/s floor (when the bucket was empty), in kB: paid back first from the
  -- data the member earns next, so their own ads pay for it.
  floor_owed_kb        INTEGER NOT NULL DEFAULT 0 CHECK (floor_owed_kb >= 0),
  -- Poll attention checks the member got wrong (never what they answered). At the limit, polls switch
  -- off until polls_blocked_until; after that they're back and the count starts again.
  poll_strikes         INTEGER NOT NULL DEFAULT 0 CHECK (poll_strikes >= 0),
  -- What's left of this paid month's premium data, in MB. Use counts against it first while premium runs.
  premium_mb_left      INTEGER NOT NULL DEFAULT 0 CHECK (premium_mb_left >= 0),
  -- Only used when the network charges a monthly fee per line. What this line has paid towards it, in
  -- millicents: the eSIM fee's leftover, then BOLT's share of what this member's own ads and polls bring in.
  -- Charged daily (line_fund_day); when it's empty the line is closed (line_closed_at), so the fee stops.
  line_fund_mc         INTEGER NOT NULL DEFAULT 0,
  line_fund_day        TEXT,
  line_warned_at       TEXT,
  line_closed_at       TEXT,
  polls_blocked_until  TEXT,
  -- Rewarded surveys from the survey network (BitLabs): on since surveys_on_at, after the member read who runs them.
  -- surveys_off is set when they stopped for good: 'reversals' after surveyReversalLimit surveys were taken back,
  -- 'network' while the survey network bans the member. survey_owed_mb is data from taken-back surveys, paid back
  -- from what the member earns next (like data used past the 32 kbit/s reserve).
  -- Under 16 (the Dutch age of digital consent) a parent has to agree first. They do on BOLT's parent page, from a
  -- link the member shares (parent_token_hash, valid until parent_token_expires): the eSIM is paid (by them, or
  -- earlier by the member) and they prove with their bank that they are 18 or over. parent_consent_at is when both
  -- were done, consent_ref_enc the order and the check. The same link lets the parent withdraw consent, which
  -- deletes the account.
  parent_consent_at    TEXT,
  -- The bank check of age (iDIN, becoming itsme; src/gateways/age-check.ts). age_checked_at: when the member's own
  -- check passed (their verified date of birth then replaced the one they typed). age_check_idx: a keyed blind
  -- index of the bank identity that did it, so one bank identity verifies one account. parent_checked_at and
  -- parent_check_idx: the same for the parent who agreed (under 16), kept as part of the consent record. The parent's
  -- index is keyed with this child's id, so it differs for every child: nothing here shows who are siblings.
  -- Ads from Google (AdMob), only after the member opted in (google_ads_at). Under 16 the parent decides first, on the
  -- parent page (parent_google_ads); the member can still leave it off.
  google_ads_at        TEXT,
  parent_google_ads    INTEGER NOT NULL DEFAULT 0,
  age_checked_at       TEXT,
  age_check_idx        TEXT UNIQUE,
  parent_checked_at    TEXT,
  parent_check_idx     TEXT,
  parent_token_hash    TEXT UNIQUE,
  parent_token_expires TEXT,
  surveys_on_at        TEXT,
  surveys_off          TEXT CHECK (surveys_off IN ('reversals', 'network')),
  survey_reversals     INTEGER NOT NULL DEFAULT 0 CHECK (survey_reversals >= 0),
  survey_owed_mb       INTEGER NOT NULL DEFAULT 0 CHECK (survey_owed_mb >= 0),
  bucket_updated_at    TEXT NOT NULL,
  applied_profile      TEXT CHECK (applied_profile IN ('FLOOR_32K', 'FREE_1M', 'PREMIUM_MAX')),
  created_at           TEXT NOT NULL,
  -- Set when the member deleted their account. The row stays, emptied of personal data,
  -- so the payment records the tax rules require us to keep still have something to point at.
  deleted_at           TEXT
);

CREATE TABLE IF NOT EXISTS subscriptions (
  member_id       TEXT PRIMARY KEY REFERENCES members(id),
  status          TEXT NOT NULL CHECK (status IN ('active', 'past_due', 'lapsed', 'cancelled')),
  paid_through    TEXT,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_at   TEXT,
  updated_at      TEXT NOT NULL
);

-- Passkeys: only the public key and a signature counter. The private key never leaves the phone.
CREATE TABLE IF NOT EXISTS passkeys (
  id           TEXT PRIMARY KEY,
  member_id    TEXT NOT NULL REFERENCES members(id),
  public_key   TEXT NOT NULL,
  counter      INTEGER NOT NULL DEFAULT 0,
  transports   TEXT,
  created_at   TEXT NOT NULL,
  last_used_at TEXT
);
CREATE INDEX IF NOT EXISTS passkeys_member ON passkeys(member_id);

-- One-time challenges for creating or using a passkey. They expire after a few minutes.
-- One-time tickets the app passes to AdMob instead of the member id, so Google never gets an id that
-- stays the same from one ad to the next. Each one credits at most one ad, and only for an hour.
CREATE TABLE IF NOT EXISTS ad_tickets (
  ticket_hash    TEXT PRIMARY KEY,
  member_id      TEXT NOT NULL REFERENCES members(id),
  created_at     TEXT NOT NULL,
  transaction_id TEXT
);
CREATE INDEX IF NOT EXISTS ad_tickets_member ON ad_tickets (member_id, created_at);

-- The random id a survey company knows a member by: a different one for each company, never the member id, and
-- a new one each time the member turns surveys on again. Kept after they're turned off so a late payment or
-- take-back still finds the member.
-- forget_at: the member turned surveys off or deleted their account, so the company has to delete its profile.
-- BitLabs is asked through its API (retried on every tick); the others delete on request, which staff forward
-- and mark as sent in the console. forgotten_at: asked. A deleted account's ids go then; others after a year.
CREATE TABLE IF NOT EXISTS survey_ids (
  uid          TEXT PRIMARY KEY,
  member_id    TEXT NOT NULL REFERENCES members(id),
  provider     TEXT NOT NULL CHECK (provider IN ('bitlabs', 'tapresearch', 'theoremreach', 'inbrain', 'ayet', 'primeearn')),
  created_at   TEXT NOT NULL,
  forget_at    TEXT,
  forgotten_at TEXT
);
CREATE INDEX IF NOT EXISTS survey_ids_member ON survey_ids (member_id);
CREATE INDEX IF NOT EXISTS survey_ids_forget ON survey_ids (forget_at) WHERE forget_at IS NOT NULL AND forgotten_at IS NULL;

-- What the survey network paid for each finished survey, and took back (negative, with ref: the payment it
-- reverses). Keyed by the network's transaction id, so a repeated callback never counts twice.
CREATE TABLE IF NOT EXISTS survey_payments (
  transaction_id TEXT PRIMARY KEY,
  member_id      TEXT NOT NULL REFERENCES members(id),
  revenue_mc     INTEGER NOT NULL,
  mb             INTEGER NOT NULL,
  ref            TEXT,
  created_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS survey_payments_ref ON survey_payments (ref) WHERE ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS survey_payments_member ON survey_payments (member_id, created_at);

CREATE TABLE IF NOT EXISTS passkey_challenges (
  id         TEXT PRIMARY KEY,
  purpose    TEXT NOT NULL CHECK (purpose IN ('register', 'login')),
  member_id  TEXT REFERENCES members(id),
  challenge  TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at    TEXT
);

CREATE TABLE IF NOT EXISTS esim_orders (
  id           TEXT PRIMARY KEY,
  member_id    TEXT NOT NULL REFERENCES members(id),
  amount_cents INTEGER NOT NULL,
  kind         TEXT NOT NULL DEFAULT 'esim' CHECK (kind IN ('esim', 'replacement')),
  -- Paid by a parent from the parent page (one half of their consent for a member under 16; their bank check of
  -- age is the other).
  parent_consent INTEGER NOT NULL DEFAULT 0,
  -- The parent link (hashed) that order was made from. When it's paid, that link is the one that keeps working,
  -- so the parent who paid can always withdraw, even if the member made a newer link meanwhile.
  parent_token_hash TEXT,
  status       TEXT NOT NULL CHECK (status IN ('open', 'paid', 'failed', 'refund_due', 'refunded')),
  created_at   TEXT NOT NULL,
  paid_at      TEXT,
  -- The payment provider's id for the payment, needed for refunds.
  payment_ref  TEXT,
  refunded_at  TEXT
);
CREATE INDEX IF NOT EXISTS esim_orders_member ON esim_orders(member_id);

-- Bank checks of age, started and finished. state_hash: SHA-256 of the random state sent to the bank (single use);
-- nonce and verifier_enc (the PKCE verifier, sealed) are emptied once the check is finished. Rows stay, with no
-- personal data, to count a member's checks: the eSIM fee pays for each one. parent_token_hash: the parent link a
-- parent's check was started from, which becomes the link that withdraws consent.
CREATE TABLE IF NOT EXISTS age_checks (
  id                TEXT PRIMARY KEY,
  member_id         TEXT NOT NULL REFERENCES members(id),
  purpose           TEXT NOT NULL CHECK (purpose IN ('member', 'parent')),
  state_hash        TEXT UNIQUE,
  nonce             TEXT,
  verifier_enc      TEXT,
  parent_token_hash TEXT,
  -- A parent's check: the child's date of birth as the parent gave it (sealed). It replaces the one the child typed
  -- once the parent passes, and is emptied when the check finishes.
  child_birth_date_enc TEXT,
  -- A parent's check: whether they allow ads from Google for the child (applied once they pass).
  allow_google_ads  INTEGER NOT NULL DEFAULT 0,
  created_at        TEXT NOT NULL,
  finished_at       TEXT,
  outcome           TEXT
);
CREATE INDEX IF NOT EXISTS age_checks_member ON age_checks(member_id);

-- BOLT's own copy of each sponsor video (messages and sponsored weeks), served from BOLT's server so no sponsor sees
-- who watched. MP4, checked by its bytes (core/video.ts). source_url: the link it was downloaded from, or 'upload'.
-- A campaign without a video here is never shown.
CREATE TABLE IF NOT EXISTS campaign_videos (
  campaign_id  TEXT PRIMARY KEY REFERENCES campaigns(id),
  content_type TEXT NOT NULL CHECK (content_type IN ('video/mp4')),
  data         BLOB NOT NULL,
  hash         TEXT NOT NULL,
  source_url   TEXT NOT NULL,
  stored_at    TEXT NOT NULL
);

-- Survey companies the member opted in to, one by one, after reading who the company is, where it's based and what it
-- sees. Only those can be opened. Opting out of one asks that company to delete what it holds.
CREATE TABLE IF NOT EXISTS survey_optins (
  member_id    TEXT NOT NULL REFERENCES members(id),
  provider     TEXT NOT NULL,
  opted_in_at  TEXT NOT NULL,
  PRIMARY KEY (member_id, provider)
);

-- A sponsored week's banner: the sponsor's ad that stays on the member's home screen for the week. Uploaded by staff,
-- served by BOLT itself (the sponsor never sees who looks at it). PNG, JPEG or WebP, checked by its bytes (core/banner.ts).
CREATE TABLE IF NOT EXISTS campaign_banners (
  campaign_id  TEXT PRIMARY KEY REFERENCES campaigns(id),
  content_type TEXT NOT NULL CHECK (content_type IN ('image/png', 'image/jpeg', 'image/webp')),
  data         BLOB NOT NULL,
  width        INTEGER NOT NULL,
  height       INTEGER NOT NULL,
  hash         TEXT NOT NULL,
  text         TEXT,
  updated_at   TEXT NOT NULL
);

-- A new eSIM for the same number after a lost phone. It waits before taking effect,
-- so the holder of the current eSIM is warned and can stop a SIM swap.
CREATE TABLE IF NOT EXISTS esim_replacements (
  id           TEXT PRIMARY KEY,
  member_id    TEXT NOT NULL REFERENCES members(id),
  order_id     TEXT REFERENCES esim_orders(id),
  status       TEXT NOT NULL CHECK (status IN ('waiting', 'done', 'cancelled')),
  requested_at TEXT NOT NULL,
  effective_at TEXT NOT NULL,
  done_at      TEXT
);
CREATE INDEX IF NOT EXISTS esim_replacements_due ON esim_replacements(status, effective_at);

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
  source         TEXT NOT NULL CHECK (source IN ('welcome', 'courtesy', 'premium', 'admob', 'direct', 'sponsor_week', 'poll', 'survey')),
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
  active       INTEGER NOT NULL DEFAULT 1,
  -- What the sponsor pays per 1,000 finished views, in cents.
  cpm_cents    INTEGER NOT NULL DEFAULT 0,
  starts_at    TEXT,
  ends_at      TEXT,
  -- Stop after this many finished views (the sponsor's budget). NULL: no cap.
  max_views    INTEGER,
  -- Targeting: only age, gender and country. JSON arrays; NULL means everyone.
  max_age      INTEGER,
  target_countries TEXT,
  target_genders   TEXT,
  -- The sponsor login allowed to see this campaign's report.
  sponsor_account_id TEXT REFERENCES sponsor_accounts(id),
  -- 'views': paid per 1,000 finished messages. 'week': a sponsored week, paid per member who joins.
  -- 'poll': a sponsored poll, paid per completed answer.
  kind         TEXT NOT NULL DEFAULT 'views' CHECK (kind IN ('views', 'week', 'poll')),
  week_mb     INTEGER,
  week_price_cents INTEGER,
  -- Poll: what the sponsor pays per completed answer, in cents, and the questions as JSON:
  -- [{ "text": "...", "options": ["...", "..."] }]. Choices only: no free text.
  poll_price_cents INTEGER,
  poll_questions   TEXT
);

-- Poll answers, only as totals: per poll, question, option, age group, gender and country.
-- No member id, no time, and no link between one person's answers to different questions.
CREATE TABLE IF NOT EXISTS poll_answers (
  campaign_id TEXT NOT NULL REFERENCES campaigns(id),
  question    INTEGER NOT NULL,
  option      INTEGER NOT NULL,
  age_band    TEXT NOT NULL,
  gender      TEXT NOT NULL,
  country     TEXT NOT NULL,
  count       INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (campaign_id, question, option, age_band, gender, country)
);

-- A member's sponsored week: a brand paid for their data (at 1 Mbit/s, like all free data) until ends_at.
CREATE TABLE IF NOT EXISTS sponsored_weeks (
  id          TEXT PRIMARY KEY,
  member_id   TEXT NOT NULL REFERENCES members(id),
  campaign_id TEXT NOT NULL REFERENCES campaigns(id),
  starts_at   TEXT NOT NULL,
  ends_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sponsored_weeks_member ON sponsored_weeks(member_id, ends_at);

-- Logins for advertisers. They see their own campaigns' totals and nothing else.
CREATE TABLE IF NOT EXISTS sponsor_accounts (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  token_hash  TEXT NOT NULL UNIQUE,
  created_at  TEXT NOT NULL,
  disabled_at TEXT
);

-- What sponsors are told: counts per campaign, day, age group, gender and country.
-- No row here can be tied to a member; nothing per viewer is kept with these dimensions.
CREATE TABLE IF NOT EXISTS campaign_stats (
  campaign_id TEXT NOT NULL REFERENCES campaigns(id),
  day         TEXT NOT NULL,
  age_band    TEXT NOT NULL,
  gender      TEXT NOT NULL,
  country     TEXT NOT NULL,
  started     INTEGER NOT NULL DEFAULT 0,
  finished    INTEGER NOT NULL DEFAULT 0,
  mb_given    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (campaign_id, day, age_band, gender, country)
);

CREATE TABLE IF NOT EXISTS views (
  id            TEXT PRIMARY KEY,
  member_id     TEXT REFERENCES members(id),
  campaign_id   TEXT NOT NULL REFERENCES campaigns(id),
  token_hash    TEXT NOT NULL,
  started_at    TEXT NOT NULL,
  duration_sec  INTEGER NOT NULL,
  -- The data promised when the view started, sized from the sponsor's price (see src/free-plan.ts).
  reward_mb     INTEGER NOT NULL DEFAULT 0,
  -- Operational only (who may complete which view, rotation). Reports come from campaign_stats.
  completed_at  TEXT,
  -- Polls: where BOLT put its check question, its right answer and how many choices it had. Never the
  -- member's answer.
  check_pos     INTEGER,
  check_answer  INTEGER,
  check_choices INTEGER
);
CREATE INDEX IF NOT EXISTS views_started ON views(started_at);
CREATE INDEX IF NOT EXISTS views_member_started ON views(member_id, started_at);

-- Free-plan money per day: what sponsors and eSIM fees brought in, and what the free plan cost.
-- Totals only, no member ids. Amounts in millicents (1/1000 cent). See src/free-plan.ts.
CREATE TABLE IF NOT EXISTS free_ledger (
  day        TEXT NOT NULL,
  account    TEXT NOT NULL,
  amount_mc  INTEGER NOT NULL DEFAULT 0,
  units      INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, account)
);

-- What sponsors paid for their campaigns (they're invoiced after it runs). A campaign whose sponsor owes
-- UNPAID_CAMPAIGN_LIMIT_CENTS waits until a payment is recorded here.
CREATE TABLE IF NOT EXISTS campaign_payments (
  id           TEXT PRIMARY KEY,
  campaign_id  TEXT NOT NULL REFERENCES campaigns(id),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  received_on  TEXT NOT NULL,
  created_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS campaign_payments_campaign ON campaign_payments (campaign_id);

-- One login per staff member, created on the server (npm run staff -- add "Name").
CREATE TABLE IF NOT EXISTS staff_accounts (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  token_hash  TEXT NOT NULL UNIQUE,
  created_at  TEXT NOT NULL,
  disabled_at TEXT
);

-- Who on the staff did what with member data or money. Targets are ids, never personal details.
CREATE TABLE IF NOT EXISTS staff_audit (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  staff_id   TEXT NOT NULL,
  staff_name TEXT NOT NULL,
  action     TEXT NOT NULL,
  target     TEXT,
  at         TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id TEXT,
  type      TEXT NOT NULL,
  detail    TEXT,
  at        TEXT NOT NULL
);
`;

/** Bump when SCHEMA changes in a way CREATE TABLE IF NOT EXISTS can't apply to an existing file. */
const SCHEMA_VERSION = 38;

export function openDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON;');
  if (path !== ':memory:') {
    // Only the account that owns the file may read it (SQLite gives its -wal and -shm files the same mode).
    try {
      chmodSync(path, 0o600);
    } catch {
      // Opened by an account that doesn't own the file: its owner already set who may read it.
    }
    db.exec('PRAGMA journal_mode = WAL;');
    // Another process using the file for a moment (the staff command, a backup) makes a write wait, not fail.
    db.exec('PRAGMA busy_timeout = 5000;');
  }
  const { user_version: version } = db.prepare('PRAGMA user_version').get() as { user_version: number };
  const existing = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'members'").get();
  if (existing && version !== SCHEMA_VERSION) {
    db.close();
    // There is no production data yet, so there are no migrations: an old development database is simply replaced.
    throw new Error(`${path} was created by an older version of BOLT (schema ${version}, need ${SCHEMA_VERSION}). Delete it and start again.`);
  }
  db.exec(SCHEMA);
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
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
