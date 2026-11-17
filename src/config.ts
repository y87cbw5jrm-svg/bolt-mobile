import { MAX_MARGIN_PERCENT, type CostModel } from './core/economics.js';
import { SURVEY_COMPANIES, SURVEY_LEGAL_MIN_AGE, SURVEY_PROVIDERS, type SurveyProvider } from './core/surveys.js';

export interface Config {
  port: number;
  host: string;
  databasePath: string;
  /** Day boundaries for daily message caps follow this time zone. */
  timezone: string;
  /** Youngest age that can join. Under 16 a parent has to agree (and pay the eSIM) before BOLT starts. */
  minAge: number;
  welcomeBucketMb: number;
  /** The most data one message can give. What it actually gives is what its sponsor's price pays for (see costs). */
  mbPerMessage: number;
  /** A campaign must pay for at least this much data per message, or it can't be added. */
  minMbPerMessage: number;
  /**
   * The last MB of each account, hidden from the member and used at the 32 kbit/s floor. Prepaid (by the
   * eSIM fee at first, then topped up from earned data), so the floor is paid for before it's used.
   */
  floorReserveMb: number;
  /** The most data one poll answer can give. What it gives is what the poll's price pays for. */
  pollMaxMb: number;
  /** A poll must pay for at least this much data per answer, or it can't be added. */
  minMbPerPoll: number;
  /** How many polls a member can answer per day. The same at every age. */
  dailyPollCap: number;
  /** Wrong attention checks after which polls switch off for the member for pollBlockHours. */
  pollStrikeLimit: number;
  /** How long polls stay off after that. Then they come back by themselves and the count starts again. */
  pollBlockHours: number;
  /** How often (in %) the check question BOLT adds to every poll is a simple logic question instead of "pick X". */
  pollLogicPercent: number;
  /**
   * The least BOLT earns per 1,000 AdMob rewarded views, in cents. AdMob rewards are sized from it,
   * so set the same floor on BOLT's ad units in AdMob.
   */
  admobFloorEcpmCents: number;
  /**
   * Opt-in rewarded surveys from BitLabs (Prodege), or null when not set up. The app token opens the survey wall;
   * the app secret checks BitLabs' signature on its callbacks; the S2S token deletes a member's profile at BitLabs.
   */
  bitlabs: { appToken: string; appSecret: string; s2sToken: string } | null;
  /**
   * TapResearch, or null when not set up. The entry URL is the Hosted Link the dashboard gives for one
   * placement; the API secret checks the signature on its postbacks.
   */
  tapresearch: { entryUrl: string; apiSecret: string } | null;
  /** TheoremReach, or null when not set up. The API key opens the survey wall; the secret key checks its callbacks. */
  theoremreach: { apiKey: string; secretKey: string } | null;
  /**
   * inBrain, or null when not set up. The wall URL is the Survey Wall Link from its dashboard; the callback
   * secret checks its callbacks; the panelist secret (optional, '' when unused) signs the member's id on the link.
   */
  inbrain: { wallUrl: string; callbackSecret: string; panelistSecret: string } | null;
  /**
   * ayeT-Studios' Surveywall, or null when not set up. The AdSlot id opens the survey wall; the publisher API key
   * checks the signature ayeT puts in a header of each callback.
   */
  ayet: { adSlotId: string; apiKey: string } | null;
  /** Prime Surveys (PrimeEarn), or null when not set up. The app id opens the survey wall; the salt checks its postbacks. */
  primeearn: { appId: string; salt: string } | null;
  /**
   * The youngest age each survey company's surveys are shown to: its own minimum, never below 16. Raise one
   * with <COMPANY>_MIN_AGE; lower TheoremReach's or inBrain's 18 only once that company has confirmed a lower
   * age in writing.
   */
  surveyCompanyMinAge: Record<SurveyProvider, number>;
  /** Youngest age that can turn surveys on. Never below 16. */
  surveyMinAge: number;
  /**
   * The bank check of age: iDIN (becoming itsme) through Signicat, with OpenID Connect. null means the test check,
   * a form where the tester picks the bank's answer: for development and the test server only, refused in production.
   */
  signicat: { domain: string; clientId: string; clientSecret: string; idp: 'idin' | 'itsme' } | null;
  /** What one bank check costs BOLT, in cents (from the Signicat contract). The eSIM fee pays for it. */
  ageCheckCostCents: number;
  /** Bank checks one member can start: their own and a parent's together. The eSIM fee pays for all of them. */
  ageCheckMaxTries: number;
  /**
   * The youngest a parent or guardian can be to agree for a child under 16, by their bank's date of birth. Not a
   * legal rule: a check against older siblings or friends posing as parents (a parent of a 13-year-old is rarely
   * younger). Never below 18. A younger real parent or guardian goes through support.
   */
  parentMinAge: number;
  /** One parent (bank login) agreeing for more children than this is flagged for staff to look at. */
  parentFlagChildren: number;
  /**
   * Euro cents BOLT counts per US dollar a survey company pays. Deliberately below the real rate: they pay in
   * dollars one to three months later, so exchange-rate moves and transfer costs must not leave data unpaid.
   */
  surveyEurCentsPerUsd: number;
  /** Surveys taken back (rejected or reversed by a survey company) after which surveys switch off for the member for good. */
  surveyReversalLimit: number;
  /**
   * The most survey money, in US dollars, one member can be credited for in any 24 hours, over all companies.
   * Far above what a person can earn, so it only bites if a survey company's key is stolen: it limits what
   * forged callbacks can take.
   */
  surveyDailyCapUsd: number;
  /**
   * The most one campaign's sponsor may owe BOLT at once, in cents. Sponsors are invoiced after their campaign
   * runs; when one owes this much, that campaign waits until staff record a payment. So it's the most BOLT can
   * lose on a campaign whose sponsor never pays.
   */
  unpaidCampaignLimitCents: number;
  /** What the free plan costs BOLT, and the margin it keeps. See src/core/economics.ts. */
  costs: CostModel;
  /**
   * What getting each kind of money paid early costs, in % of it: a factoring company paying sponsor invoices
   * now, a lender advancing AdMob earnings, a survey network's faster payout. It's a cost of that money, so it
   * comes off before the margin: the member's data is sized from what BOLT actually receives, and BOLT's
   * margin stays whole. 0 when BOLT waits for the money (or the sponsor paid up front).
   */
  advanceFeePercent: { sponsors: number; admob: number; surveys: number };
  /** One-off data given when a premium payment fails and the member has no bucket left. 0 turns it off. */
  courtesyBucketMb: number;
  /** Sponsored messages (BOLT's own and ad-network ads) a member can watch per day. The same at every age. */
  dailyMessageCap: number;
  premiumPriceCents: number;
  /** Data at full speed each paid premium month, in MB. After it, BOLT free rules until the next payment. */
  premiumDataMb: number;
  /**
   * Only when the network charges a monthly fee per line (LINE_COST_CENTS_PER_MONTH): warn a member when their
   * line's fund covers this many days or fewer. When it's empty the line is closed, so the fee stops.
   */
  lineWarnDays: number;
  /** A physical SIM card (made and personalised), in cents. */
  simCardCostCents: number;
  /** Sending a physical SIM: postage, envelope and handling, in cents. */
  simDeliveryCostCents: number;
  /** What a member pays for a physical SIM, delivered: at least the eSIM price plus delivery. */
  physicalSimPriceCents: number;
  /** Countries members can join from (ISO 3166-1 alpha-2). */
  countries: string[];
  /** One-time price of the eSIM, including VAT. 0 gives the eSIM away at sign-up. */
  esimPriceCents: number;
  /** Price of a new eSIM for the same number after a lost phone. 0: free. */
  replacementPriceCents: number;
  /** How long a replacement waits, so the current eSIM's holder is warned and can stop it. */
  replacementDelayHours: number;
  /** Delay before each payment retry. After the last one the subscription lapses to BOLT free. */
  retryDelaysHours: number[];
  /** How long premium stays on past the paid period while a renewal settles (SEPA takes days). */
  renewalGraceHours: number;
  viewTokenTtlSec: number;
  /** Shared secret for /internal/* endpoints. Empty refuses every internal call. */
  internalToken: string;
  admobKeysUrl: string;
  /** ad_unit values AdMob sends for BOLT's own rewarded ad units. Callbacks for any other unit are refused. */
  admobAdUnits: string[];
  /** Base URL where Mollie can reach this server, e.g. https://api.boltmobile.example. */
  publicBaseUrl: string;
  /** Mollie API key (test_ or live_). Empty runs with fake payments. */
  mollieApiKey: string;
  /** Where Mollie sends the payer after checkout: a page or app link that reopens the BOLT app. */
  premiumReturnUrl: string;
  /** Base64 of 32 random bytes: seals personal data at rest. Required in production. */
  dataEncryptionKey: string;
  /** Base64 of 32 random bytes, different from the encryption key: blind indexes for phone numbers. Required in production. */
  dataIndexKey: string;
  /** Passkeys: the domain they belong to (the app's associated domain), and a name the phone shows. */
  passkeyRpId: string;
  passkeyRpName: string;
  /**
   * Origins a passkey answer may come from: https://<passkeyRpId> for the iPhone app and the web,
   * android:apk-key-hash:<hash of the app's signing certificate> for the Android app.
   */
  passkeyOrigins: string[];
  /** iOS apps allowed to use BOLT's passkeys, as TEAMID.bundle-id (served in apple-app-site-association). */
  iosAppIds: string[];
  /** The Android app's package and the SHA-256 fingerprints of its signing certificates (served in assetlinks.json). */
  androidPackage: string;
  androidCertSha256: string[];
  /** Browser origins allowed to call the API, e.g. the app's web preview. The phone apps don't need this. */
  corsOrigins: string[];
  /**
   * Behind a load balancer or proxy, which forwarded addresses to trust so rate
   * limits see the member's real IP: true, a number of hops, or addresses. false: none.
   */
  trustProxy: boolean | number | string;
}

function int(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) throw new Error(`${name} must be a whole number of 0 or more, got "${raw}"`);
  return value;
}

function percent(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const value = int(env, name, fallback);
  if (value > MAX_MARGIN_PERCENT) throw new Error(`${name} can be at most ${MAX_MARGIN_PERCENT}, got ${value}`);
  return value;
}

/**
 * Where passkey answers may come from: the web origin of the passkey domain, the Android app (whose
 * origin is the hash of its signing certificate), and any extra origins (the web preview in development).
 */
function passkeyOrigins(env: NodeJS.ProcessEnv): string[] {
  const rpId = env.PASSKEY_RP_ID || 'localhost';
  const extra = list(env, 'PASSKEY_ORIGINS', rpId === 'localhost' ? ['http://localhost:8099', 'http://localhost:8081', 'http://localhost:3000'] : []);
  const android = list(env, 'ANDROID_CERT_SHA256', []).map(
    (hex) => `android:apk-key-hash:${Buffer.from(hex.replace(/:/g, ''), 'hex').toString('base64url')}`,
  );
  return [...new Set([...(rpId === 'localhost' ? [] : [`https://${rpId}`]), ...android, ...extra])];
}

function list(env: NodeJS.ProcessEnv, name: string, fallback: string[]): string[] {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

function proxySetting(raw: string | undefined): boolean | number | string {
  if (!raw || raw === 'false') return false;
  if (raw === 'true') return true;
  return /^\d+$/.test(raw) ? Number(raw) : raw;
}

/** A fee for being paid early, in %. Whole or decimal (1.55); at most 20, more than any offer we found. */
function fee(env: NodeJS.ProcessEnv, name: string): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return 0;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > 20) throw new Error(`${name} must be a percentage from 0 to 20, got ${raw}`);
  return value;
}

/** BitLabs is on only when all three keys are set: half a setup would take surveys it can't check or delete. */
function bitlabs(env: NodeJS.ProcessEnv): Config['bitlabs'] {
  const appToken = env.BITLABS_APP_TOKEN ?? '';
  const appSecret = env.BITLABS_APP_SECRET ?? '';
  const s2sToken = env.BITLABS_S2S_TOKEN ?? '';
  const set = [appToken, appSecret, s2sToken].filter(Boolean).length;
  if (set === 0) return null;
  if (set < 3) throw new Error('Set BITLABS_APP_TOKEN, BITLABS_APP_SECRET and BITLABS_S2S_TOKEN together, or none of them');
  return { appToken, appSecret, s2sToken };
}

/** A value that has to be an https:// link. */
function httpsUrl(name: string, value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be a link starting with https://`);
  }
  if (url.protocol !== 'https:') throw new Error(`${name} must be a link starting with https://`);
  return value;
}

/** A survey company is on only when all its required keys are set: half a setup would take surveys it can't check. */
function allOrNone(env: NodeJS.ProcessEnv, names: string[]): string[] | null {
  const values = names.map((n) => env[n] ?? '');
  const set = values.filter(Boolean).length;
  if (set === 0) return null;
  if (set < names.length) throw new Error(`Set ${names.join(' and ')} together, or none of them`);
  return values;
}

function tapresearch(env: NodeJS.ProcessEnv): Config['tapresearch'] {
  const v = allOrNone(env, ['TAPRESEARCH_ENTRY_URL', 'TAPRESEARCH_API_SECRET']);
  if (!v) return null;
  const entryUrl = httpsUrl('TAPRESEARCH_ENTRY_URL', v[0]!);
  // The Hosted Link from the dashboard; BOLT adds only the member's random id.
  if (new URL(entryUrl).hostname !== 'www.tapresearch.com' || entryUrl.includes('?')) {
    throw new Error('TAPRESEARCH_ENTRY_URL must be the Hosted Link from the TapResearch dashboard, without the ?uid= part');
  }
  return { entryUrl, apiSecret: v[1]! };
}

function theoremreach(env: NodeJS.ProcessEnv): Config['theoremreach'] {
  const v = allOrNone(env, ['THEOREMREACH_API_KEY', 'THEOREMREACH_SECRET_KEY']);
  return v ? { apiKey: v[0]!, secretKey: v[1]! } : null;
}

function inbrain(env: NodeJS.ProcessEnv): Config['inbrain'] {
  const v = allOrNone(env, ['INBRAIN_WALL_URL', 'INBRAIN_CALLBACK_SECRET']);
  if (!v) return null;
  return { wallUrl: httpsUrl('INBRAIN_WALL_URL', v[0]!), callbackSecret: v[1]!, panelistSecret: env.INBRAIN_PANELIST_SECRET ?? '' };
}

function ayet(env: NodeJS.ProcessEnv): Config['ayet'] {
  const v = allOrNone(env, ['AYET_ADSLOT_ID', 'AYET_API_KEY']);
  if (!v) return null;
  if (!/^\d+$/.test(v[0]!)) throw new Error('AYET_ADSLOT_ID must be the number of a Web Surveywall AdSlot in the ayeT-Studios dashboard');
  return { adSlotId: v[0]!, apiKey: v[1]! };
}

function primeearn(env: NodeJS.ProcessEnv): Config['primeearn'] {
  const v = allOrNone(env, ['PRIMEEARN_APP_ID', 'PRIMEEARN_SALT']);
  if (!v) return null;
  if (!/^[A-Za-z0-9_-]+$/.test(v[0]!)) throw new Error('PRIMEEARN_APP_ID must be the Publisher App ID from the Prime Earn dashboard');
  return { appId: v[0]!, salt: v[1]! };
}

function signicat(env: NodeJS.ProcessEnv): Config['signicat'] {
  const v = allOrNone(env, ['SIGNICAT_DOMAIN', 'SIGNICAT_CLIENT_ID', 'SIGNICAT_CLIENT_SECRET']);
  if (!v) return null;
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(v[0]!)) throw new Error('SIGNICAT_DOMAIN must be the account domain from the Signicat dashboard, like bolt.sandbox.signicat.com');
  const idp = env.AGE_CHECK_IDP || 'idin';
  if (idp !== 'idin' && idp !== 'itsme') throw new Error('AGE_CHECK_IDP must be idin or itsme');
  return { domain: v[0]!, clientId: v[1]!, clientSecret: v[2]!, idp };
}

function parentMinAge(env: NodeJS.ProcessEnv): number {
  const age = int(env, 'PARENT_MIN_AGE', 25);
  if (age < 18) throw new Error('PARENT_MIN_AGE cannot be below 18');
  return age;
}

function ageCheckTries(env: NodeJS.ProcessEnv): number {
  const n = int(env, 'AGE_CHECK_MAX_TRIES', 3);
  if (n < 1 || n > 10) throw new Error('AGE_CHECK_MAX_TRIES must be between 1 and 10');
  return n;
}

function surveyDailyCap(env: NodeJS.ProcessEnv): number {
  const usd = int(env, 'SURVEY_DAILY_CAP_USD', 30);
  if (usd < 1) throw new Error('SURVEY_DAILY_CAP_USD must be at least 1');
  return usd;
}

function surveyCompanyMinAge(env: NodeJS.ProcessEnv, floor: number): Record<SurveyProvider, number> {
  const ages = {} as Record<SurveyProvider, number>;
  for (const provider of SURVEY_PROVIDERS) {
    const name = `${provider.toUpperCase()}_MIN_AGE`;
    const age = int(env, name, SURVEY_COMPANIES[provider].minAge);
    if (age < SURVEY_LEGAL_MIN_AGE) throw new Error(`${name} cannot be below ${SURVEY_LEGAL_MIN_AGE}`);
    ages[provider] = Math.max(age, floor);
  }
  return ages;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const minAge = int(env, 'MIN_AGE', 13);
  if (minAge < 13) throw new Error('MIN_AGE cannot be below 13');

  const esimPriceCents = int(env, 'ESIM_PRICE_CENTS', 500);
  // Survey networks take part from 16 in the Netherlands (Toluna's default, Pollfish's youngest), and 16 is
  // the age a member can consent on their own (UAVG art. 5).
  const surveyMinAge = int(env, 'SURVEY_MIN_AGE', 16);
  if (surveyMinAge < 16) throw new Error('SURVEY_MIN_AGE cannot be below 16');
  const retryDelaysHours = list(env, 'RETRY_DELAYS_HOURS', ['24', '72', '168']).map(Number);
  if (retryDelaysHours.some((h) => !Number.isFinite(h) || h <= 0)) {
    throw new Error('RETRY_DELAYS_HOURS must be a comma-separated list of positive numbers');
  }

  const config: Config = {
    port: int(env, 'PORT', 3000),
    host: env.HOST || '127.0.0.1',
    databasePath: env.DATABASE_PATH || 'bolt.db',
    timezone: env.TIMEZONE || 'Europe/Amsterdam',
    minAge,
    welcomeBucketMb: int(env, 'WELCOME_BUCKET_MB', 50),
    mbPerMessage: int(env, 'MB_PER_MESSAGE', 50),
    minMbPerMessage: int(env, 'MIN_MB_PER_MESSAGE', 2),
    floorReserveMb: int(env, 'FLOOR_RESERVE_MB', 5),
    pollMaxMb: int(env, 'POLL_MAX_MB', 500),
    minMbPerPoll: int(env, 'MIN_MB_PER_POLL', 50),
    dailyPollCap: int(env, 'DAILY_POLL_CAP', 5),
    pollStrikeLimit: int(env, 'POLL_STRIKE_LIMIT', 3),
    pollBlockHours: int(env, 'POLL_BLOCK_HOURS', 24),
    pollLogicPercent: int(env, 'POLL_LOGIC_PERCENT', 30),
    // About what rewarded video earns in Western Europe (roughly $3–9 per 1,000). Set your real floor.
    admobFloorEcpmCents: int(env, 'ADMOB_FLOOR_ECPM_CENTS', 500),
    bitlabs: bitlabs(env),
    tapresearch: tapresearch(env),
    theoremreach: theoremreach(env),
    inbrain: inbrain(env),
    ayet: ayet(env),
    primeearn: primeearn(env),
    surveyCompanyMinAge: surveyCompanyMinAge(env, surveyMinAge),
    surveyMinAge,
    signicat: signicat(env),
    // A placeholder: iDIN age checks cost about 30 to 50 cents through brokers in 2025. Set it from the contract.
    ageCheckCostCents: int(env, 'AGE_CHECK_COST_CENTS', 50),
    ageCheckMaxTries: ageCheckTries(env),
    parentMinAge: parentMinAge(env),
    parentFlagChildren: int(env, 'PARENT_FLAG_CHILDREN', 10),
    surveyEurCentsPerUsd: int(env, 'SURVEY_EUR_CENTS_PER_USD', 80),
    surveyReversalLimit: int(env, 'SURVEY_REVERSAL_LIMIT', 3),
    surveyDailyCapUsd: surveyDailyCap(env),
    unpaidCampaignLimitCents: int(env, 'UNPAID_CAMPAIGN_LIMIT_CENTS', 50_000),
    costs: {
      dataCentsPerGb: int(env, 'DATA_COST_CENTS_PER_GB', 150),
      esimCents: int(env, 'ESIM_COST_CENTS', 100),
      lineCentsPerMonth: int(env, 'LINE_COST_CENTS_PER_MONTH', 0),
      vatPercent: int(env, 'VAT_PERCENT', 21),
      marginPercent: percent(env, 'FREE_MARGIN_PERCENT', 30),
    },
    advanceFeePercent: {
      sponsors: fee(env, 'SPONSOR_ADVANCE_FEE_PERCENT'),
      admob: fee(env, 'ADMOB_ADVANCE_FEE_PERCENT'),
      surveys: fee(env, 'SURVEY_ADVANCE_FEE_PERCENT'),
    },
    courtesyBucketMb: int(env, 'COURTESY_BUCKET_MB', 50),
    dailyMessageCap: int(env, 'DAILY_MESSAGE_CAP', 6),
    premiumPriceCents: int(env, 'PREMIUM_PRICE_CENTS', 2000),
    premiumDataMb: int(env, 'PREMIUM_DATA_MB', 10_000),
    lineWarnDays: int(env, 'LINE_WARN_DAYS', 14),
    simCardCostCents: int(env, 'SIM_CARD_COST_CENTS', 150),
    simDeliveryCostCents: int(env, 'SIM_DELIVERY_COST_CENTS', 250),
    countries: list(env, 'COUNTRIES', ['NL']).map((c) => c.toUpperCase()),
    esimPriceCents,
    physicalSimPriceCents: int(env, 'PHYSICAL_SIM_PRICE_CENTS', esimPriceCents + int(env, 'SIM_DELIVERY_COST_CENTS', 250)),
    replacementPriceCents: int(env, 'ESIM_REPLACEMENT_PRICE_CENTS', 500),
    replacementDelayHours: int(env, 'ESIM_REPLACEMENT_DELAY_HOURS', 24),
    retryDelaysHours,
    renewalGraceHours: int(env, 'RENEWAL_GRACE_HOURS', 240),
    viewTokenTtlSec: int(env, 'VIEW_TOKEN_TTL_SEC', 600),
    internalToken: env.INTERNAL_TOKEN ?? '',
    admobKeysUrl: env.ADMOB_KEYS_URL || 'https://www.gstatic.com/admob/reward/verifier-keys.json',
    admobAdUnits: list(env, 'ADMOB_AD_UNITS', []),
    publicBaseUrl: (env.PUBLIC_BASE_URL || 'http://127.0.0.1:3000').replace(/\/+$/, ''),
    mollieApiKey: env.MOLLIE_API_KEY ?? '',
    premiumReturnUrl: env.PREMIUM_RETURN_URL || 'https://boltmobile.example/premium/done',
    corsOrigins: list(env, 'CORS_ORIGINS', []),
    passkeyRpId: env.PASSKEY_RP_ID || 'localhost',
    passkeyRpName: env.PASSKEY_RP_NAME || 'BOLT mobile',
    passkeyOrigins: passkeyOrigins(env),
    iosAppIds: list(env, 'IOS_APP_IDS', []),
    androidPackage: env.ANDROID_PACKAGE ?? '',
    androidCertSha256: list(env, 'ANDROID_CERT_SHA256', []),
    dataEncryptionKey: env.DATA_ENCRYPTION_KEY ?? '',
    dataIndexKey: env.DATA_INDEX_KEY ?? '',
    trustProxy: proxySetting(env.TRUST_PROXY),
  };
  return config;
}
