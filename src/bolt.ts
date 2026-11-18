import { randomInt, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Config } from './config.js';
import { ADULT_AGE, adAgeOf, ageOn, checkAge, DIGITAL_CONSENT_AGE, isValidDate, localDate, type AdAge } from './core/age.js';
import {
  ageBand,
  campaignRevenueCents,
  campaignState,
  eligibleFor,
  GENDERS,
  pollMinSeconds,
  SPONSORED_DAYS,
  type Campaign,
  type CampaignKind,
  type Gender,
  type PollQuestion,
  type Viewer,
} from './core/campaigns.js';
import { makeCheck } from './core/checks.js';
import { dataCostMc, MC_PER_CENT, netOfVatCents } from './core/economics.js';
import { noticeText, type Lang, type Notice } from './core/messages.js';
import { decideProfile, isPremium, type LineState, type Profile } from './core/policy.js';
import { FreePlan } from './free-plan.js';
import { applyPaymentEvent, premiumEndsAt, type PaymentEvent, type Subscription, type SubscriptionStatus } from './core/subscription.js';
import { hashToken, newId, newToken, safeEqual } from './core/tokens.js';
import { transaction } from './db.js';
import type { NetworkGateway } from './gateways/network.js';
import { AgeCheckError, pkceChallenge, randomToken, type AgeChecker, type AgeCheckPurpose, type AgeCheckResult } from './gateways/age-check.js';
import type { SurveyNetwork } from './gateways/surveys.js';
import type { Payer, PaymentProvider } from './gateways/payments.js';
import { DeviceGoneError, type PushSender } from './gateways/push.js';
import { Access } from './access.js';
import type { Vault } from './vault.js';
import { AdmobVerificationError, verifyAdmobCallback, type AdmobKeyStore } from './verify/admob.js';
import { verifyBitlabsUrl } from './verify/bitlabs.js';
import {
  inBrainPanelistSig,
  verifyAyetCallback,
  verifyInBrainCallback,
  verifyPrimeEarnUrl,
  verifyTapResearchQuery,
  verifyTheoremReachUrl,
} from './verify/surveys.js';
import { SURVEY_COMPANIES, SURVEY_PROVIDERS, type SurveyProvider } from './core/surveys.js';

import { BoltError } from './errors.js';

export { BoltError };

export interface BoltDeps {
  db: DatabaseSync;
  config: Config;
  network: NetworkGateway;
  payments: PaymentProvider;
  push: PushSender;
  admobKeys: AdmobKeyStore;
  /** BitLabs' API, for deleting a member's profile there. Only used when config.bitlabs is set. */
  surveys: SurveyNetwork;
  vault: Vault;
  /** The bank check of age (iDIN/itsme through Signicat; a test form in development). */
  ageChecker: AgeChecker;
  now?: () => Date;
}

/**
 * unpaid: waiting for the one-time payment (under 16: for a parent, who pays). age_check: paid, waiting for the
 * member's bank check of age. provisioning: being created. ready: can be installed. too_young: the bank check showed
 * the member is younger than BOLT's minimum age; the payment is refunded.
 */
export type EsimState = 'unpaid' | 'age_check' | 'provisioning' | 'ready' | 'too_young';

/** How a bank check of age ended, for the page the bank sends the member or parent back to. */
export type AgeCheckOutcome =
  | 'ok'
  /** The member is under 16 after all: a parent has to agree now. */
  | 'parent_needed'
  | 'too_young'
  /** A parent check: the person is younger than PARENT_MIN_AGE (or is the child). */
  | 'parent_too_young'
  /** A parent check: by the date of birth the parent gave, the child is younger than BOLT's minimum age. */
  | 'child_too_young'
  /** A parent check: by the date of birth the parent gave, the child is 16 or over and decides for themselves. */
  | 'child_decides'
  /** This bank identity already verified another BOLT account. */
  | 'in_use'
  | 'cancelled'
  | 'failed'
  | 'expired'
  | 'unknown';

/** How long a started bank check can be finished. */
const AGE_CHECK_MINUTES = 30;

export interface MemberStatus {
  memberId: string;
  esim: {
    state: EsimState;
    priceCents: number;
    activationCode: string | null;
  };
  /**
   * The bank check of age. needed: the member (16 or over) still has to do theirs. parent: under 16, the parent's
   * check counts. done: passed (or a parent agreed). triesLeft: checks this account can still start.
   */
  ageCheck: { state: 'needed' | 'parent' | 'done'; triesLeft: number };
  /** Passkeys the member can log in with on another phone. */
  passkeys: number;
  /** Whether this phone gets notifications (data used up, payments, a new eSIM requested). */
  notifications: boolean;
  /** Shared with sponsors only as counts per group. */
  gender: Gender;
  country: string;
  plan: 'premium' | 'free';
  profile: Profile;
  /** False while the network hasn't confirmed the latest profile or data credits. The next tick retries. */
  networkSynced: boolean;
  bucketMb: number;
  /** Data used at the 32 kbit/s floor that the next data the member earns pays back first, in MB. */
  floorOwedMb: number;
  /** Polls: attention checks that may still go wrong before polls switch off, and until when they're off. */
  polls: { strikesLeft: number; blocked: boolean; blockedUntil: string | null };
  /** End of the paid period. Premium can run a few days past it while a renewal settles. */
  premiumUntil: string | null;
  /** While paying for premium: this month's premium data left at full speed, in MB. Null otherwise. */
  premiumDataMb: number | null;
  /**
   * Only when the network charges a monthly fee per line, for free lines: how many days this line's fund still
   * pays for, and whether it's time to warn. When it runs out the line is closed.
   */
  line: { daysLeft: number; warn: boolean } | null;
  /** The line was closed because it stopped paying for itself. A new eSIM brings the member back. */
  lineClosed: boolean;
  renewalPending: boolean;
  subscription: SubscriptionStatus | null;
  /** A new eSIM waiting to take over after a lost phone. */
  replacement: { state: 'waiting'; effectiveAt: string } | null;
  /** A brand paying for this member's data for a week (at 1 Mbit/s, like all free data), until endsAt. */
  sponsoredWeek: {
    sponsor: string;
    endsAt: string;
    /** The sponsor's ad, which stays on the home screen for the week: an image on BOLT's own server, and a line of text. */
    banner: { url: string; width: number; height: number; text: string | null } | null;
  } | null;
  /**
   * Rewarded surveys, or null when the member can't have them (too young for every company, or none set up).
   * companies: the survey companies this member may use, by their age. off: 'reversals' after too many surveys
   * were taken back, 'network' while a survey company bans them. owedMb: data from taken-back surveys, paid
   * back from what the member earns next.
   */
  surveys: {
    on: boolean;
    off: 'reversals' | 'network' | null;
    owedMb: number;
    /** optedIn: the member said yes to this company (only then can it be opened). seat: where the company is based. */
    companies: { id: SurveyProvider; name: string; optedIn: boolean; seat: string }[];
  } | null;
  /**
   * Ads from Google (AdMob): off unless the member opted in. allowed: under 16 only if a parent allowed it on the
   * parent page; from 16 always.
   */
  googleAds: { on: boolean; allowed: boolean };
  isMinor: boolean;
  /** Under 16: whether a parent has agreed yet ('needed' until they have). null from 16. */
  parentConsent: 'needed' | 'given' | null;
  /** How ad networks treat this member: Google's age treatment in the app. */
  adAge: AdAge;
  /** Data added to the line today for what the member did: messages, polls, sponsored weeks and surveys. */
  earnedTodayMb: number;
  messagesLeftToday: number;
  /** Data one finished sponsored message adds, for the app's button. */
  rewardMbPerMessage: number;
  /** Data one ad-network (AdMob) rewarded ad adds now. 0 when AdMob isn't set up. */
  adRewardMb: number;
}

type CreditSource = 'welcome' | 'courtesy' | 'premium' | 'admob' | 'direct' | 'sponsor_week' | 'poll' | 'survey';
type CreditOutcome = 'credited' | 'daily_cap' | 'not_eligible';
type SurveysOff = 'reversals' | 'network';
/** How long a parent link works. */
const PARENT_LINK_DAYS = 14;
/** The most one survey can plausibly pay, in dollars. */
const MAX_SURVEY_USD = 20;

/** A member as stored: personal fields sealed. */
interface StoredMember {
  id: string;
  birth_date_enc: string | null;
  consent_ref_enc: string | null;
  gender_enc: string | null;
  country_enc: string | null;
  token_hash: string;
  sim_id: string | null;
  activation_code_enc: string | null;
  push_token_enc: string | null;
  push_lang: string | null;
  bucket_mb: number;
  floor_owed_kb: number;
  poll_strikes: number;
  polls_blocked_until: string | null;
  surveys_on_at: string | null;
  surveys_off: SurveysOff | null;
  survey_reversals: number;
  survey_owed_mb: number;
  premium_mb_left: number;
  line_fund_mc: number;
  line_fund_day: string | null;
  line_warned_at: string | null;
  line_closed_at: string | null;
  parent_consent_at: string | null;
  google_ads_at: string | null;
  parent_google_ads: number;
  age_checked_at: string | null;
  age_check_idx: string | null;
  parent_checked_at: string | null;
  parent_check_idx: string | null;
  bucket_updated_at: string;
  applied_profile: Profile | null;
  created_at: string;
}

/** A member with personal fields opened, for use in memory only. */
interface MemberRow {
  id: string;
  birth_date: string;
  parental_consent_ref: string | null;
  gender: string | null;
  country: string | null;
  token_hash: string;
  sim_id: string | null;
  activation_code: string | null;
  push_token: string | null;
  push_lang: Lang;
  bucket_mb: number;
  floor_owed_kb: number;
  poll_strikes: number;
  polls_blocked_until: string | null;
  surveys_on_at: string | null;
  surveys_off: SurveysOff | null;
  survey_reversals: number;
  survey_owed_mb: number;
  premium_mb_left: number;
  line_fund_mc: number;
  line_fund_day: string | null;
  line_warned_at: string | null;
  line_closed_at: string | null;
  parent_consent_at: string | null;
  google_ads_at: string | null;
  parent_google_ads: number;
  age_checked_at: string | null;
  age_check_idx: string | null;
  parent_checked_at: string | null;
  parent_check_idx: string | null;
  bucket_updated_at: string;
  applied_profile: Profile | null;
  created_at: string;
}

interface SubscriptionRow {
  member_id: string;
  status: SubscriptionStatus;
  paid_through: string | null;
  failed_attempts: number;
  next_retry_at: string | null;
}

interface CreditRow {
  transaction_id: string;
  mb: number;
}

export interface CampaignRow {
  id: string;
  sponsor: string;
  creative_url: string;
  duration_sec: number;
  category: string;
  min_age: number;
  active: number;
  cpm_cents: number;
  starts_at: string | null;
  ends_at: string | null;
  max_views: number | null;
  max_age: number | null;
  target_countries: string | null;
  target_genders: string | null;
  sponsor_account_id: string | null;
  kind: CampaignKind;
  week_mb: number | null;
  week_price_cents: number | null;
  poll_price_cents: number | null;
  poll_questions: string | null;
}

export interface CampaignInput {
  id?: string;
  sponsor: string;
  creativeUrl: string;
  durationSec: number;
  category: string;
  minAge?: number;
  cpmCents?: number;
  startsAt?: string | null;
  endsAt?: string | null;
  maxViews?: number | null;
  maxAge?: number | null;
  countries?: string[] | null;
  genders?: Gender[] | null;
  sponsorAccountId?: string | null;
  kind?: CampaignKind;
  weekMb?: number | null;
  weekPriceCents?: number | null;
  pollPriceCents?: number | null;
  pollQuestions?: PollQuestion[] | null;
}

/** A poll a member can answer now. */
interface PollOffer {
  id: string;
  sponsor: string;
  questions: number;
  seconds: number;
  rewardMb: number;
}

interface ViewRow {
  id: string;
  member_id: string;
  campaign_id: string;
  token_hash: string;
  started_at: string;
  duration_sec: number;
  reward_mb: number;
  completed_at: string | null;
  check_pos: number | null;
  check_answer: number | null;
  check_choices: number | null;
}

/** How long a one-time AdMob ticket works: long enough for the ad and Google's callback. */
const AD_TICKET_TTL_MS = 3_600_000;
/** More tickets than anyone watches ads in an hour; stops one account filling the table. */
const MAX_AD_TICKETS_PER_HOUR = 30;

export const toCampaign = (r: CampaignRow): Campaign => ({
  id: r.id,
  sponsor: r.sponsor,
  sponsorAccountId: r.sponsor_account_id,
  creativeUrl: r.creative_url,
  durationSec: r.duration_sec,
  category: r.category,
  minAge: r.min_age,
  active: r.active === 1,
  cpmCents: r.cpm_cents,
  startsAt: r.starts_at,
  endsAt: r.ends_at,
  maxViews: r.max_views,
  maxAge: r.max_age,
  countries: r.target_countries ? (JSON.parse(r.target_countries) as string[]) : null,
  genders: r.target_genders ? (JSON.parse(r.target_genders) as Gender[]) : null,
  kind: r.kind,
  weekMb: r.week_mb,
  weekPriceCents: r.week_price_cents,
  pollPriceCents: r.poll_price_cents,
  pollQuestions: r.poll_questions ? (JSON.parse(r.poll_questions) as PollQuestion[]) : null,
});

export class Bolt {
  private readonly db: DatabaseSync;
  private readonly config: Config;
  /** Keeps the free plan paying for itself: sizes rewards and records free-plan money. */
  readonly freePlan: FreePlan;
  /** Logging in without texts: passkeys and a recovery code. */
  readonly access: Access;

  constructor(private readonly deps: BoltDeps) {
    this.db = deps.db;
    this.config = deps.config;
    this.freePlan = new FreePlan({ db: deps.db, config: deps.config, now: () => this.now() });
    this.access = new Access({
      db: deps.db,
      config: deps.config,
      now: () => this.now(),
      startSession: (memberId, reason) => this.startSession(memberId, reason),
      status: (memberId) => this.status(memberId),
      memberExists: (memberId) => Boolean(this.db.prepare('SELECT 1 FROM members WHERE id = ? AND deleted_at IS NULL').get(memberId)),
      logEvent: (memberId, type, detail) => this.logEvent(memberId, type, detail),
    });
  }

  private get vault(): Vault {
    return this.deps.vault;
  }

  // ---------------------------------------------------------------- members

  async signup(input: { birthDate: string; gender?: Gender; country?: string }) {
    if (!isValidDate(input.birthDate)) {
      throw new BoltError('invalid_birth_date', 400, 'Birth date must be a real date written as YYYY-MM-DD.');
    }
    const gender = input.gender ?? 'undisclosed';
    if (!GENDERS.includes(gender)) throw new BoltError('invalid_gender', 400, 'Unknown gender option.');
    const country = (input.country ?? this.config.countries[0] ?? 'NL').toUpperCase();
    if (!this.config.countries.includes(country)) {
      throw new BoltError('country_not_served', 403, 'BOLT is not available in your country yet.');
    }
    const decision = checkAge(input.birthDate, this.today(), this.config.minAge);
    if (!decision.allowed) throw new BoltError('below_min_age', 403, `BOLT is open to members aged ${this.config.minAge} and over.`);

    const memberId = newId('mbr');
    const token = newToken();
    const now = this.now();
    this.db
      .prepare(
        `INSERT INTO members (id, birth_date_enc, consent_ref_enc, gender_enc, country_enc, token_hash, bucket_mb, bucket_updated_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(
        memberId,
        this.vault.seal('birth_date', input.birthDate),
        // Set once a parent agrees (under 16): see applyOrderEvent.
        this.vault.seal('consent_ref', null),
        this.vault.seal('gender', gender),
        this.vault.seal('country', country),
        hashToken(token),
        now.toISOString(),
        now.toISOString(),
      );
    this.logEvent(memberId, 'member.created', { isMinor: decision.isMinor, needsParent: decision.needsParent });

    // No eSIM yet: it's made once the eSIM is paid and the age is checked with a bank (from 16: the member's own
    // check; under 16: a parent's, who agrees). See readyForEsim.
    const m = this.member(memberId);
    const esim = m.sim_id && m.activation_code ? { simId: m.sim_id, activationCode: m.activation_code } : null;
    // Shown once, here: how the member gets back in on a new phone if they have no passkey.
    const { recoveryCode } = this.access.newRecoveryCode(memberId);
    return { memberId, token, recoveryCode, esim, status: this.status(memberId) };
  }

  // ---------------------------------------------------------- parents

  /** Under the age of digital consent (16 in the Netherlands): a parent has to agree before BOLT starts. */
  private needsParent(m: MemberRow): boolean {
    return ageOn(m.birth_date, this.today()) < DIGITAL_CONSENT_AGE;
  }

  /**
   * A link for a parent, to share from the app. On it the parent reads what BOLT is and keeps, agrees and pays the
   * eSIM, and can later withdraw consent. The token is in the fragment (#), which browsers never send to a server,
   * so it isn't in any log; the page passes it in a header. A new link replaces the old one.
   */
  parentLink(memberId: string): { url: string; expiresAt: string } {
    const m = this.member(memberId);
    if (!this.needsParent(m)) throw new BoltError('no_parent_needed', 409, 'From 16 you decide for yourself.');
    // Once a parent agreed, their link is how they withdraw: a new one would quietly take that away. The same once a
    // parent paid from their link: they finish there, with their bank.
    if (m.parent_consent_at) throw new BoltError('consent_given', 409, 'Your parent already agreed. They can use the link they have.');
    if (this.db.prepare("SELECT 1 FROM esim_orders WHERE member_id = ? AND kind = 'esim' AND status = 'paid' AND parent_token_hash IS NOT NULL").get(memberId)) {
      throw new BoltError('parent_paid', 409, 'Your parent already paid. They finish on the link they have.');
    }
    const token = newToken();
    const expiresAt = new Date(this.now().getTime() + PARENT_LINK_DAYS * 86_400_000).toISOString();
    this.db.prepare('UPDATE members SET parent_token_hash = ?, parent_token_expires = ? WHERE id = ?').run(hashToken(token), expiresAt, memberId);
    this.logEvent(memberId, 'parent.link_created', {});
    return { url: `${this.config.publicBaseUrl}/parent#${token}`, expiresAt };
  }

  /** The member a parent link belongs to, while it's valid and the member is under 16. */
  memberForParentToken(token: string): string {
    const row = this.db
      .prepare('SELECT id, parent_token_expires FROM members WHERE parent_token_hash = ? AND deleted_at IS NULL')
      .get(hashToken(token)) as { id: string; parent_token_expires: string } | undefined;
    if (!row || Date.parse(row.parent_token_expires) <= this.now().getTime() || !this.needsParent(this.member(row.id))) {
      throw new BoltError('invalid_parent_link', 404, 'This link is no longer valid. Ask your child to send a new one from the BOLT app.');
    }
    return row.id;
  }

  /** What the parent page shows: only what the parent needs to decide. No member id, number or other personal data. */
  parentPage(token: string) {
    const m = this.member(this.memberForParentToken(token));
    return {
      age: ageOn(m.birth_date, this.today()),
      consentGiven: m.parent_consent_at !== null,
      consentedAt: m.parent_consent_at,
      // Whether the eSIM is paid (by the parent, or earlier by the member): then only the bank check is left.
      paid: this.config.esimPriceCents === 0 || this.hasPaidOrder(m.id),
      ageCheckTriesLeft: this.ageCheckTriesLeft(m.id),
      googleAdsAllowed: m.parent_google_ads === 1,
      minAge: this.config.minAge,
      parentMinAge: this.config.parentMinAge,
      esimPriceCents: this.config.esimPriceCents,
      premiumPriceCents: this.config.premiumPriceCents,
      premiumDataMb: this.config.premiumDataMb,
    };
  }

  /**
   * The parent agrees, in two steps, and gives the child's date of birth: BOLT goes by that, not by what the child
   * typed. First the eSIM is paid, on the payment provider's page (iDEAL), unless it already is. Then the parent
   * proves with their bank (iDIN/itsme) that they are at least PARENT_MIN_AGE. Consent is recorded once both are done
   * (maybeRecordParentConsent). Each call returns the next step: the payment page, or the bank.
   *
   * A child of 16 or over (by the parent's date) decides for themselves: that date applies at once, since it only
   * means the child must now prove their age with their own bank. Under the minimum age, nothing happens.
   */
  async parentConsent(
    token: string,
    childBirthDate: string,
    allowGoogleAds = false,
  ): Promise<{ checkoutUrl: string | null; ageCheckUrl: string | null; childDecides: boolean }> {
    const m = this.member(this.memberForParentToken(token));
    if (m.parent_consent_at) throw new BoltError('consent_given', 409, 'You have already agreed.');
    if (!isValidDate(childBirthDate) || childBirthDate > this.today()) {
      throw new BoltError('invalid_birth_date', 400, "Fill in your child's date of birth.");
    }
    const childAge = ageOn(childBirthDate, this.today());
    if (childAge < this.config.minAge) {
      throw new BoltError('child_too_young', 403, `BOLT is open to children aged ${this.config.minAge} and over.`);
    }
    if (childAge >= DIGITAL_CONSENT_AGE) {
      this.db.prepare('UPDATE members SET birth_date_enc = ? WHERE id = ?').run(this.vault.seal('birth_date', childBirthDate), m.id);
      this.logEvent(m.id, 'parent.child_decides', {});
      return { checkoutUrl: null, ageCheckUrl: null, childDecides: true };
    }
    if (this.config.esimPriceCents > 0 && !this.hasPaidOrder(m.id)) {
      const { checkoutUrl } = await this.createEsimOrder(m, hashToken(token));
      return { checkoutUrl, ageCheckUrl: null, childDecides: false };
    }
    return {
      checkoutUrl: null,
      ageCheckUrl: await this.startAgeCheck(m.id, 'parent', hashToken(token), childBirthDate, allowGoogleAds),
      childDecides: false,
    };
  }

  /** After agreeing, the parent allows ads from Google for the child, or stops allowing them (which turns them off). */
  parentGoogleAds(token: string, allow: boolean) {
    const m = this.member(this.memberForParentToken(token));
    if (!m.parent_consent_at) throw new BoltError('consent_needed', 409, 'Agree first; then you can choose about ads from Google.');
    this.db
      .prepare('UPDATE members SET parent_google_ads = ?, google_ads_at = CASE WHEN ? = 1 THEN google_ads_at ELSE NULL END WHERE id = ?')
      .run(allow ? 1 : 0, allow ? 1 : 0, m.id);
    this.logEvent(m.id, allow ? 'parent.google_ads_allowed' : 'parent.google_ads_stopped', {});
    return this.parentPage(token);
  }

  /**
   * Record a parent's consent once the eSIM is paid and the parent passed their bank check. `tokenHash` is the
   * parent link they used, which keeps working (to withdraw) until the member turns 16. Returns whether it was
   * recorded now. Safe to call more than once.
   */
  private maybeRecordParentConsent(memberId: string, tokenHash: string | null): boolean {
    const m = this.member(memberId);
    if (m.parent_consent_at || !m.parent_checked_at || !this.needsParent(m)) return false;
    const order = this.db
      .prepare("SELECT id, parent_token_hash FROM esim_orders WHERE member_id = ? AND kind = 'esim' AND status = 'paid' ORDER BY paid_at DESC LIMIT 1")
      .get(memberId) as { id: string; parent_token_hash: string | null } | undefined;
    if (!order && this.config.esimPriceCents > 0) return false;
    const ref = `${order ? `order:${order.id}` : 'free'} bank:${m.parent_checked_at}`;
    this.recordParentConsent(memberId, ref, this.now().toISOString(), tokenHash ?? order?.parent_token_hash ?? null);
    return true;
  }

  /**
   * Record consent. The link the parent agreed with then keeps working until the member turns 16, so they can
   * withdraw it: `tokenHash` is that link, which wins over any newer link the member made while the parent paid.
   */
  private recordParentConsent(memberId: string, ref: string, at: string, tokenHash: string | null) {
    const [y = 0, mo = 1, d = 1] = this.member(memberId).birth_date.split('-').map(Number);
    const sixteen = new Date(Date.UTC(y + DIGITAL_CONSENT_AGE, mo - 1, d)).toISOString();
    this.db
      .prepare('UPDATE members SET parent_consent_at = ?, consent_ref_enc = ?, parent_token_hash = COALESCE(?, parent_token_hash), parent_token_expires = ? WHERE id = ?')
      .run(at, this.vault.seal('consent_ref', ref), tokenHash, sixteen, memberId);
    this.logEvent(memberId, 'parent.consented', {});
  }

  // -------------------------------------------------------------- eSIM order

  /** Start paying the one-time eSIM price. Returns the checkout link (for the member or a parent). */
  async orderEsim(memberId: string) {
    const m = this.member(memberId);
    // Under 16 the parent pays, on the parent page: that payment is their consent.
    if (this.needsParent(m) && !m.parent_consent_at) {
      throw new BoltError('parent_consent_required', 403, 'You are under 16, so a parent or guardian has to agree first. Send them your parent link.');
    }
    return this.createEsimOrder(m, null);
  }

  /** `parentTokenHash`: the parent link the order was made from, when a parent pays it (their consent). */
  private async createEsimOrder(m: MemberRow, parentTokenHash: string | null) {
    const byParent = parentTokenHash !== null;
    const memberId = m.id;
    if (m.sim_id || this.hasPaidOrder(memberId) || this.config.esimPriceCents === 0) {
      throw new BoltError('already_ordered', 409, 'Your eSIM is already paid for.');
    }
    const orderId = newId('ord');
    const amountCents = this.config.esimPriceCents;
    this.db
      .prepare("INSERT INTO esim_orders (id, member_id, amount_cents, status, created_at, parent_consent, parent_token_hash) VALUES (?, ?, ?, 'open', ?, ?, ?)")
      .run(orderId, memberId, amountCents, this.now().toISOString(), byParent ? 1 : 0, parentTokenHash);
    try {
      const { checkoutUrl } = await this.deps.payments.createOneOffPayment({
        memberId,
        orderId,
        amountCents,
        description: 'BOLT eSIM',
        // The parent lands back on the parent page, which thanks them; the member's own payment goes back to the app.
        ...(byParent ? { redirectUrl: `${this.config.publicBaseUrl}/parent?paid=1` } : {}),
      });
      return { orderId, checkoutUrl, amountCents };
    } catch {
      this.db.prepare("UPDATE esim_orders SET status = 'failed' WHERE id = ?").run(orderId);
      throw new BoltError('payments_unavailable', 503, "We couldn't reach the payment provider. Try again in a few minutes.");
    }
  }

  /**
   * Apply an eSIM payment result. A paid order creates the eSIM (retried on the
   * next tick if the network is down). A second paid order for the same member
   * is marked for a refund instead of creating another eSIM.
   */
  async applyOrderEvent(input: { eventId: string; orderId: string; type: 'order.paid' | 'order.failed'; paymentRef?: string }) {
    const order = this.db.prepare('SELECT * FROM esim_orders WHERE id = ?').get(input.orderId) as
      | { id: string; member_id: string; status: string; kind: 'esim' | 'replacement'; amount_cents: number; parent_consent: number; parent_token_hash: string | null }
      | undefined;
    if (!order) throw new BoltError('unknown_order', 404, 'Order not found.');
    const now = this.now().toISOString();

    const newlyPaid = transaction(this.db, (): boolean | 'replacement' | null => {
      if (this.db.prepare('SELECT 1 FROM payment_events WHERE event_id = ?').get(input.eventId)) return null;
      this.db
        .prepare('INSERT INTO payment_events (event_id, member_id, type, received_at) VALUES (?, ?, ?, ?)')
        .run(input.eventId, order.member_id, input.type, now);
      if (input.type === 'order.failed') {
        this.db.prepare("UPDATE esim_orders SET status = 'failed' WHERE id = ? AND status = 'open'").run(order.id);
        return false;
      }
      const current = this.db.prepare('SELECT status FROM esim_orders WHERE id = ?').get(order.id) as { status: string };
      if (current.status === 'paid' || current.status === 'refund_due') return false;
      const member = this.db.prepare('SELECT sim_id, deleted_at FROM members WHERE id = ?').get(order.member_id) as
        | { sim_id: string | null; deleted_at: string | null }
        | undefined;
      const refundDue = () => {
        this.db
          .prepare("UPDATE esim_orders SET status = 'refund_due', paid_at = ?, payment_ref = ? WHERE id = ?")
          .run(now, input.paymentRef ?? null, order.id);
        this.logEvent(order.member_id, 'order.refund_due', { orderId: order.id });
        return false;
      };
      const markPaid = () => {
        this.db.prepare("UPDATE esim_orders SET status = 'paid', paid_at = ?, payment_ref = ? WHERE id = ?").run(now, input.paymentRef ?? null, order.id);
        this.freePlan.esimPaid(order.amount_cents);
        this.logEvent(order.member_id, 'order.paid', { orderId: order.id, kind: order.kind });
      };
      if (!member || member.deleted_at) return refundDue();
      if (order.kind === 'replacement') {
        if (!member.sim_id || this.waitingReplacement(order.member_id)) return refundDue();
        markPaid();
        this.insertReplacement(order.member_id, order.id);
        return 'replacement';
      }
      if (member.sim_id || this.hasPaidOrder(order.member_id)) return refundDue();
      markPaid();
      if (order.parent_token_hash && !this.maybeRecordParentConsent(order.member_id, order.parent_token_hash)) {
        // Under 16: the payment is one half of a parent's consent, their bank check the other, still to come. Until
        // then the link the parent paid from is the one that works, even if the child made a newer one meanwhile.
        this.db
          .prepare('UPDATE members SET parent_token_hash = ?, parent_token_expires = ? WHERE id = ? AND parent_consent_at IS NULL')
          .run(order.parent_token_hash, new Date(Date.parse(now) + PARENT_LINK_DAYS * 86_400_000).toISOString(), order.member_id);
      }
      return true;
    });
    if (newlyPaid === null) return { duplicate: true, status: this.status(order.member_id) };
    if (newlyPaid === true) await this.reconcile(order.member_id);
    if (newlyPaid === 'replacement') {
      const waiting = this.waitingReplacement(order.member_id);
      if (waiting) {
        const m = this.member(order.member_id);
        await this.notify(m, { kind: 'replacementRequested', when: this.formatWhen(waiting.effectiveAt, m.push_lang) });
      }
    }
    return { duplicate: false, status: this.status(order.member_id) };
  }

  // ------------------------------------------------------------ age checks

  /** From 16 the member proves their own age with their bank. Under 16 the parent's check counts instead. */
  private needsAgeCheck(m: MemberRow): boolean {
    return !this.needsParent(m) && m.age_checked_at === null && m.parent_consent_at === null;
  }

  /** Whether the age rules allow making the eSIM: a parent agreed (under 16), or the age was checked with a bank. */
  private readyForEsim(m: MemberRow): boolean {
    if (ageOn(m.birth_date, this.today()) < this.config.minAge) return false;
    return this.needsParent(m) ? m.parent_consent_at !== null : m.age_checked_at !== null || m.parent_consent_at !== null;
  }

  private ageChecksUsed(memberId: string): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM age_checks WHERE member_id = ?').get(memberId) as { n: number }).n;
  }

  /** Bank checks started after `since` (all of them when null). */
  private ageChecksSince(memberId: string, since: string | null): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM age_checks WHERE member_id = ? AND created_at > ?').get(memberId, since ?? '') as { n: number }).n;
  }

  private ageCheckTriesLeft(memberId: string): number {
    return Math.max(0, this.config.ageCheckMaxTries - this.ageChecksUsed(memberId));
  }

  /** Where the bank sends the person back. Registered with Signicat as the client's redirect URI. */
  get ageCheckRedirectUri(): string {
    return `${this.config.publicBaseUrl}/v1/age-check/callback`;
  }

  /** From 16: the member starts their bank check, after paying the eSIM. Returns the bank's page to open. */
  async startMemberAgeCheck(memberId: string): Promise<{ url: string }> {
    const m = this.member(memberId);
    if (!this.needsAgeCheck(m)) {
      throw new BoltError('no_age_check_needed', 409, this.needsParent(m) ? 'Under 16 a parent agrees, and their bank check counts.' : 'Your age is already checked.');
    }
    // The eSIM fee pays for the check, so it comes after the payment.
    if (this.config.esimPriceCents > 0 && !this.hasPaidOrder(memberId)) {
      throw new BoltError('esim_not_paid', 409, 'Pay for your eSIM first, then check your age with your bank.');
    }
    return { url: await this.startAgeCheck(memberId, 'member', null) };
  }

  /** Start a bank check: a single-use state, nonce and PKCE verifier, kept until the bank sends the person back. */
  private async startAgeCheck(
    memberId: string,
    purpose: AgeCheckPurpose,
    parentTokenHash: string | null,
    childBirthDate: string | null = null,
    allowGoogleAds = false,
  ): Promise<string> {
    if (this.ageCheckTriesLeft(memberId) <= 0) {
      throw new BoltError('age_check_limit', 429, 'No more bank checks can be started for this account. Contact BOLT support.');
    }
    const state = randomToken();
    const nonce = randomToken();
    const verifier = randomToken();
    let url: string;
    try {
      url = await this.deps.ageChecker.authorizeUrl({ purpose, state, nonce, codeChallenge: pkceChallenge(verifier), redirectUri: this.ageCheckRedirectUri });
    } catch {
      throw new BoltError('age_check_unavailable', 503, "We couldn't reach the bank check right now. Try again in a few minutes.");
    }
    this.db
      .prepare(
        'INSERT INTO age_checks (id, member_id, purpose, state_hash, nonce, verifier_enc, parent_token_hash, child_birth_date_enc, allow_google_ads, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        newId('agc'),
        memberId,
        purpose,
        hashToken(state),
        nonce,
        this.vault.seal('age_check_verifier', verifier),
        parentTokenHash,
        this.vault.seal('child_birth_date', childBirthDate),
        allowGoogleAds ? 1 : 0,
        this.now().toISOString(),
      );
    // Each check costs BOLT, passed or not: the eSIM fee pays for up to ageCheckMaxTries of them.
    this.freePlan.ageCheckStarted();
    this.logEvent(memberId, 'age_check.started', { purpose });
    return url;
  }

  /**
   * The bank sent the person back (GET /v1/age-check/callback). Each check finishes once: a replayed, unknown or
   * late answer does nothing. Returns what to tell them, never personal data.
   */
  async finishAgeCheck(input: { state?: string; code?: string; error?: string }): Promise<{ purpose: AgeCheckPurpose | null; outcome: AgeCheckOutcome }> {
    if (!input.state) return { purpose: null, outcome: 'unknown' };
    const row = this.db.prepare('SELECT * FROM age_checks WHERE state_hash = ?').get(hashToken(input.state)) as
      | {
          id: string;
          member_id: string;
          purpose: AgeCheckPurpose;
          nonce: string | null;
          verifier_enc: string | null;
          parent_token_hash: string | null;
          child_birth_date_enc: string | null;
          allow_google_ads: number;
          created_at: string;
          finished_at: string | null;
        }
      | undefined;
    if (!row || row.finished_at || !row.nonce || !row.verifier_enc) return { purpose: row?.purpose ?? null, outcome: 'unknown' };
    // Claim it before anything slow, so a second callback for the same check can't run it again.
    const now = this.now();
    const claimed = this.db
      .prepare('UPDATE age_checks SET finished_at = ?, state_hash = NULL, nonce = NULL, verifier_enc = NULL, child_birth_date_enc = NULL WHERE id = ? AND finished_at IS NULL')
      .run(now.toISOString(), row.id);
    if (Number(claimed.changes) !== 1) return { purpose: row.purpose, outcome: 'unknown' };
    const finish = (outcome: AgeCheckOutcome) => {
      this.db.prepare('UPDATE age_checks SET outcome = ? WHERE id = ?').run(outcome, row.id);
      this.logEvent(row.member_id, 'age_check.finished', { purpose: row.purpose, outcome });
      return { purpose: row.purpose, outcome };
    };
    if (now.getTime() - Date.parse(row.created_at) > AGE_CHECK_MINUTES * 60_000) return finish('expired');
    if (input.error || !input.code) return finish('cancelled');
    let m: MemberRow;
    try {
      m = this.member(row.member_id);
    } catch {
      return finish('unknown');
    }
    let result: AgeCheckResult;
    try {
      result = await this.deps.ageChecker.redeem({
        purpose: row.purpose,
        code: input.code,
        codeVerifier: this.vault.open('age_check_verifier', row.verifier_enc),
        nonce: row.nonce,
        redirectUri: this.ageCheckRedirectUri,
      });
    } catch (err) {
      // Why it failed goes to the event log; AgeCheckError messages hold no personal data.
      this.logEvent(m.id, 'age_check.error', { error: err instanceof AgeCheckError ? err.message : 'provider unreachable' });
      return finish('failed');
    }
    const identity = this.vault.index('bank_identity', result.subject);
    const outcome =
      row.purpose === 'member'
        ? await this.applyMemberAgeCheck(m, result, identity)
        : await this.applyParentAgeCheck(
            m,
            result,
            identity,
            row.parent_token_hash,
            this.vault.open('child_birth_date', row.child_birth_date_enc),
            row.allow_google_ads === 1,
          );
    return finish(outcome);
  }

  /** The member's own check: the date of birth from their bank replaces the one they typed. */
  private async applyMemberAgeCheck(m: MemberRow, result: AgeCheckResult, identity: string): Promise<AgeCheckOutcome> {
    if (!this.needsAgeCheck(m)) return m.age_checked_at ? 'ok' : 'unknown';
    // One bank identity verifies one BOLT account, and never the account of a child it agreed for as a parent:
    // otherwise one adult could make any number of accounts look adult.
    if (this.parentIdentity(m.id, result.subject) === m.parent_check_idx || this.db.prepare('SELECT 1 FROM members WHERE age_check_idx = ? AND id != ?').get(identity, m.id)) {
      return 'in_use';
    }
    const birthDate = result.birthDate;
    const age = ageOn(birthDate, this.today());
    const tooYoung = age < this.config.minAge;
    try {
      transaction(this.db, () => {
        this.db
          .prepare('UPDATE members SET birth_date_enc = ?, age_checked_at = ?, age_check_idx = ? WHERE id = ?')
          .run(this.vault.seal('birth_date', birthDate), this.now().toISOString(), identity, m.id);
        this.logEvent(m.id, 'age_check.passed', { sameAsTyped: ageOn(m.birth_date, this.today()) === age });
        if (tooYoung) {
          // Too young for BOLT at all: no eSIM, and the payment goes back (staff refund it from the console).
          this.db.prepare("UPDATE esim_orders SET status = 'refund_due' WHERE member_id = ? AND kind = 'esim' AND status = 'paid'").run(m.id);
          this.logEvent(m.id, 'order.refund_due', { reason: 'below_min_age' });
        }
      });
    } catch {
      // The same bank identity finished another account's check at the same moment (the index is unique).
      return 'in_use';
    }
    if (tooYoung) return 'too_young';
    if (age < DIGITAL_CONSENT_AGE) return 'parent_needed';
    await this.reconcile(m.id);
    return 'ok';
  }

  /**
   * A parent's check: their bank's date of birth shows they are at least PARENT_MIN_AGE (it isn't stored). Then the
   * child's date of birth as the parent gave it replaces the one the child typed, and with the eSIM paid, consent is
   * recorded.
   */
  private async applyParentAgeCheck(
    m: MemberRow,
    result: AgeCheckResult,
    identity: string,
    tokenHash: string | null,
    childBirthDate: string | null,
    allowGoogleAds: boolean,
  ): Promise<AgeCheckOutcome> {
    // The member's own bank identity can't be their parent too.
    if (ageOn(result.birthDate, this.today()) < this.config.parentMinAge || identity === m.age_check_idx) return 'parent_too_young';
    if (m.parent_consent_at) return 'ok';
    if (!this.needsParent(m) || !childBirthDate) return 'unknown';
    const childAge = ageOn(childBirthDate, this.today());
    this.db.prepare('UPDATE members SET birth_date_enc = ? WHERE id = ?').run(this.vault.seal('birth_date', childBirthDate), m.id);
    this.logEvent(m.id, 'parent.age_checked', { childAgeAsTyped: ageOn(m.birth_date, this.today()) === childAge });
    if (childAge < this.config.minAge) {
      // Too young for BOLT at all, by the parent's word: no eSIM, and the payment goes back.
      this.db.prepare("UPDATE esim_orders SET status = 'refund_due' WHERE member_id = ? AND kind = 'esim' AND status = 'paid'").run(m.id);
      this.logEvent(m.id, 'order.refund_due', { reason: 'below_min_age' });
      return 'child_too_young';
    }
    // 16 or over: the child decides, and proves their age with their own bank.
    if (childAge >= DIGITAL_CONSENT_AGE) return 'child_decides';
    this.db
      .prepare('UPDATE members SET parent_checked_at = ?, parent_check_idx = ?, parent_google_ads = ? WHERE id = ?')
      .run(this.now().toISOString(), this.parentIdentity(m.id, result.subject), allowGoogleAds ? 1 : 0, m.id);
    if (this.maybeRecordParentConsent(m.id, tokenHash)) await this.reconcile(m.id);
    return 'ok';
  }

  /**
   * How a parent's bank login is kept with a child's consent: a keyed hash of the login together with that child's
   * account, so it's different for every child. BOLT can still tell "this is the bank login of this child's parent",
   * but can't tell which children have the same parent: it keeps nothing about who are siblings.
   */
  private parentIdentity(memberId: string, subject: string): string {
    return this.vault.index('parent_bank_identity', `${memberId}\u0000${subject}`);
  }

  pricing() {
    return {
      currency: 'EUR',
      esimPriceCents: this.config.esimPriceCents,
      premiumPriceCents: this.config.premiumPriceCents,
      premiumDataMb: this.config.premiumDataMb,
      physicalSimPriceCents: this.config.physicalSimPriceCents,
      replacementPriceCents: this.config.replacementPriceCents,
      replacementDelayHours: this.config.replacementDelayHours,
    };
  }

  /** Choices for the sign-up form. */
  signupOptions() {
    return { countries: this.config.countries, genders: GENDERS };
  }

  /** The member changes what they told us about their gender. */
  updateProfile(memberId: string, input: { gender: Gender }) {
    this.member(memberId);
    if (!GENDERS.includes(input.gender)) throw new BoltError('invalid_gender', 400, 'Unknown gender option.');
    this.db.prepare('UPDATE members SET gender_enc = ? WHERE id = ?').run(this.vault.seal('gender', input.gender), memberId);
    return this.status(memberId);
  }

  // -------------------------------------------------------- eSIM replacement

  /**
   * A new eSIM for the same number, for a member whose phone is lost. It is
   * paid like the first eSIM, then waits (24 hours by default): the current
   * eSIM gets a text and its holder can log in with a code sent to it and stop
   * the swap. Only then does the network issue the new profile.
   */
  async requestReplacement(memberId: string) {
    const m = this.member(memberId);
    if (!m.sim_id) throw new BoltError('no_esim', 409, "You don't have an eSIM to replace yet.");
    if (this.waitingReplacement(memberId)) throw new BoltError('replacement_pending', 409, 'A new eSIM is already on its way.');
    const amountCents = this.config.replacementPriceCents;

    if (amountCents === 0) {
      const effectiveAt = transaction(this.db, () => this.insertReplacement(memberId, null));
      await this.notify(m, { kind: 'replacementRequested', when: this.formatWhen(effectiveAt, m.push_lang) });
      return { orderId: null, checkoutUrl: null, amountCents, status: this.status(memberId) };
    }

    const orderId = newId('ord');
    this.db
      .prepare("INSERT INTO esim_orders (id, member_id, kind, amount_cents, status, created_at) VALUES (?, ?, 'replacement', ?, 'open', ?)")
      .run(orderId, memberId, amountCents, this.now().toISOString());
    try {
      const { checkoutUrl } = await this.deps.payments.createOneOffPayment({ memberId, orderId, amountCents, description: 'BOLT replacement eSIM' });
      return { orderId, checkoutUrl, amountCents, status: this.status(memberId) };
    } catch {
      this.db.prepare("UPDATE esim_orders SET status = 'failed' WHERE id = ?").run(orderId);
      throw new BoltError('payments_unavailable', 503, "We couldn't reach the payment provider. Try again in a few minutes.");
    }
  }

  /** Stop a waiting replacement. Its payment, if any, is marked for a refund. */
  cancelReplacement(memberId: string) {
    this.member(memberId);
    const r = this.db.prepare("SELECT id, order_id FROM esim_replacements WHERE member_id = ? AND status = 'waiting'").get(memberId) as
      | { id: string; order_id: string | null }
      | undefined;
    if (!r) throw new BoltError('no_replacement', 409, 'There is no new eSIM waiting.');
    transaction(this.db, () => {
      this.db.prepare("UPDATE esim_replacements SET status = 'cancelled' WHERE id = ?").run(r.id);
      if (r.order_id) {
        const paid = this.db.prepare("SELECT amount_cents FROM esim_orders WHERE id = ? AND status = 'paid'").get(r.order_id) as { amount_cents: number } | undefined;
        if (paid) {
          this.db.prepare("UPDATE esim_orders SET status = 'refund_due' WHERE id = ?").run(r.order_id);
          // It will be refunded: no longer money the free plan has.
          this.freePlan.esimRefunded(paid.amount_cents);
        }
      }
      this.logEvent(memberId, 'replacement.cancelled', { replacementId: r.id });
    });
    return this.status(memberId);
  }

  /** Carry out replacements whose waiting time is over. Failures are retried on the next tick. */
  async processReplacements(): Promise<number> {
    const due = this.db
      .prepare("SELECT r.id, r.member_id, m.sim_id FROM esim_replacements r JOIN members m ON m.id = r.member_id WHERE r.status = 'waiting' AND r.effective_at <= ? AND m.deleted_at IS NULL")
      .all(this.now().toISOString()) as { id: string; member_id: string; sim_id: string | null }[];
    let done = 0;
    for (const r of due) {
      if (!r.sim_id) continue;
      try {
        const next = await this.deps.network.replaceEsim(r.sim_id);
        const at = this.now().toISOString();
        transaction(this.db, () => {
          this.db
            .prepare('UPDATE members SET sim_id = ?, activation_code_enc = ?, applied_profile = NULL WHERE id = ?')
            .run(next.simId, this.vault.seal('activation_code', next.activationCode), r.member_id);
          this.db.prepare("UPDATE esim_replacements SET status = 'done', done_at = ? WHERE id = ?").run(at, r.id);
          this.freePlan.esimCreated(0);
          this.logEvent(r.member_id, 'replacement.done', { from: r.sim_id, to: next.simId });
        });
        await this.reconcile(r.member_id);
        done++;
      } catch (err) {
        this.logEvent(r.member_id, 'replacement.failed', { error: String(err) });
      }
    }
    return done;
  }

  /** Member id for an app token, or null. */
  authenticate(token: string): string | null {
    const row = this.db.prepare('SELECT id FROM members WHERE token_hash = ? AND deleted_at IS NULL').get(hashToken(token)) as
      | { id: string }
      | undefined;
    return row?.id ?? null;
  }

  private esimState(m: MemberRow): EsimState {
    if (m.sim_id) return 'ready';
    if (ageOn(m.birth_date, this.today()) < this.config.minAge) return 'too_young';
    // Under 16 the parent page takes it from here (parentConsent: 'needed'), paid or not.
    if (this.needsParent(m) && !m.parent_consent_at) return 'unpaid';
    if (this.config.esimPriceCents > 0 && !this.hasPaidOrder(m.id)) return 'unpaid';
    return this.needsAgeCheck(m) ? 'age_check' : 'provisioning';
  }

  status(memberId: string): MemberStatus {
    const m = this.member(memberId);
    const sub = this.subscription(memberId);
    const profile = decideProfile(this.lineState(m), this.now());
    // Paying for premium, and whether this month's premium data is left: sponsored messages and polls only
    // come back once it's used.
    const paying = isPremium(this.premiumEnds(sub), this.now());
    const premium = profile === 'PREMIUM_MAX';
    const hasSim = m.sim_id !== null;
    const week = this.activeSponsoredWeek(memberId);
    const optedIn = this.surveyOptIns(memberId);
    const surveyCompanies = this.surveyCompaniesFor(m).map((id) => ({ id, name: SURVEY_COMPANIES[id].name, optedIn: optedIn.has(id), seat: SURVEY_COMPANIES[id].seat }));
    return {
      memberId,
      esim: {
        state: this.esimState(m),
        priceCents: this.config.esimPriceCents,
        activationCode: m.activation_code,
      },
      ageCheck: {
        state: this.needsParent(m) && !m.parent_consent_at ? 'parent' : this.needsAgeCheck(m) ? 'needed' : 'done',
        triesLeft: this.ageCheckTriesLeft(memberId),
      },
      passkeys: this.access.passkeyCount(memberId),
      notifications: m.push_token !== null,
      gender: (m.gender as Gender | null) ?? 'undisclosed',
      country: m.country ?? 'NL',
      plan: paying ? 'premium' : 'free',
      profile,
      networkSynced: !hasSim || (m.applied_profile === profile && this.unpushedCredits(memberId).length === 0),
      // What the member can use at full or 1 Mbit/s speed: the hidden 32 kbit/s reserve isn't shown.
      bucketMb: Math.max(0, m.bucket_mb - this.config.floorReserveMb),
      floorOwedMb: Math.ceil(m.floor_owed_kb / 1000),
      polls: (({ strikesLeft, blocked, blockedUntil }) => ({ strikesLeft, blocked, blockedUntil }))(this.pollStanding(m)),
      premiumUntil: paying ? (sub?.paidThrough ?? null) : null,
      premiumDataMb: paying ? m.premium_mb_left : null,
      line: hasSim && !paying ? this.lineStanding(m) : null,
      lineClosed: !hasSim && m.line_closed_at !== null,
      renewalPending: paying && sub?.paidThrough != null && Date.parse(sub.paidThrough) <= this.now().getTime(),
      subscription: sub?.status ?? null,
      replacement: this.waitingReplacement(memberId),
      sponsoredWeek: week ? { sponsor: week.sponsor, endsAt: week.endsAt, banner: week.banner } : null,
      surveys: surveyCompanies.length > 0 ? { on: m.surveys_on_at !== null, off: m.surveys_off, owedMb: m.survey_owed_mb, companies: surveyCompanies } : null,
      googleAds: { on: this.googleAdsOn(m), allowed: this.googleAdsAllowed(m) },
      isMinor: ageOn(m.birth_date, this.today()) < ADULT_AGE,
      parentConsent: this.needsParent(m) ? (m.parent_consent_at ? 'given' : 'needed') : null,
      adAge: adAgeOf(ageOn(m.birth_date, this.today())),
      earnedTodayMb: (
        this.db
          .prepare(
            `SELECT COALESCE(SUM(mb), 0) AS mb FROM credits WHERE member_id = ? AND local_day = ? AND outcome = 'credited'
               AND source IN ('admob', 'direct', 'sponsor_week', 'poll', 'survey')`,
          )
          .get(memberId, this.today()) as { mb: number }
      ).mb,
      messagesLeftToday: premium || !hasSim ? 0 : Math.max(0, this.config.dailyMessageCap - this.adCreditsToday(memberId)),
      // What the next message would give: it depends on what its sponsor pays.
      rewardMbPerMessage: premium || !hasSim ? 0 : (this.nextMessage(m)?.rewardMb ?? 0),
      adRewardMb: premium || !hasSim || this.config.admobAdUnits.length === 0 ? 0 : this.freePlan.admobReward(),
    };
  }

  // ------------------------------------------------- sponsored messages: direct

  /** Start a direct-sold sponsored message. The app plays it, then calls completeView with the token. */
  startView(memberId: string) {
    const m = this.member(memberId);
    if (!m.sim_id) throw new BoltError('no_esim', 409, 'Your eSIM is not ready yet.');
    const st = this.status(memberId);
    if (st.profile === 'PREMIUM_MAX') throw new BoltError('premium_member', 409, "No sponsored messages while you have premium data left.");
    if (st.messagesLeftToday <= 0) {
      throw new BoltError('daily_cap', 429, `You've watched today's ${this.config.dailyMessageCap} messages. More tomorrow.`);
    }

    const next = this.nextMessage(m);
    if (!next) throw new BoltError('no_campaign', 404, 'No sponsored messages are available right now.');
    return this.beginView(m, next.campaign, next.rewardMb);
  }

  /**
   * The message this member would get next, and the data it gives. Each message gives what its
   * sponsor's price pays for after the margin, so a campaign whose price pays for nothing right
   * now isn't shown. During a sponsored week that brand's messages come first; otherwise the
   * one seen least today.
   */
  private nextMessage(m: MemberRow): { campaign: Campaign; rewardMb: number } | null {
    const margin = this.freePlan.margin().marginPercent;
    const payable = this.runningCampaignsFor(m, 'views')
      .map((campaign) => ({ campaign, rewardMb: this.freePlan.rewardForCpm(campaign.cpmCents, margin) }))
      .filter((c) => c.rewardMb > 0);
    const week = this.activeSponsoredWeek(m.id);
    const shown = this.viewsToday(m.id);
    const first = (c: Campaign) => (week?.sponsorAccountId && c.sponsorAccountId === week.sponsorAccountId ? 0 : 1);
    const [next] = payable.sort((a, b) => first(a.campaign) - first(b.campaign) || (shown.get(a.campaign.id) ?? 0) - (shown.get(b.campaign.id) ?? 0));
    return next ?? null;
  }

  // ---------------------------------------------------------- sponsored polls

  /**
   * Sponsored polls this member can answer now, and how many more they can answer today. Each
   * gives what its price per answer pays for after the margin. Each poll can be answered once.
   */
  polls(memberId: string): { leftToday: number; blocked: boolean; blockedUntil: string | null; polls: PollOffer[] } {
    const m = this.member(memberId);
    const standing = this.pollStanding(m);
    if (standing.blocked) return { leftToday: 0, blocked: true, blockedUntil: standing.blockedUntil, polls: [] };
    if (!m.sim_id || this.onPremiumData(m)) return { leftToday: 0, blocked: false, blockedUntil: null, polls: [] };
    const leftToday = Math.max(0, this.config.dailyPollCap - this.pollsToday(memberId));
    const answered = new Set(
      (
        this.db
          .prepare('SELECT DISTINCT campaign_id FROM views WHERE member_id = ? AND completed_at IS NOT NULL')
          .all(memberId) as { campaign_id: string }[]
      ).map((r) => r.campaign_id),
    );
    const margin = this.freePlan.margin().marginPercent;
    const polls = this.runningCampaignsFor(m, 'poll')
      .filter((c) => !answered.has(c.id))
      .map((c) => ({
        id: c.id,
        sponsor: c.sponsor,
        // The brand's questions plus BOLT's check question.
        questions: (c.pollQuestions?.length ?? 0) + 1,
        seconds: pollMinSeconds((c.pollQuestions?.length ?? 0) + 1),
        rewardMb: this.freePlan.rewardForPoll(c.pollPriceCents ?? 0, margin),
      }))
      .filter((p) => p.rewardMb > 0);
    return { leftToday, blocked: false, blockedUntil: null, polls };
  }

  /**
   * Where a member stands with polls: how many attention checks they may still get wrong, and until when
   * polls are off. Once that time has passed, polls are back and the count starts again from zero.
   */
  private pollStanding(m: MemberRow) {
    const until = m.polls_blocked_until;
    if (until && Date.parse(until) > this.now().getTime()) return { strikes: m.poll_strikes, strikesLeft: 0, blocked: true, blockedUntil: until };
    const strikes = until ? 0 : m.poll_strikes;
    return { strikes, strikesLeft: Math.max(0, this.config.pollStrikeLimit - strikes), blocked: false, blockedUntil: null };
  }

  /** Staff: give a member polls back after a mistaken block. Their strikes start again from zero. */
  restorePolls(memberId: string) {
    this.member(memberId);
    this.db.prepare('UPDATE members SET poll_strikes = 0, polls_blocked_until = NULL WHERE id = ?').run(memberId);
    this.logEvent(memberId, 'polls.restored', {});
    return this.status(memberId);
  }

  /** Start answering a poll: returns its questions and a one-time token, like a message view. */
  startPoll(memberId: string, campaignId: string, lang?: Lang) {
    const m = this.member(memberId);
    const { leftToday, blocked, polls } = this.polls(memberId);
    if (blocked) throw new BoltError('polls_blocked', 403, "Polls are off for a day: answers showed the questions weren't read.");
    if (m.sim_id && leftToday <= 0) throw new BoltError('daily_cap', 429, "You've answered today's polls. More tomorrow.");
    const poll = polls.find((p) => p.id === campaignId);
    const campaign = this.runningCampaignsFor(m, 'poll').find((c) => c.id === campaignId);
    if (!poll || !campaign) throw new BoltError('poll_unavailable', 409, "This poll isn't available to you right now.");
    // BOLT's check question, new for this member and this poll, at a random place. Its right answer stays here.
    const own = campaign.pollQuestions ?? [];
    const check = makeCheck(lang ?? m.push_lang, this.config.pollLogicPercent);
    const pos = randomInt(own.length + 1);
    const questions = [...own.slice(0, pos), { text: check.text, options: check.options }, ...own.slice(pos)].map((q) => ({ text: q.text, options: q.options }));
    const minSeconds = pollMinSeconds(questions.length);
    const view = this.beginView(m, campaign, poll.rewardMb, { durationSec: minSeconds, check: { pos, answer: check.answer, choices: check.options.length } });
    return {
      viewId: view.viewId,
      viewToken: view.viewToken,
      sponsor: campaign.sponsor,
      questions,
      minSeconds,
      rewardMb: poll.rewardMb,
      expiresAt: view.expiresAt,
    };
  }

  /**
   * Finish a poll. The answers are added to anonymous totals (per question, choice, age group,
   * gender and country) and never stored with the member; then the data is credited.
   */
  async answerPoll(memberId: string, viewId: string, viewToken: string, answers: number[]) {
    const view = this.db.prepare('SELECT * FROM views WHERE id = ? AND member_id = ?').get(viewId, memberId) as ViewRow | undefined;
    if (!view) throw new BoltError('unknown_view', 404, 'That poll was not found.');
    if (!safeEqual(view.token_hash, hashToken(viewToken))) throw new BoltError('bad_view_token', 403, 'The poll token does not match.');
    if (view.completed_at) throw new BoltError('already_completed', 409, 'You have already answered this poll.');
    this.assertLatestView(memberId, viewId);
    const campaign = toCampaign(this.db.prepare('SELECT * FROM campaigns WHERE id = ?').get(view.campaign_id) as unknown as CampaignRow);
    const questions = campaign.pollQuestions;
    if (campaign.kind !== 'poll' || !questions) throw new BoltError('not_a_poll', 400, 'That is not a poll.');
    // The answer to BOLT's check question sits at check_pos; the rest belong to the brand's questions, in order.
    const pos = view.check_pos;
    const checkAnswer = pos === null ? null : answers[pos];
    const own = pos === null ? answers : [...answers.slice(0, pos), ...answers.slice(pos + 1)];
    const inRange = (a: number | undefined, choices: number) => a !== undefined && Number.isInteger(a) && a >= 0 && a < choices;
    if (
      answers.length !== questions.length + (pos === null ? 0 : 1) ||
      own.some((a, i) => !inRange(a, questions[i]!.options.length)) ||
      (pos !== null && !inRange(checkAnswer ?? undefined, view.check_choices ?? 0))
    ) {
      throw new BoltError('invalid_answers', 400, 'Pick one answer for every question.');
    }
    const elapsedMs = this.now().getTime() - Date.parse(view.started_at);
    if (elapsedMs < view.duration_sec * 1000) throw new BoltError('too_early', 409, 'Take a moment to read the questions.');
    if (elapsedMs > this.config.viewTokenTtlSec * 1000) throw new BoltError('view_expired', 410, 'This poll expired. Start it again.');

    const now = this.now();
    const result = transaction(this.db, () => {
      if (this.pollStanding(this.member(memberId)).blocked) throw new BoltError('polls_blocked', 403, "Polls are off for a day: answers showed the questions weren't read.");
      if (this.pollsToday(memberId) >= this.config.dailyPollCap) {
        throw new BoltError('daily_cap', 429, "You've answered today's polls. More tomorrow.");
      }
      // One answer per member per poll, whatever was started: the brand pays per person, and the totals count people.
      if (this.db.prepare('SELECT 1 FROM views WHERE member_id = ? AND campaign_id = ? AND completed_at IS NOT NULL AND id != ?').get(memberId, campaign.id, viewId)) {
        throw new BoltError('already_completed', 409, 'You have already answered this poll.');
      }
      const marked = this.db.prepare('UPDATE views SET completed_at = ? WHERE id = ? AND completed_at IS NULL').run(now.toISOString(), viewId);
      if (Number(marked.changes) !== 1) throw new BoltError('already_completed', 409, 'You have already answered this poll.');
      const member = this.member(memberId);

      // An attention check answered wrong: the answers aren't counted, the brand doesn't pay, the member gets
      // no data and a strike. At the limit, polls switch off for a day. Only the count is kept, never the answers.
      if (pos !== null && checkAnswer !== view.check_answer) {
        const strikes = this.pollStanding(member).strikes + 1;
        const until = strikes >= this.config.pollStrikeLimit ? new Date(now.getTime() + this.config.pollBlockHours * 3_600_000).toISOString() : null;
        this.db.prepare('UPDATE members SET poll_strikes = ?, polls_blocked_until = ? WHERE id = ?').run(strikes, until, memberId);
        this.logEvent(memberId, until ? 'polls.paused' : 'poll.check_failed', until ? { until } : {});
        return { outcome: until ? ('polls_blocked' as const) : ('failed_check' as const), mb: 0, keptMb: 0 };
      }
      const viewer = this.viewer(member);
      const band = ageBand(viewer.age);
      // Only totals. Nothing here says who answered, when, or how they answered the other questions.
      const add = this.db.prepare(
        `INSERT INTO poll_answers (campaign_id, question, option, age_band, gender, country, count) VALUES (?, ?, ?, ?, ?, ?, 1)
         ON CONFLICT (campaign_id, question, option, age_band, gender, country) DO UPDATE SET count = count + 1`,
      );
      // Only the brand's questions. The check question isn't an opinion: it's never counted.
      own.forEach((option, question) => add.run(campaign.id, question, option, band, viewer.gender, viewer.country));

      const eligible = Boolean(member.sim_id) && !this.onPremiumData(member);
      const mb = eligible ? view.reward_mb : 0;
      // The 32 kbit/s reserve is topped up first; the member sees the rest.
      const { added, shownMb, keptMb } = this.settle(memberId, mb);
      this.insertCredit(memberId, `poll:${viewId}`, 'poll', eligible ? 'credited' : 'not_eligible', added, now);
      if (added > 0) this.db.prepare('UPDATE members SET bucket_mb = bucket_mb + ?, bucket_updated_at = ? WHERE id = ?').run(added, now.toISOString(), memberId);
      this.countForSponsor(campaign.id, viewer, { started: 0, finished: 1, mb });
      this.freePlan.pollAnswered(campaign.pollPriceCents ?? 0, mb);
      this.fundLine(memberId, this.freePlan.received('sponsors', (campaign.pollPriceCents ?? 0) * MC_PER_CENT), mb);
      return { outcome: eligible ? ('credited' as const) : ('not_eligible' as const), mb: shownMb, keptMb };
    });
    if (result.mb + result.keptMb > 0) await this.reconcile(memberId);
    const status = this.status(memberId);
    return { ...result, strikesLeft: status.polls.strikesLeft, blockedUntil: status.polls.blockedUntil, status };
  }

  private pollsToday(memberId: string): number {
    return (
      this.db
        .prepare("SELECT COUNT(*) AS n FROM credits WHERE member_id = ? AND local_day = ? AND source = 'poll' AND outcome = 'credited'")
        .get(memberId, this.today()) as { n: number }
    ).n;
  }

  // ------------------------------------------------------ sponsored weeks

  /** Sponsored weeks this member can join now. */
  offers(memberId: string) {
    const m = this.member(memberId);
    if (!m.sim_id || this.onPremiumData(m) || this.activeSponsoredWeek(memberId)) return [];
    const joined = new Set(
      (this.db.prepare('SELECT campaign_id FROM sponsored_weeks WHERE member_id = ?').all(memberId) as { campaign_id: string }[]).map((r) => r.campaign_id),
    );
    return this.runningCampaignsFor(m, 'week')
      .filter((c) => !joined.has(c.id))
      .map((c) => ({ id: c.id, sponsor: c.sponsor, mb: c.weekMb ?? 0, days: SPONSORED_DAYS, durationSec: c.durationSec }));
  }

  /** Join a sponsored week by watching the brand's message once. Completing the view starts the week. */
  claimOffer(memberId: string, campaignId: string) {
    const m = this.member(memberId);
    const offer = this.offers(memberId).find((o) => o.id === campaignId);
    if (!offer) throw new BoltError('offer_unavailable', 409, "This sponsored week isn't available to you right now.");
    const campaign = this.runningCampaignsFor(m, 'week').find((c) => c.id === campaignId);
    if (!campaign) throw new BoltError('offer_unavailable', 409, "This sponsored week isn't available to you right now.");
    return this.beginView(m, campaign, campaign.weekMb ?? 0);
  }

  private async startSponsoredWeek(memberId: string, campaign: Campaign, viewId: string) {
    const now = this.now();
    const result = transaction(this.db, () => {
      // Checked again here: two quick claims must not both win, and premium may have started meanwhile.
      const member = this.member(memberId);
      if (!member.sim_id || this.activeSponsoredWeek(memberId) || this.onPremiumData(member)) {
        this.insertCredit(memberId, `week:${viewId}`, 'sponsor_week', 'not_eligible', 0, now);
        return { outcome: 'not_eligible' as const, mb: 0, keptMb: 0 };
      }
      const mb = campaign.weekMb ?? 0;
      this.db
        .prepare('INSERT INTO sponsored_weeks (id, member_id, campaign_id, starts_at, ends_at) VALUES (?, ?, ?, ?, ?)')
        .run(newId('spw'), memberId, campaign.id, now.toISOString(), new Date(now.getTime() + SPONSORED_DAYS * 86_400_000).toISOString());
      const { added, shownMb, keptMb } = this.settle(memberId, mb);
      this.insertCredit(memberId, `week:${viewId}`, 'sponsor_week', 'credited', added, now);
      this.db.prepare('UPDATE members SET bucket_mb = bucket_mb + ?, bucket_updated_at = ? WHERE id = ?').run(added, now.toISOString(), memberId);
      this.freePlan.weekJoined(campaign.weekPriceCents ?? 0, mb);
      this.fundLine(memberId, this.freePlan.received('sponsors', (campaign.weekPriceCents ?? 0) * MC_PER_CENT), mb);
      this.logEvent(memberId, 'sponsored_week.started', { campaignId: campaign.id });
      return { outcome: 'credited' as const, mb: shownMb, keptMb };
    });
    if (result.mb + result.keptMb > 0) await this.reconcile(memberId);
    return { ...result, status: this.status(memberId) };
  }

  private activeSponsoredWeek(memberId: string): {
    sponsor: string;
    sponsorAccountId: string | null;
    endsAt: string;
    banner: { url: string; width: number; height: number; text: string | null } | null;
  } | null {
    const row = this.db
      .prepare(
        `SELECT c.id, c.sponsor, c.sponsor_account_id, s.ends_at, b.width, b.height, b.hash, b.text
         FROM sponsored_weeks s JOIN campaigns c ON c.id = s.campaign_id LEFT JOIN campaign_banners b ON b.campaign_id = c.id
         WHERE s.member_id = ? AND s.ends_at > ? ORDER BY s.ends_at DESC LIMIT 1`,
      )
      .get(memberId, this.now().toISOString()) as
      | { id: string; sponsor: string; sponsor_account_id: string | null; ends_at: string; width: number | null; height: number | null; hash: string | null; text: string | null }
      | undefined;
    if (!row) return null;
    const banner =
      row.hash && row.width && row.height
        ? { url: `${this.config.publicBaseUrl}/banners/${encodeURIComponent(row.id)}/${row.hash}`, width: row.width, height: row.height, text: row.text }
        : null;
    return { sponsor: row.sponsor, sponsorAccountId: row.sponsor_account_id, endsAt: row.ends_at, banner };
  }

  private videoUrlOf(campaignId: string): string | null {
    const row = this.db.prepare('SELECT hash FROM campaign_videos WHERE campaign_id = ?').get(campaignId) as { hash: string } | undefined;
    return row ? `${this.config.publicBaseUrl}/videos/${encodeURIComponent(campaignId)}/${row.hash}` : null;
  }

  /** Campaigns of a kind that may be shown to this member now. */
  private runningCampaignsFor(m: MemberRow, kind: CampaignKind): Campaign[] {
    const viewer = this.viewer(m);
    const finished = this.finishedViewsByCampaign();
    const paid = this.campaignPaidCents();
    const now = this.now();
    // Messages and sponsored weeks only once BOLT holds their video: phones never fetch one from a sponsor's server.
    const sql =
      kind === 'poll'
        ? 'SELECT * FROM campaigns WHERE active = 1 AND kind = ? ORDER BY id'
        : 'SELECT * FROM campaigns c WHERE active = 1 AND kind = ? AND EXISTS (SELECT 1 FROM campaign_videos v WHERE v.campaign_id = c.id) ORDER BY id';
    return (this.db.prepare(sql).all(kind) as unknown as CampaignRow[])
      .map(toCampaign)
      .filter((c) => {
        const done = finished.get(c.id) ?? 0;
        return eligibleFor(c, viewer) && campaignState(c, done, now, this.campaignUnpaid(c, done, paid)) === 'running';
      });
  }

  // ------------------------------------------------- money sponsors owe

  /** What each campaign's sponsor has paid BOLT so far, in cents. */
  campaignPaidCents(): Map<string, number> {
    const rows = this.db.prepare('SELECT campaign_id, SUM(amount_cents) AS cents FROM campaign_payments GROUP BY campaign_id').all() as {
      campaign_id: string;
      cents: number;
    }[];
    return new Map(rows.map((r) => [r.campaign_id, r.cents]));
  }

  /** What a campaign's sponsor still owes (never below 0), and the most BOLT lets it owe. */
  campaignUnpaid(c: Campaign, finished: number, paid: Map<string, number>) {
    const paidCents = paid.get(c.id) ?? 0;
    return { paidCents, owedCents: Math.max(0, campaignRevenueCents(c, finished) - paidCents), limitCents: this.config.unpaidCampaignLimitCents };
  }

  /** Staff record a sponsor's payment for a campaign. A campaign waiting for payment runs again once it owes less than the limit. */
  recordCampaignPayment(campaignId: string, input: { amountCents: number; receivedOn: string }) {
    if (!this.db.prepare('SELECT 1 FROM campaigns WHERE id = ?').get(campaignId)) throw new BoltError('unknown_campaign', 404, 'No such campaign.');
    if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) throw new BoltError('invalid_amount', 400, 'amountCents must be a positive whole number.');
    if (!isValidDate(input.receivedOn) || input.receivedOn > this.today()) throw new BoltError('invalid_date', 400, 'receivedOn must be a date (YYYY-MM-DD), not in the future.');
    this.db
      .prepare('INSERT INTO campaign_payments (id, campaign_id, amount_cents, received_on, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(newId('cpay'), campaignId, input.amountCents, input.receivedOn, this.now().toISOString());
  }

  /**
   * Only the view a member started last can be finished: starting something new drops what was open before. So
   * videos and polls can't run side by side, and several of them take several times as long, as they would for
   * someone really watching and reading.
   */
  private assertLatestView(memberId: string, viewId: string) {
    const latest = this.db.prepare('SELECT id FROM views WHERE member_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1').get(memberId) as
      | { id: string }
      | undefined;
    if (latest?.id !== viewId) throw new BoltError('view_superseded', 409, 'You started something else after this one. Start it again.');
  }

  /** Start a server-issued view of a campaign's message. */
  private beginView(
    m: MemberRow,
    campaign: Campaign,
    rewardMb: number,
    poll?: { durationSec: number; check: { pos: number; answer: number; choices: number } },
  ) {
    const viewer = this.viewer(m);
    const now = this.now();
    const viewId = newId('view');
    const viewToken = newToken();
    transaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO views (id, member_id, campaign_id, token_hash, started_at, duration_sec, reward_mb, check_pos, check_answer, check_choices)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          viewId,
          m.id,
          campaign.id,
          hashToken(viewToken),
          now.toISOString(),
          poll?.durationSec ?? campaign.durationSec,
          rewardMb,
          poll?.check.pos ?? null,
          poll?.check.answer ?? null,
          poll?.check.choices ?? null,
        );
      this.countForSponsor(campaign.id, viewer, { started: 1, finished: 0, mb: 0 });
    });
    return {
      viewId,
      viewToken,
      // BOLT's own copy of the video (null for a poll). Never the sponsor's link: the phone would contact their server.
      campaign: { id: campaign.id, sponsor: campaign.sponsor, videoUrl: this.videoUrlOf(campaign.id), durationSec: campaign.durationSec },
      rewardMb,
      expiresAt: new Date(now.getTime() + this.config.viewTokenTtlSec * 1000).toISOString(),
    };
  }

  /**
   * Credit data for a direct-sold message, but only if this server issued the
   * view, the token matches, it is used once, and the full duration has passed.
   */
  async completeView(memberId: string, viewId: string, viewToken: string) {
    const view = this.db.prepare('SELECT * FROM views WHERE id = ? AND member_id = ?').get(viewId, memberId) as ViewRow | undefined;
    if (!view) throw new BoltError('unknown_view', 404, 'That sponsored message was not found.');
    if (!safeEqual(view.token_hash, hashToken(viewToken))) throw new BoltError('bad_view_token', 403, 'The view token does not match.');
    if (view.completed_at) throw new BoltError('already_completed', 409, 'This message has already been rewarded.');
    this.assertLatestView(memberId, viewId);

    const elapsedMs = this.now().getTime() - Date.parse(view.started_at);
    if (elapsedMs < view.duration_sec * 1000) throw new BoltError('too_early', 409, "The message hasn't finished yet.");
    if (elapsedMs > this.config.viewTokenTtlSec * 1000) throw new BoltError('view_expired', 410, 'This message expired. Start a new one.');

    const campaign = toCampaign(this.db.prepare('SELECT * FROM campaigns WHERE id = ?').get(view.campaign_id) as unknown as CampaignRow);
    if (campaign.kind === 'poll') throw new BoltError('answers_required', 400, 'Answer the poll to finish it.');

    const marked = this.db.prepare('UPDATE views SET completed_at = ? WHERE id = ? AND completed_at IS NULL').run(this.now().toISOString(), viewId);
    if (Number(marked.changes) !== 1) throw new BoltError('already_completed', 409, 'This message has already been rewarded.');
    const result =
      campaign.kind === 'week'
        ? await this.startSponsoredWeek(memberId, campaign, viewId)
        : await this.creditAd(memberId, 'direct', `view:${viewId}`, view.reward_mb, this.freePlan.received('sponsors', campaign.cpmCents));
    // A sponsored week counts as finished (and billed) only when the week actually started.
    if (result.outcome === 'credited' || campaign.kind === 'views') {
      // The sponsor paid for all of it: what the member sees plus what topped up their reserve.
      this.countForSponsor(view.campaign_id, this.viewer(this.member(memberId)), { started: 0, finished: 1, mb: result.mb + result.keptMb });
    }
    // The sponsor pays for every finished message, whether or not it added data.
    if (campaign.kind === 'views') this.freePlan.messageEarned(campaign.cpmCents);
    return result;
  }

  // ------------------------------------------------- sponsored messages: AdMob

  /**
   * A one-time ticket for one rewarded ad. The app gives it to AdMob as the "user id" Google sends back
   * in its callback, so Google only ever sees a random value that changes with every ad, never the member id.
   */
  newAdTicket(memberId: string): { ticket: string; expiresAt: string } {
    // No ads before the eSIM: there's no line to put data on, and under 16 it means a parent hasn't agreed yet.
    const m = this.member(memberId);
    if (!m.sim_id) throw new BoltError('no_esim', 409, 'Your eSIM is not ready yet.');
    // Google sees the phone (its internet address and model) when it shows an ad: only for members who opted in.
    if (!this.googleAdsOn(m)) throw new BoltError('google_ads_off', 409, 'Ads from Google are off. You can turn them on in Account.');
    const now = this.now();
    const recent = (
      this.db.prepare('SELECT COUNT(*) AS n FROM ad_tickets WHERE member_id = ? AND created_at > ?').get(memberId, new Date(now.getTime() - AD_TICKET_TTL_MS).toISOString()) as {
        n: number;
      }
    ).n;
    if (recent >= MAX_AD_TICKETS_PER_HOUR) throw new BoltError('too_many_ads', 429, 'That was a lot of ads. Try again in a while.');
    const ticket = `adt_${newToken()}`;
    this.db.prepare('INSERT INTO ad_tickets (ticket_hash, member_id, created_at) VALUES (?, ?, ?)').run(hashToken(ticket), memberId, now.toISOString());
    return { ticket, expiresAt: new Date(now.getTime() + AD_TICKET_TTL_MS).toISOString() };
  }

  /** Under 16 a parent decides whether ads from Google are allowed; from 16 the member does. */
  private googleAdsAllowed(m: MemberRow): boolean {
    return !this.needsParent(m) || m.parent_google_ads === 1;
  }

  private googleAdsOn(m: MemberRow): boolean {
    return m.google_ads_at !== null && this.googleAdsAllowed(m);
  }

  /** The member turns ads from Google on or off. On needs a parent's permission under 16. */
  setGoogleAds(memberId: string, on: boolean): MemberStatus {
    const m = this.member(memberId);
    if (on && !this.googleAdsAllowed(m)) {
      throw new BoltError('parent_not_allowed', 403, "Your parent hasn't allowed ads from Google. They can change that on the parent page.");
    }
    this.db.prepare('UPDATE members SET google_ads_at = ? WHERE id = ?').run(on ? (m.google_ads_at ?? this.now().toISOString()) : null, memberId);
    this.logEvent(memberId, on ? 'google_ads.on' : 'google_ads.off', {});
    return this.status(memberId);
  }

  /** The member an AdMob callback is for. A ticket counts for one ad: Google's retries of that same ad are let through as duplicates. */
  private memberForAdTicket(ticket: string, transactionId: string): string {
    const row = this.db.prepare('SELECT member_id, created_at, transaction_id FROM ad_tickets WHERE ticket_hash = ?').get(hashToken(ticket)) as
      | { member_id: string; created_at: string; transaction_id: string | null }
      | undefined;
    if (!row) throw new BoltError('unknown_ticket', 403, 'Unknown ad ticket.');
    if (row.transaction_id !== null) {
      if (row.transaction_id !== transactionId) throw new BoltError('ticket_used', 409, 'This ad ticket was already used.');
      return row.member_id;
    }
    if (Date.parse(row.created_at) + AD_TICKET_TTL_MS < this.now().getTime()) throw new BoltError('ticket_expired', 410, 'This ad ticket expired.');
    const used = this.db.prepare('UPDATE ad_tickets SET transaction_id = ? WHERE ticket_hash = ? AND transaction_id IS NULL').run(transactionId, hashToken(ticket));
    if (Number(used.changes) !== 1) throw new BoltError('ticket_used', 409, 'This ad ticket was already used.');
    return row.member_id;
  }

  /** Handle an AdMob server-side verification callback. rawQuery is the query string exactly as received. */
  async handleAdmobCallback(rawQuery: string) {
    let reward;
    try {
      reward = await verifyAdmobCallback(rawQuery, this.deps.admobKeys);
    } catch (err) {
      if (err instanceof AdmobVerificationError) throw new BoltError('invalid_signature', 403, err.message);
      throw err;
    }
    // Google signs callbacks for every publisher with the same keys. Only BOLT's own ad units count.
    if (!this.config.admobAdUnits.includes(reward.adUnit)) {
      throw new BoltError('unknown_ad_unit', 403, 'This ad unit does not belong to BOLT.');
    }
    // Sized from the floor BOLT sets in AdMob, so what AdMob pays always covers the data.
    const memberId = this.memberForAdTicket(reward.userId, reward.transactionId);
    // What AdMob pays per view at the floor set on BOLT's ad units: cents per 1,000 views = millicents per view.
    const result = await this.creditAd(
      memberId,
      'admob',
      `admob:${reward.transactionId}`,
      this.freePlan.admobReward(),
      this.freePlan.received('admob', this.config.admobFloorEcpmCents),
    );
    if (result.outcome !== 'duplicate') this.freePlan.messageEarned(this.config.admobFloorEcpmCents, 'admob');
    return { outcome: result.outcome, mb: result.mb };
  }

  // ---------------------------------------------------------------- surveys

  /** The survey companies BOLT has keys for. */
  private surveyCompaniesOn(): SurveyProvider[] {
    return SURVEY_PROVIDERS.filter((p) => this.config[p] !== null);
  }

  /** The survey companies this member may use: set up, and the member is old enough for that company's own rule. */
  private surveyCompaniesFor(m: MemberRow): SurveyProvider[] {
    const age = ageOn(m.birth_date, this.today());
    return this.surveyCompaniesOn().filter((p) => age >= this.config.surveyCompanyMinAge[p]);
  }

  /** The link to a company's survey wall for one of BOLT's random ids. Nothing else about the member goes in it. */
  private surveyWallUrl(provider: SurveyProvider, uid: string): string {
    const c = this.config;
    if (provider === 'bitlabs' && c.bitlabs) {
      return `https://web.bitlabs.ai/?${new URLSearchParams({ uid, token: c.bitlabs.appToken, display_mode: 'surveys', in_app: 'true' })}`;
    }
    if (provider === 'tapresearch' && c.tapresearch) return `${c.tapresearch.entryUrl}?${new URLSearchParams({ uid })}`;
    if (provider === 'theoremreach' && c.theoremreach) {
      // TheoremReach wants an id per visit too; it comes back in callbacks as external_transaction_id, unused by BOLT.
      const q = new URLSearchParams({ api_key: c.theoremreach.apiKey, user_id: uid, transaction_id: randomUUID() });
      return `https://theoremreach.com/respondent_entry/direct?${q}`;
    }
    if (provider === 'inbrain' && c.inbrain) {
      const sig = c.inbrain.panelistSecret ? `&sig=${inBrainPanelistSig(uid, c.inbrain.panelistSecret)}` : '';
      return `${c.inbrain.wallUrl}${c.inbrain.wallUrl.includes('?') ? '&' : '?'}app_uid=${encodeURIComponent(uid)}${sig}`;
    }
    if (provider === 'ayet' && c.ayet) {
      return `https://surveys.ayet.io/surveys?${new URLSearchParams({ adSlot: c.ayet.adSlotId, external_identifier: uid })}`;
    }
    // Prime Earn asks for the phone's advertising id "when available": BOLT never reads it, so it never has it.
    if (provider === 'primeearn' && c.primeearn) return `https://monetize.primeearn.com/?${new URLSearchParams({ app: c.primeearn.appId, uuid: uid })}`;
    throw new BoltError('surveys_unavailable', 403, 'These surveys are not available.');
  }

  private surveyOptIns(memberId: string): Set<string> {
    return new Set((this.db.prepare('SELECT provider FROM survey_optins WHERE member_id = ?').all(memberId) as { provider: string }[]).map((r) => r.provider));
  }

  /**
   * The member opts in to one survey company, after the app showed who it is, where it's based and what it sees.
   * Each company separately: only those the member said yes to can be opened.
   */
  optInSurveys(memberId: string, provider: SurveyProvider): MemberStatus {
    const m = this.member(memberId);
    this.checkSurveysOpen(m, provider);
    const now = this.now().toISOString();
    transaction(this.db, () => {
      const added = this.db.prepare('INSERT OR IGNORE INTO survey_optins (member_id, provider, opted_in_at) VALUES (?, ?, ?)').run(memberId, provider, now).changes;
      if (Number(added) === 1) this.logEvent(memberId, 'surveys.opt_in', { company: provider });
      if (m.surveys_on_at === null) this.db.prepare('UPDATE members SET surveys_on_at = ? WHERE id = ?').run(now, memberId);
    });
    return this.status(memberId);
  }

  /** The member opts out of one survey company: it's asked to delete what it holds, and can't be opened again until they opt in. */
  async optOutSurveys(memberId: string, provider: SurveyProvider): Promise<MemberStatus> {
    const now = this.now().toISOString();
    transaction(this.db, () => {
      this.db.prepare('DELETE FROM survey_optins WHERE member_id = ? AND provider = ?').run(memberId, provider);
      this.db.prepare('UPDATE survey_ids SET forget_at = ? WHERE member_id = ? AND provider = ? AND forget_at IS NULL').run(now, memberId, provider);
      if (this.surveyOptIns(memberId).size === 0) this.db.prepare('UPDATE members SET surveys_on_at = NULL WHERE id = ?').run(memberId);
      this.logEvent(memberId, 'surveys.opt_out', { company: provider });
    });
    await this.forgetSurveyIds();
    return this.status(memberId);
  }

  private checkSurveysOpen(m: MemberRow, provider: SurveyProvider) {
    if (!this.surveyCompaniesFor(m).includes(provider)) {
      const minAge = this.config.surveyCompanyMinAge[provider];
      throw new BoltError('surveys_unavailable', 403, `${SURVEY_COMPANIES[provider].name} surveys are for members aged ${minAge} and over.`);
    }
    if (!m.sim_id) throw new BoltError('no_esim', 409, 'Get your eSIM first: surveys pay in data.');
    if (m.surveys_off === 'reversals') throw new BoltError('surveys_off', 403, 'Surveys are off for you: too many of your answers were rejected.');
    if (m.surveys_off === 'network') throw new BoltError('surveys_off', 403, "The survey company has paused surveys for you. Ask BOLT's support if you think that's wrong.");
  }

  /**
   * Open one company's surveys (the app showed who runs them first): turns surveys on and returns the link to
   * that company's survey wall. Safe to repeat: the member keeps the same random id for a company until they
   * turn surveys off. Each company gets a different id, so they can't link the member between them.
   */
  openSurveys(memberId: string, provider: SurveyProvider): { url: string } {
    const m = this.member(memberId);
    this.checkSurveysOpen(m, provider);
    if (!this.surveyOptIns(memberId).has(provider)) {
      throw new BoltError('survey_opt_in_required', 409, `Say yes to ${SURVEY_COMPANIES[provider].name} first: the app shows who it is and what it sees.`);
    }
    const now = this.now().toISOString();
    const uid = transaction(this.db, () => {
      const current = this.db
        .prepare('SELECT uid FROM survey_ids WHERE member_id = ? AND provider = ? AND forget_at IS NULL')
        .get(memberId, provider) as { uid: string } | undefined;
      if (m.surveys_on_at === null) {
        this.db.prepare('UPDATE members SET surveys_on_at = ? WHERE id = ?').run(now, memberId);
        this.logEvent(memberId, 'surveys.on', {});
      }
      if (current) return current.uid;
      // Random, so it can't be linked to the member id, to an earlier id of theirs, or to their id at another company.
      const fresh = randomUUID();
      this.db.prepare('INSERT INTO survey_ids (uid, member_id, provider, created_at) VALUES (?, ?, ?, ?)').run(fresh, memberId, provider, now);
      this.logEvent(memberId, 'surveys.company_opened', { company: provider });
      return fresh;
    });
    return { url: this.surveyWallUrl(provider, uid) };
  }

  /** Turn surveys off. Every survey company the member used is asked to delete what it holds about them. */
  async closeSurveys(memberId: string) {
    const m = this.member(memberId);
    const now = this.now().toISOString();
    transaction(this.db, () => {
      this.db.prepare('UPDATE members SET surveys_on_at = NULL WHERE id = ?').run(memberId);
      this.db.prepare('DELETE FROM survey_optins WHERE member_id = ?').run(memberId);
      this.db.prepare('UPDATE survey_ids SET forget_at = ? WHERE member_id = ? AND forget_at IS NULL').run(now, memberId);
      if (m.surveys_on_at) this.logEvent(memberId, 'surveys.off', {});
    });
    await this.forgetSurveyIds();
    return this.status(memberId);
  }

  /** A deleted account has nothing left to pay back, so its id goes; otherwise it stays a while for late take-backs. */
  private surveyIdForgotten(uid: string, accountDeleted: boolean) {
    if (accountDeleted) this.db.prepare('DELETE FROM survey_ids WHERE uid = ?').run(uid);
    else this.db.prepare('UPDATE survey_ids SET forgotten_at = ? WHERE uid = ?').run(this.now().toISOString(), uid);
  }

  /**
   * Ask the survey companies that delete through an API (BitLabs) to delete the profiles of ids that were turned
   * off or whose account was deleted. The other companies delete on request: see surveyDeletionRequests.
   */
  async forgetSurveyIds(): Promise<number> {
    if (!this.config.bitlabs) return 0;
    const due = this.db
      .prepare(
        `SELECT s.uid, m.deleted_at FROM survey_ids s JOIN members m ON m.id = s.member_id
         WHERE s.provider = 'bitlabs' AND s.forget_at IS NOT NULL AND s.forgotten_at IS NULL`,
      )
      .all() as { uid: string; deleted_at: string | null }[];
    let done = 0;
    for (const row of due) {
      try {
        await this.deps.surveys.deleteUser(row.uid);
      } catch {
        continue; // Next tick.
      }
      this.surveyIdForgotten(row.uid, row.deleted_at !== null);
      done++;
    }
    return done;
  }

  /**
   * Deletion requests staff still have to send: ids at survey companies that have no API for it. Staff ask the
   * company to delete everything under the id, then mark it sent.
   */
  surveyDeletionRequests(): { uid: string; provider: SurveyProvider; company: string; contact: string | null; since: string }[] {
    const rows = this.db
      .prepare("SELECT uid, provider, forget_at FROM survey_ids WHERE provider != 'bitlabs' AND forget_at IS NOT NULL AND forgotten_at IS NULL ORDER BY forget_at")
      .all() as { uid: string; provider: SurveyProvider; forget_at: string }[];
    return rows.map((r) => ({
      uid: r.uid,
      provider: r.provider,
      company: SURVEY_COMPANIES[r.provider].name,
      contact: SURVEY_COMPANIES[r.provider].deletionContact,
      since: r.forget_at,
    }));
  }

  /** Staff sent a survey company the request to delete an id. */
  markSurveyDeletionSent(uid: string) {
    const row = this.db
      .prepare(
        `SELECT s.provider, m.deleted_at FROM survey_ids s JOIN members m ON m.id = s.member_id
         WHERE s.uid = ? AND s.forget_at IS NOT NULL AND s.forgotten_at IS NULL`,
      )
      .get(uid) as { provider: SurveyProvider; deleted_at: string | null } | undefined;
    if (!row || SURVEY_COMPANIES[row.provider].deletion !== 'request') throw new BoltError('unknown_request', 404, 'No such deletion request.');
    this.surveyIdForgotten(uid, row.deleted_at !== null);
    return { provider: row.provider };
  }

  /**
   * What a callback's dollar amount is worth to BOLT, in millicents. Dollars are counted in euros at a rate
   * deliberately below the real one. No survey pays more than MAX_SURVEY_USD: an amount above it is more likely
   * app currency sent instead of dollars, and is refused rather than turned into hundreds of GB.
   */
  private surveyRevenueMc(usd: number): number {
    if (!Number.isFinite(usd)) throw new BoltError('invalid_callback', 400, 'The amount is missing.');
    if (Math.abs(usd) > MAX_SURVEY_USD) {
      throw new BoltError('implausible_amount', 422, `More than ${MAX_SURVEY_USD} dollars for one survey: check the callback sends the amount in US dollars.`);
    }
    return Math.floor(Math.abs(usd) * this.config.surveyEurCentsPerUsd * MC_PER_CENT);
  }

  /**
   * A survey callback from BitLabs: a finished survey it pays for (usd > 0), or one it takes back (usd < 0).
   * `url` is the whole URL BitLabs called, which its signature covers. Data is sized from what BitLabs pays,
   * after the margin; a taken-back survey's data is owed, and paid back from what the member earns next.
   */
  async handleBitlabsCallback(url: string) {
    const q = this.verifiedBitlabs(url);
    const uid = q.get('uid') ?? '';
    const tx = q.get('tx') ?? '';
    const usd = Number(q.get('usd'));
    if (!uid || !tx || !Number.isFinite(usd)) throw new BoltError('invalid_callback', 400, 'uid, tx and usd are required.');
    const revenueMc = this.surveyRevenueMc(usd);
    const memberId = this.memberForSurveyId(uid, 'bitlabs');
    // Not BOLT's (any more): the account was deleted. Answered with 200 so BitLabs doesn't keep retrying.
    if (!memberId) return { outcome: 'unknown_user' as const, mb: 0 };
    if (revenueMc === 0) return { outcome: 'nothing_paid' as const, mb: 0 };
    if (usd > 0) return this.creditSurvey(memberId, `bitlabs:${tx}`, revenueMc);
    const ref = q.get('ref');
    return this.reverseSurvey(memberId, `bitlabs:${tx}`, ref ? `bitlabs:${ref}` : null);
  }

  /** A ban callback from BitLabs: the member's standing for surveys changed. */
  handleBitlabsBan(url: string) {
    const q = this.verifiedBitlabs(url);
    const memberId = this.memberForSurveyId(q.get('uid') ?? '', 'bitlabs');
    if (!memberId || q.get('type') !== 'surveys') return { outcome: 'ignored' as const };
    const status = q.get('status');
    const m = this.member(memberId);
    if (status === 'active') {
      if (m.surveys_off === 'network') this.db.prepare('UPDATE members SET surveys_off = NULL WHERE id = ?').run(memberId);
    } else if (status === 'banned' || status === 'shadow_ban' || status === 'review' || status === 'on_hold') {
      // Under review or on hold too: no new surveys until BitLabs clears the member. A stop for reversals stays.
      if (m.surveys_off === null) this.db.prepare("UPDATE members SET surveys_off = 'network' WHERE id = ?").run(memberId);
    } else {
      throw new BoltError('invalid_callback', 400, 'Unknown ban status.');
    }
    this.logEvent(memberId, 'surveys.network_status', { status });
    return { outcome: 'updated' as const };
  }

  /**
   * A reward postback from TapResearch. `rawQuery` is the query string exactly as received, which its signature
   * covers. `revenue` is what TapResearch pays BOLT in dollars; a later postback with the same `cpid` and status
   * Rejected takes that reward back.
   */
  async handleTapResearchPostback(rawQuery: string) {
    const tap = this.config.tapresearch;
    if (!tap) throw new BoltError('not_found', 404, 'Not found.');
    const q = verifyTapResearchQuery(rawQuery, tap.apiSecret);
    if (!q) throw new BoltError('invalid_signature', 403, 'The callback signature is missing or wrong.');
    const uid = q.get('uid') ?? '';
    const cpid = q.get('cpid') ?? '';
    if (!uid || !cpid) throw new BoltError('invalid_callback', 400, 'uid and cpid are required.');
    const usd = Number(q.get('revenue') ?? '0');
    const revenueMc = this.surveyRevenueMc(usd);
    const memberId = this.memberForSurveyId(uid, 'tapresearch');
    // Not BOLT's (any more), or TapResearch's dashboard test: answered with 200 so it doesn't keep retrying.
    if (!memberId) return { outcome: 'unknown_user' as const, mb: 0 };
    if (q.get('status') === 'Rejected') return this.reverseSurvey(memberId, `tapresearch:${cpid}:rejected`, `tapresearch:${cpid}`);
    // A negative amount is never a payment.
    if (revenueMc === 0 || usd < 0) return { outcome: 'nothing_paid' as const, mb: 0 };
    return this.creditSurvey(memberId, `tapresearch:${cpid}`, revenueMc);
  }

  /**
   * A reward callback from TheoremReach. `url` is the whole URL it called, which its signature covers. Set the
   * callback up as …/v1/rewards/theoremreach?uid={user_id}&tx={tx_id}&usd={reward_amount_in_dollars}. With
   * "Include Reversals In Reward Callback" on, a reversal comes as the same call with reversal=true, negative
   * amounts and the original tx.
   */
  async handleTheoremReachCallback(url: string) {
    const tr = this.config.theoremreach;
    if (!tr) throw new BoltError('not_found', 404, 'Not found.');
    const q = verifyTheoremReachUrl(url, tr.secretKey);
    if (!q) throw new BoltError('invalid_signature', 403, 'The callback signature is missing or wrong.');
    // A test from TheoremReach's dashboard: never credited.
    if (q.get('debug') === 'true') return { outcome: 'test' as const, mb: 0 };
    const uid = q.get('uid') ?? '';
    const tx = q.get('tx') ?? '';
    if (!uid || !tx) throw new BoltError('invalid_callback', 400, 'uid and tx are required.');
    const usd = Number(q.get('usd'));
    const revenueMc = this.surveyRevenueMc(usd);
    const memberId = this.memberForSurveyId(uid, 'theoremreach');
    if (!memberId) return { outcome: 'unknown_user' as const, mb: 0 };
    if (q.get('reversal') === 'true') return this.reverseSurvey(memberId, `theoremreach:${tx}:reversal`, `theoremreach:${tx}`);
    // A negative amount is never a payment.
    if (revenueMc === 0 || usd < 0) return { outcome: 'nothing_paid' as const, mb: 0 };
    return this.creditSurvey(memberId, `theoremreach:${tx}`, revenueMc);
  }

  /**
   * A callback from inBrain (a JSON POST, for completed and for disqualified surveys alike). RevenueAmount is
   * what inBrain pays BOLT in dollars. inBrain's signature covers the member's id and the reward id, not the
   * amount, so the cap on one survey's payout matters most here.
   */
  async handleInBrainCallback(body: Record<string, unknown>) {
    const inbrain = this.config.inbrain;
    if (!inbrain) throw new BoltError('not_found', 404, 'Not found.');
    if (!verifyInBrainCallback(body, inbrain.callbackSecret)) throw new BoltError('invalid_signature', 403, 'The callback signature is missing or wrong.');
    // A test survey from inBrain's dashboard: never credited.
    if (body.IsTest === true) return { outcome: 'test' as const, mb: 0 };
    const usd = Number(body.RevenueAmount ?? 0);
    const revenueMc = this.surveyRevenueMc(usd);
    const memberId = this.memberForSurveyId(body.PanelistId as string, 'inbrain');
    if (!memberId) return { outcome: 'unknown_user' as const, mb: 0 };
    // A negative amount is never a payment.
    if (revenueMc === 0 || usd < 0) return { outcome: 'nothing_paid' as const, mb: 0 };
    return this.creditSurvey(memberId, `inbrain:${body.RewardId as string}`, revenueMc);
  }

  /**
   * A conversion callback from ayeT-Studios' Surveywall. `rawQuery` is the query string as received and `hash`
   * the X-Ayetstudios-Security-Hash header, which signs every parameter. Set the callback up as
   * …/v1/rewards/ayet?uid={external_identifier}&tx={transaction_id}&usd={payout_usd}&chargeback={is_chargeback}&survey={is_survey}
   * and enable reversal callbacks: a reversal comes with chargeback=1, a negative amount and the original
   * transaction id with "r-" in front.
   */
  async handleAyetCallback(rawQuery: string, hash: unknown) {
    const ayet = this.config.ayet;
    if (!ayet) throw new BoltError('not_found', 404, 'Not found.');
    const q = verifyAyetCallback(rawQuery, hash, ayet.apiKey);
    if (!q) throw new BoltError('invalid_signature', 403, 'The callback signature is missing or wrong.');
    const uid = q.get('uid') ?? '';
    const tx = q.get('tx') ?? '';
    if (!uid || !tx) throw new BoltError('invalid_callback', 400, 'uid and tx are required.');
    const usd = Number(q.get('usd'));
    const revenueMc = this.surveyRevenueMc(usd);
    const memberId = this.memberForSurveyId(uid, 'ayet');
    if (!memberId) return { outcome: 'unknown_user' as const, mb: 0 };
    if (q.get('chargeback') === '1') {
      const original = tx.startsWith('r-') ? tx.slice(2) : tx;
      return this.reverseSurvey(memberId, `ayet:r-${original}`, `ayet:${original}`);
    }
    // BOLT only shows ayeT's surveys, never its offers (games, app installs).
    if (q.get('survey') !== '1') return { outcome: 'ignored' as const, mb: 0 };
    if (revenueMc === 0 || usd < 0) return { outcome: 'nothing_paid' as const, mb: 0 };
    return this.creditSurvey(memberId, `ayet:${tx}`, revenueMc);
  }

  /**
   * A postback from Prime Surveys (Prime Earn). `url` is the whole URL it called, which its hash covers. Set it up
   * as …/v1/rewards/primeearn?user={user}&tx={tx_id}&usd={payout}&type={type}. Types: 1 a finished survey, 2 a
   * screen-out Prime pays a little for, 3 a bonus, 4 a take-back (negative amounts, with the original transaction
   * as reconciled_tx_id).
   */
  async handlePrimeEarnPostback(url: string) {
    const prime = this.config.primeearn;
    if (!prime) throw new BoltError('not_found', 404, 'Not found.');
    const q = verifyPrimeEarnUrl(url, prime.salt);
    if (!q) throw new BoltError('invalid_signature', 403, 'The callback signature is missing or wrong.');
    const uid = q.get('user') ?? '';
    const tx = q.get('tx') ?? '';
    const type = q.get('type') ?? '';
    if (!uid || !tx) throw new BoltError('invalid_callback', 400, 'user and tx are required.');
    const usd = Number(q.get('usd'));
    const revenueMc = this.surveyRevenueMc(usd);
    const memberId = this.memberForSurveyId(uid, 'primeearn');
    if (!memberId) return { outcome: 'unknown_user' as const, mb: 0 };
    if (type === '4') {
      const ref = q.get('reconciled_tx_id');
      return this.reverseSurvey(memberId, `primeearn:${tx}`, ref ? `primeearn:${ref}` : null);
    }
    if (!['1', '2', '3'].includes(type)) return { outcome: 'ignored' as const, mb: 0 };
    if (revenueMc === 0 || usd < 0) return { outcome: 'nothing_paid' as const, mb: 0 };
    return this.creditSurvey(memberId, `primeearn:${tx}`, revenueMc);
  }

  private verifiedBitlabs(url: string): URLSearchParams {
    const bitlabs = this.config.bitlabs;
    if (!bitlabs) throw new BoltError('not_found', 404, 'Not found.');
    const q = verifyBitlabsUrl(url, bitlabs.appSecret);
    if (!q) throw new BoltError('invalid_signature', 403, 'The callback signature is missing or wrong.');
    return q;
  }

  /** The member behind one of BOLT's random ids, for the company it was given to: an id never works at another company. */
  private memberForSurveyId(uid: string, provider: SurveyProvider): string | null {
    const row = this.db
      .prepare('SELECT s.member_id FROM survey_ids s JOIN members m ON m.id = s.member_id WHERE s.uid = ? AND s.provider = ? AND m.deleted_at IS NULL')
      .get(uid, provider) as { member_id: string } | undefined;
    return row?.member_id ?? null;
  }

  private async creditSurvey(memberId: string, transactionId: string, revenueMc: number) {
    const now = this.now();
    const result = transaction(this.db, () => {
      if (this.db.prepare('SELECT 1 FROM survey_payments WHERE transaction_id = ?').get(transactionId)) {
        return { outcome: 'duplicate' as const, mb: 0, keptMb: 0 };
      }
      // Its take-back got here first (callbacks can arrive out of order): the company doesn't pay, so no data.
      if (this.db.prepare('SELECT 1 FROM survey_payments WHERE ref = ? AND revenue_mc = 0 AND mb = 0').get(transactionId)) {
        return { outcome: 'already_reversed' as const, mb: 0, keptMb: 0 };
      }
      // No member earns this much from surveys in a day. It limits what a stolen survey-company key could take:
      // the callback is refused (the company's dashboard shows it, and most retry later) and nothing is recorded.
      const dayAgo = new Date(now.getTime() - 86_400_000).toISOString();
      const earnedMc = (
        this.db.prepare('SELECT COALESCE(SUM(revenue_mc), 0) AS mc FROM survey_payments WHERE member_id = ? AND revenue_mc > 0 AND created_at > ?').get(memberId, dayAgo) as {
          mc: number;
        }
      ).mc;
      if (earnedMc + revenueMc > this.config.surveyDailyCapUsd * this.config.surveyEurCentsPerUsd * MC_PER_CENT) {
        throw new BoltError('daily_cap', 429, `More than ${this.config.surveyDailyCapUsd} dollars of surveys for one member in 24 hours.`);
      }
      const member = this.member(memberId);
      // A closed line has nowhere to put data; the payment still counts for the free plan.
      const mb = member.sim_id ? this.freePlan.rewardForSurvey(revenueMc) : 0;
      const outcome: CreditOutcome = member.sim_id ? 'credited' : 'not_eligible';
      this.db
        .prepare('INSERT INTO survey_payments (transaction_id, member_id, revenue_mc, mb, ref, created_at) VALUES (?, ?, ?, ?, NULL, ?)')
        .run(transactionId, memberId, revenueMc, mb, now.toISOString());
      // The 32 kbit/s reserve and data owed are settled first; the member sees the rest.
      const { added, shownMb, keptMb } = this.settle(memberId, mb);
      this.insertCredit(memberId, transactionId, 'survey', outcome, added, now);
      if (added > 0) {
        this.db.prepare('UPDATE members SET bucket_mb = bucket_mb + ?, bucket_updated_at = ? WHERE id = ?').run(added, now.toISOString(), memberId);
      }
      this.freePlan.surveyEarned(revenueMc, mb);
      this.fundLine(memberId, this.freePlan.received('surveys', revenueMc), mb);
      return { outcome, mb: shownMb, keptMb };
    });
    if (result.mb + result.keptMb > 0) await this.reconcile(memberId);
    return { outcome: result.outcome, mb: result.mb };
  }

  /**
   * The network took a payment back. Data already on the line can't be taken off it, so the member owes it:
   * it's paid back from the next data they earn. After surveyReversalLimit take-backs surveys stop for good.
   */
  private reverseSurvey(memberId: string, transactionId: string, ref: string | null) {
    const now = this.now().toISOString();
    return transaction(this.db, () => {
      if (this.db.prepare('SELECT 1 FROM survey_payments WHERE transaction_id = ?').get(transactionId)) {
        return { outcome: 'duplicate' as const, mb: 0 };
      }
      const record = (revenueMc: number, mb: number) =>
        this.db
          .prepare('INSERT INTO survey_payments (transaction_id, member_id, revenue_mc, mb, ref, created_at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(transactionId, memberId, -revenueMc, -mb, ref, now);
      const original = ref
        ? (this.db.prepare('SELECT revenue_mc, mb FROM survey_payments WHERE transaction_id = ? AND member_id = ? AND revenue_mc > 0').get(ref, memberId) as
            | { revenue_mc: number; mb: number }
            | undefined)
        : undefined;
      if (ref && this.db.prepare('SELECT 1 FROM survey_payments WHERE ref = ? AND revenue_mc <= 0').get(ref)) {
        // That payment was already taken back once (or its take-back was already noted): no second strike.
        record(0, 0);
        return { outcome: 'already_reversed' as const, mb: 0 };
      }
      if (!original) {
        // BOLT never counted that payment or gave data for it (its callback never arrived, or was refused), so
        // there is nothing to take back. Recorded, so the payment isn't credited if it still arrives; and it
        // counts as a rejected answer.
        record(0, 0);
        this.db.prepare('UPDATE members SET survey_reversals = survey_reversals + 1 WHERE id = ?').run(memberId);
        this.surveyRejected(memberId, 0);
        return { outcome: 'nothing_to_take_back' as const, mb: 0 };
      }
      const { revenue_mc: revenueMc, mb } = original;
      record(revenueMc, mb);
      this.freePlan.surveyReversed(revenueMc, mb);
      const kept = Math.max(0, Math.round(this.freePlan.received('surveys', revenueMc) - dataCostMc(mb, this.config.costs)));
      this.db
        .prepare(
          `UPDATE members SET survey_owed_mb = survey_owed_mb + ?, survey_reversals = survey_reversals + 1,
             line_fund_mc = MAX(0, line_fund_mc - ?) WHERE id = ?`,
        )
        .run(mb, kept, memberId);
      this.surveyRejected(memberId, mb);
      return { outcome: 'taken_back' as const, mb };
    });
  }

  /** One more of the member's surveys was rejected: after too many, surveys are switched off for them, at every company. */
  private surveyRejected(memberId: string, mb: number) {
    const m = this.member(memberId);
    if (m.survey_reversals >= this.config.surveyReversalLimit && m.surveys_off !== 'reversals') {
      this.db.prepare("UPDATE members SET surveys_off = 'reversals' WHERE id = ?").run(memberId);
    }
    this.logEvent(memberId, 'surveys.taken_back', { mb, reversals: m.survey_reversals });
  }

  // ---------------------------------------------------------------- network

  /**
   * Apply a balance report from the MVNE. Reports older than BOLT's last change
   * to the bucket are ignored. When the data the member can see runs out they
   * drop to the 32 kbit/s floor, which uses the hidden reserve, and get a
   * notification; they are never disconnected.
   */
  async applyNetworkBalance(input: { simId: string; remainingMb: number; observedAt: string; floorKb?: number }) {
    const stored = this.db.prepare('SELECT * FROM members WHERE sim_id = ? AND deleted_at IS NULL').get(input.simId) as StoredMember | undefined;
    const m = stored ? this.open(stored) : undefined;
    if (!m) throw new BoltError('unknown_sim', 404, 'No member has that SIM.');
    const observed = Date.parse(input.observedAt);
    if (Number.isNaN(observed)) throw new BoltError('invalid_observed_at', 400, 'observedAt must be an ISO timestamp.');
    const now = this.now();
    const line = this.lineState(m);
    const before = decideProfile(line, now);

    // Data used at 32 kbit/s after the whole bucket, reserve included, ran out: the backstop. It's owed,
    // and the next data the member earns pays it back first, so their own ads pay for it.
    if (input.floorKb && input.floorKb > 0) {
      this.db.prepare('UPDATE members SET floor_owed_kb = floor_owed_kb + ? WHERE id = ?').run(input.floorKb, m.id);
      this.freePlan.floorUsed(input.floorKb);
    }
    if (observed < Date.parse(m.bucket_updated_at)) {
      await this.reconcile(m.id);
      return { applied: false, reason: 'stale', status: this.status(m.id) };
    }

    // Credits the network hasn't received yet are not in its balance; keep them.
    const pending = this.unpushedCredits(m.id).reduce((sum, c) => sum + c.mb, 0);
    const bucketMb = input.remainingMb + pending;
    // While premium runs, what was used since the last report comes out of the premium data first.
    const used = Math.max(0, m.bucket_mb - bucketMb);
    const premiumMbLeft = isPremium(line.premiumUntil, now) ? Math.max(0, m.premium_mb_left - used) : m.premium_mb_left;
    this.db
      .prepare('UPDATE members SET bucket_mb = ?, premium_mb_left = ?, bucket_updated_at = ? WHERE id = ?')
      .run(bucketMb, premiumMbLeft, new Date(observed).toISOString(), m.id);
    const after = decideProfile({ ...line, bucketMb, premiumMbLeft }, now);

    await this.reconcile(m.id);
    if (before === 'PREMIUM_MAX' && after !== 'PREMIUM_MAX' && premiumMbLeft === 0) {
      await this.notify(m, { kind: 'premiumDataUsed', gb: String(Math.round(this.config.premiumDataMb / 100) / 10) });
    } else if (after === 'FLOOR_32K' && before !== 'FLOOR_32K') {
      await this.notify(m, { kind: 'bucketEmpty' });
    }
    return { applied: true, status: this.status(m.id) };
  }

  /**
   * Make the network match BOLT's records: push data credits the network
   * hasn't confirmed, then the speed profile. Safe to call any time; failures
   * are logged and retried on the next tick.
   */
  async reconcile(memberId: string): Promise<boolean> {
    const m = this.member(memberId);
    if (!m.sim_id) {
      // Not paid, or the age not checked yet: nothing on the network yet. Ready but not created (the network was
      // down): try now.
      const paid = this.config.esimPriceCents === 0 || this.hasPaidOrder(memberId);
      return paid && this.readyForEsim(m) ? this.provisionEsim(memberId) : true;
    }
    const simId = m.sim_id;
    try {
      for (const credit of this.unpushedCredits(memberId)) {
        await this.deps.network.creditBucket(simId, credit.mb, credit.transaction_id);
        this.db.prepare('UPDATE credits SET pushed_at = ? WHERE transaction_id = ?').run(this.now().toISOString(), credit.transaction_id);
      }
      const current = this.member(memberId);
      const desired = decideProfile(this.lineState(current), this.now());
      if (current.applied_profile !== desired) {
        await this.deps.network.setProfile(simId, desired);
        this.db.prepare('UPDATE members SET applied_profile = ? WHERE id = ?').run(desired, memberId);
        this.logEvent(memberId, 'profile.applied', { from: current.applied_profile, to: desired });
      }
      return true;
    } catch (err) {
      this.logEvent(memberId, 'network.sync_failed', { error: String(err) });
      return false;
    }
  }

  /**
   * Bring the network in line for every member who can need it. Everything that changes a line (data earned or
   * used, a payment) syncs it right then; this catches what only time or a retry can: premium that ran out,
   * data the network hasn't confirmed, an eSIM that couldn't be made yet, and a speed that didn't get through.
   * The database picks those members, so the work doesn't grow with the members who need nothing.
   */
  async reconcileAll(): Promise<{ checked: number; failed: number }> {
    const ids = (
      this.db
        .prepare(
          `SELECT m.id FROM members m WHERE m.deleted_at IS NULL AND (
             EXISTS (SELECT 1 FROM subscriptions s WHERE s.member_id = m.id)
             OR EXISTS (SELECT 1 FROM credits c WHERE c.member_id = m.id AND c.pushed_at IS NULL AND c.mb > 0)
             OR (m.sim_id IS NULL AND (m.age_checked_at IS NOT NULL OR m.parent_consent_at IS NOT NULL) AND EXISTS (
                   SELECT 1 FROM esim_orders o WHERE o.member_id = m.id AND o.kind = 'esim' AND o.status = 'paid'
                     AND (m.line_closed_at IS NULL OR o.paid_at > m.line_closed_at)))
             OR (m.sim_id IS NOT NULL AND (m.applied_profile IS NULL
                   OR m.applied_profile != CASE WHEN m.bucket_mb > ? THEN 'FREE_1M' ELSE 'FLOOR_32K' END))
           )`,
        )
        .all(this.config.floorReserveMb) as { id: string }[]
    ).map((r) => r.id);
    let failed = 0;
    for (const id of ids) if (!(await this.reconcile(id))) failed++;
    return { checked: ids.length, failed };
  }

  // ---------------------------------------------------------------- premium

  async startPremium(memberId: string): Promise<{ checkoutUrl: string; payer: Payer; amountCents: number }> {
    if (!this.member(memberId).sim_id) throw new BoltError('no_esim', 409, 'Get your eSIM first.');
    const st = this.status(memberId);
    if (st.plan === 'premium') throw new BoltError('already_premium', 409, "You're already on BOLT premium.");
    // Under-18s can't take on a monthly contract themselves: a parent pays.
    const payer: Payer = st.isMinor ? 'parent' : 'member';
    const amountCents = this.config.premiumPriceCents;
    const { checkoutUrl } = await this.deps.payments.createFirstPayment({ memberId, amountCents, payer });
    return { checkoutUrl, payer, amountCents };
  }

  /** Member cancels premium. It stays on until the end of the period already paid for, then BOLT free. */
  async cancelPremium(memberId: string) {
    const sub = this.subscription(memberId);
    if (!sub || sub.status === 'cancelled' || sub.status === 'lapsed') {
      throw new BoltError('no_subscription', 409, "You don't have a premium subscription to cancel.");
    }
    try {
      await this.deps.payments.cancelSubscription(memberId);
    } catch {
      throw new BoltError('payments_unavailable', 503, "We couldn't reach the payment provider. Try again in a few minutes.");
    }
    const at = this.now().toISOString();
    await this.applyPaymentEvent({ eventId: `cancel:${memberId}:${at}`, memberId, event: { type: 'subscription.cancelled' } });
    return this.status(memberId);
  }

  /**
   * Apply a payment result. A failed payment never bars the SIM: the member
   * drops to BOLT free (with a small courtesy bucket if theirs is empty), gets
   * a service text, and BOLT retries on the configured schedule without fees.
   */
  async applyPaymentEvent(input: { eventId: string; memberId: string; event: PaymentEvent }) {
    const m = this.member(input.memberId);
    const now = this.now();
    const event: PaymentEvent =
      input.event.type === 'payment.succeeded'
        ? { type: 'payment.succeeded', paidThrough: this.normalizeTimestamp(input.event.paidThrough) }
        : input.event;

    const change = transaction(this.db, () => {
      if (this.db.prepare('SELECT 1 FROM payment_events WHERE event_id = ?').get(input.eventId)) return null;
      this.db
        .prepare('INSERT INTO payment_events (event_id, member_id, type, received_at) VALUES (?, ?, ?, ?)')
        .run(input.eventId, m.id, event.type, now.toISOString());

      const prev = this.subscription(m.id);
      const next = applyPaymentEvent(prev, event, now, this.config.retryDelaysHours);
      if (next) this.saveSubscription(m.id, next, now);

      // Each paid month: a fresh allowance of premium data at full speed. Premium data left from last month
      // stays on the line as ordinary data.
      if (event.type === 'payment.succeeded' && this.config.premiumDataMb > 0) {
        const mb = this.config.premiumDataMb;
        this.insertCredit(m.id, `premium:${input.eventId}`, 'premium', 'credited', mb, now);
        this.db
          .prepare('UPDATE members SET bucket_mb = bucket_mb + ?, premium_mb_left = ?, bucket_updated_at = ? WHERE id = ?')
          .run(mb, mb, now.toISOString(), m.id);
      }

      const droppedToFree = event.type === 'payment.failed' && next?.failedAttempts === 1 && !isPremium(this.premiumEnds(next), now);
      if (droppedToFree && m.bucket_mb <= this.config.floorReserveMb && this.config.courtesyBucketMb > 0) {
        // The courtesy data they can see, plus whatever refills the hidden 32 kbit/s reserve.
        const mb = this.config.courtesyBucketMb + this.config.floorReserveMb - m.bucket_mb;
        this.insertCredit(m.id, `courtesy:${input.eventId}`, 'courtesy', 'credited', mb, now);
        this.db.prepare('UPDATE members SET bucket_mb = bucket_mb + ?, bucket_updated_at = ? WHERE id = ?').run(mb, now.toISOString(), m.id);
      }
      this.logEvent(m.id, event.type, { from: prev?.status ?? null, to: next?.status ?? null });
      return { prev, next, droppedToFree };
    });
    if (!change) return { duplicate: true, status: this.status(m.id) };

    await this.reconcile(m.id);
    if (change.next?.status === 'lapsed' && change.prev?.status !== 'lapsed') {
      // Retries are used up: stop the monthly charge so nobody is billed by surprise later.
      await this.stopProviderSubscription(m.id);
    }
    if (change.droppedToFree && change.prev?.status === 'active') await this.notify(m, { kind: 'paymentFailed' });
    if (event.type === 'payment.succeeded' && (change.prev?.status === 'past_due' || change.prev?.status === 'lapsed')) {
      await this.notify(m, { kind: 'paymentRecovered' });
    }
    return { duplicate: false, status: this.status(m.id) };
  }

  /** Ask the payment provider to retry every past-due subscription whose retry time has come. */
  async runDueRetries(): Promise<number> {
    const now = this.now().toISOString();
    const due = this.db
      .prepare("SELECT * FROM subscriptions WHERE status = 'past_due' AND next_retry_at IS NOT NULL AND next_retry_at <= ?")
      .all(now) as unknown as SubscriptionRow[];
    let started = 0;
    for (const s of due) {
      try {
        await this.deps.payments.chargeRecurring({
          memberId: s.member_id,
          amountCents: this.config.premiumPriceCents,
          idempotencyKey: `retry:${s.member_id}:${s.failed_attempts}`,
        });
        // The result arrives as a payment event, which schedules the next retry if needed.
        this.db.prepare('UPDATE subscriptions SET next_retry_at = NULL, updated_at = ? WHERE member_id = ?').run(now, s.member_id);
        started++;
      } catch (err) {
        this.logEvent(s.member_id, 'payment.retry_not_started', { error: String(err) });
      }
    }
    return started;
  }

  /** Periodic work: payment retries, then bring the network in line (expired premium periods, failed pushes). */
  async tick() {
    const retries = await this.runDueRetries();
    const replacements = await this.processReplacements();
    const sync = await this.reconcileAll();
    this.freePlan.accrueLineFees(this.freeLineCount());
    const linesClosed = await this.chargeLineFunds();
    const surveyIdsForgotten = await this.forgetSurveyIds();
    return {
      retries,
      replacements,
      ...sync,
      ...(linesClosed > 0 ? { linesClosed } : {}),
      ...(surveyIdsForgotten > 0 ? { surveyIdsForgotten } : {}),
    };
  }

  // ------------------------------------------------------------ line fees

  /** Today's share of the monthly line fee, in millicents. 0 when the network charges no fee per line. */
  private dailyLineFeeMc(): number {
    return (this.config.costs.lineCentsPerMonth * MC_PER_CENT) / 30;
  }

  /** How many days a line's fund still pays for, and whether to warn the member. */
  private lineStanding(m: MemberRow): { daysLeft: number; warn: boolean } | null {
    const daily = this.dailyLineFeeMc();
    if (daily <= 0) return null;
    const daysLeft = Math.max(0, Math.floor(m.line_fund_mc / daily));
    return { daysLeft, warn: daysLeft <= this.config.lineWarnDays };
  }

  /**
   * BOLT's share of what this member's own messages, polls and sponsored weeks bring in (what's left after
   * their data) goes to their line's fund. Call inside the crediting transaction.
   */
  private fundLine(memberId: string, revenueMc: number, mb: number) {
    const kept = Math.round(revenueMc - dataCostMc(mb, this.config.costs));
    if (kept <= 0) return;
    this.db.prepare('UPDATE members SET line_fund_mc = line_fund_mc + ? WHERE id = ?').run(kept, memberId);
    // Back above the warning level: a later dip warns again.
    const m = this.member(memberId);
    const standing = this.lineStanding(m);
    if (standing && !standing.warn && m.line_warned_at) this.db.prepare('UPDATE members SET line_warned_at = NULL WHERE id = ?').run(memberId);
  }

  /**
   * Charge every free line its daily share of the line fee, from its own fund. Premium lines aren't charged:
   * their price pays for it (checked at start-up). A line whose fund gets low is warned once; a line whose fund
   * can't pay for the next day is closed at the network, so nobody pays for a line nobody uses. Returns how many
   * lines were closed. Safe to call on every tick.
   */
  async chargeLineFunds(): Promise<number> {
    const daily = this.dailyLineFeeMc();
    if (daily <= 0) return 0;
    const today = this.today();
    const now = this.now();
    let closed = 0;
    // Only lines not charged yet today, and lines whose fund can't pay (closing one is retried until it works).
    const lines = this.db
      .prepare('SELECT id FROM members WHERE sim_id IS NOT NULL AND deleted_at IS NULL AND (line_fund_day IS NULL OR line_fund_day < ? OR line_fund_mc < ?)')
      .all(today, daily) as { id: string }[];
    for (const { id } of lines) {
      if (isPremium(this.premiumEnds(this.subscription(id)), now)) continue;
      // One charge per day per line, however often this runs.
      const charged = this.db
        .prepare('UPDATE members SET line_fund_mc = line_fund_mc - ?, line_fund_day = ? WHERE id = ? AND (line_fund_day IS NULL OR line_fund_day < ?)')
        .run(Math.round(daily), today, id, today);
      const m = this.member(id);
      if (m.line_fund_mc < daily) {
        if (await this.closeLine(m)) closed++;
        continue;
      }
      if (Number(charged.changes) === 1 && m.line_warned_at === null && this.lineStanding(m)?.warn) {
        this.db.prepare('UPDATE members SET line_warned_at = ? WHERE id = ?').run(now.toISOString(), id);
        await this.notify(m, { kind: 'lineFundLow', days: this.lineStanding(m)!.daysLeft });
      }
    }
    return closed;
  }

  /** Close a line that stopped paying for itself. The account stays; a new eSIM order brings the member back. */
  private async closeLine(m: MemberRow): Promise<boolean> {
    if (!m.sim_id) return false;
    try {
      await this.deps.network.terminateLine(m.sim_id);
    } catch (err) {
      this.logEvent(m.id, 'line.close_failed', { error: String(err) });
      return false; // tried again on the next tick
    }
    const now = this.now().toISOString();
    transaction(this.db, () => {
      this.db
        .prepare(
          `UPDATE members SET sim_id = NULL, activation_code_enc = NULL, bucket_mb = 0, premium_mb_left = 0,
             floor_owed_kb = 0, applied_profile = NULL, line_fund_mc = 0, line_warned_at = NULL, line_closed_at = ?, bucket_updated_at = ? WHERE id = ?`,
        )
        .run(now, now, m.id);
      this.db.prepare("UPDATE esim_replacements SET status = 'cancelled' WHERE member_id = ? AND status = 'waiting'").run(m.id);
      this.logEvent(m.id, 'line.closed', { reason: 'line fee not covered' });
    });
    await this.notify(m, { kind: 'lineClosed' });
    return true;
  }

  /** Lines with an eSIM that aren't on premium: the ones the free plan pays the line fee for. */
  private freeLineCount(): number {
    const lines = (this.db.prepare('SELECT COUNT(*) AS n FROM members WHERE sim_id IS NOT NULL AND deleted_at IS NULL').get() as { n: number }).n;
    // Only members who ever paid for premium can be on it: look at those, not at every line.
    const paying = this.db
      .prepare('SELECT s.member_id AS id FROM subscriptions s JOIN members m ON m.id = s.member_id WHERE m.sim_id IS NOT NULL AND m.deleted_at IS NULL')
      .all() as { id: string }[];
    const now = this.now();
    return lines - paying.filter((l) => isPremium(this.premiumEnds(this.subscription(l.id)), now)).length;
  }

  // -------------------------------------------------------------- campaigns

  addCampaign(input: CampaignInput) {
    const id = input.id ?? newId('cmp');
    this.db
      .prepare(
        `INSERT INTO campaigns (id, sponsor, creative_url, duration_sec, category, min_age, cpm_cents, starts_at, ends_at, max_views,
           max_age, target_countries, target_genders, sponsor_account_id, kind, week_mb, week_price_cents, poll_price_cents, poll_questions)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.sponsor,
        input.creativeUrl,
        input.durationSec,
        input.category.toLowerCase(),
        input.minAge ?? 0,
        input.cpmCents ?? 0,
        input.startsAt ?? null,
        input.endsAt ?? null,
        input.maxViews ?? null,
        input.maxAge ?? null,
        input.countries?.length ? JSON.stringify(input.countries.map((c) => c.toUpperCase())) : null,
        input.genders?.length ? JSON.stringify(input.genders) : null,
        input.sponsorAccountId ?? null,
        input.kind ?? 'views',
        input.kind === 'week' ? (input.weekMb ?? null) : null,
        input.kind === 'week' ? (input.weekPriceCents ?? null) : null,
        input.kind === 'poll' ? (input.pollPriceCents ?? null) : null,
        input.kind === 'poll' && input.pollQuestions ? JSON.stringify(input.pollQuestions) : null,
      );
    return { id };
  }

  // ---------------------------------------------------------------- helpers

  private async creditAd(memberId: string, source: 'admob' | 'direct', transactionId: string, rewardMb: number, revenueMc: number) {
    const now = this.now();
    const result = transaction(this.db, () => {
      if (this.db.prepare('SELECT 1 FROM credits WHERE transaction_id = ?').get(transactionId)) {
        return { outcome: 'duplicate' as const, mb: 0, keptMb: 0 };
      }
      const member = this.member(memberId);
      let outcome: CreditOutcome = 'credited';
      let mb = rewardMb;
      if (!member.sim_id) {
        outcome = 'not_eligible';
        mb = 0;
      } else if (this.onPremiumData(member)) {
        outcome = 'not_eligible';
        mb = 0;
      } else if (this.adCreditsToday(memberId) >= this.config.dailyMessageCap) {
        outcome = 'daily_cap';
        mb = 0;
      }
      // The 32 kbit/s reserve is topped up first; the member sees the rest.
      const { added, shownMb, keptMb } = this.settle(memberId, mb);
      this.insertCredit(memberId, transactionId, source, outcome, added, now);
      if (added > 0) {
        this.db
          .prepare('UPDATE members SET bucket_mb = bucket_mb + ?, bucket_updated_at = ? WHERE id = ?')
          .run(added, now.toISOString(), memberId);
      }
      if (mb > 0) this.freePlan.messageData(mb);
      this.fundLine(memberId, revenueMc, mb);
      return { outcome, mb: shownMb, keptMb };
    });
    if (result.mb + result.keptMb > 0) await this.reconcile(memberId);
    return { ...result, status: this.status(memberId) };
  }

  /** Create the member's eSIM and give the welcome data. Safe to repeat. Returns false if the network failed. */
  private async provisionEsim(memberId: string): Promise<boolean> {
    const current = this.member(memberId);
    if (current.sim_id) return true;
    let esim: { simId: string; msisdn: string | null; activationCode: string };
    try {
      // The network makes one line per key, so a retry never creates two. A line closed because it stopped paying
      // for itself is gone for good: the member's next eSIM is a new line, with a new key.
      const lineKey = current.line_closed_at ? `${memberId}:${current.line_closed_at}` : memberId;
      esim = await this.deps.network.provisionEsim(lineKey);
    } catch (err) {
      this.logEvent(memberId, 'esim.provision_failed', { error: String(err) });
      return false;
    }
    const now = this.now();
    transaction(this.db, () => {
      const set = this.db
        .prepare(
          `UPDATE members SET sim_id = ?, activation_code_enc = ?, bucket_mb = bucket_mb + ?, bucket_updated_at = ?
           WHERE id = ? AND sim_id IS NULL`,
        )
        .run(
          esim.simId,
          // Not the phone number, if the network gave the eSIM one: BOLT has no use for it, so it keeps none.
          this.vault.seal('activation_code', esim.activationCode),
          // The welcome data, plus the hidden reserve for 32 kbit/s use: both paid by the eSIM fee.
          this.config.welcomeBucketMb + this.config.floorReserveMb,
          now.toISOString(),
          memberId,
        );
      if (Number(set.changes) !== 1) return;
      const welcomeMb = this.config.welcomeBucketMb + this.config.floorReserveMb;
      if (welcomeMb > 0) this.insertCredit(memberId, `welcome:${esim.simId}`, 'welcome', 'credited', welcomeMb, now);
      this.freePlan.esimCreated(welcomeMb);
      // What the eSIM fee leaves after the eSIM and its data prepays this line's monthly fee, if there is one.
      const leftover =
        netOfVatCents(this.config.esimPriceCents, this.config.costs.vatPercent) * MC_PER_CENT -
        this.config.costs.esimCents * MC_PER_CENT -
        dataCostMc(welcomeMb, this.config.costs) -
        // The bank checks this member (or their parent) started for this line, also paid from its fee.
        this.ageChecksSince(memberId, current.line_closed_at) * this.config.ageCheckCostCents * MC_PER_CENT;
      this.db
        .prepare('UPDATE members SET line_fund_mc = ?, line_fund_day = ?, line_warned_at = NULL, line_closed_at = NULL WHERE id = ?')
        .run(Math.max(0, Math.round(leftover)), this.today(), memberId);
      this.logEvent(memberId, 'esim.provisioned', { simId: esim.simId });
    });
    await this.reconcile(memberId);
    return true;
  }

  /** Whether the member has paid for their first eSIM (replacements don't count). */
  private hasPaidOrder(memberId: string): boolean {
    // A line closed because it stopped paying for itself needs a new order: the old one paid for the old line.
    const closed = (this.db.prepare('SELECT line_closed_at FROM members WHERE id = ?').get(memberId) as { line_closed_at: string | null } | undefined)?.line_closed_at ?? null;
    return Boolean(
      this.db
        .prepare("SELECT 1 FROM esim_orders WHERE member_id = ? AND kind = 'esim' AND status = 'paid' AND (? IS NULL OR paid_at > ?)")
        .get(memberId, closed, closed),
    );
  }

  private waitingReplacement(memberId: string): { state: 'waiting'; effectiveAt: string } | null {
    const r = this.db.prepare("SELECT effective_at FROM esim_replacements WHERE member_id = ? AND status = 'waiting'").get(memberId) as
      | { effective_at: string }
      | undefined;
    return r ? { state: 'waiting', effectiveAt: r.effective_at } : null;
  }

  /** Record a waiting replacement. Call inside a transaction. Returns when it takes effect. */
  private insertReplacement(memberId: string, orderId: string | null): string {
    const now = this.now();
    const effectiveAt = new Date(now.getTime() + this.config.replacementDelayHours * 3_600_000).toISOString();
    this.db
      .prepare("INSERT INTO esim_replacements (id, member_id, order_id, status, requested_at, effective_at) VALUES (?, ?, ?, 'waiting', ?, ?)")
      .run(newId('rpl'), memberId, orderId, now.toISOString(), effectiveAt);
    this.logEvent(memberId, 'replacement.requested', { effectiveAt });
    return effectiveAt;
  }

  /** "13 Nov, 10:00" in Amsterdam time, for notifications. */
  private formatWhen(iso: string, lang: Lang = 'en'): string {
    return new Intl.DateTimeFormat(lang === 'nl' ? 'nl-NL' : 'en-GB', {
      day: 'numeric',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
      timeZone: this.config.timezone,
    }).format(new Date(iso));
  }

  /**
   * Put `mb` the member just earned on their account. It first pays back any data used at 32 kbit/s
   * beyond the line's data, then tops the hidden reserve back up; the member sees the rest. Returns
   * what goes on the line (`added`), what they see (`shownMb`) and what was kept (`keptMb`).
   * Call inside the crediting transaction; the caller adds `added` to the bucket.
   */
  private settle(memberId: string, mb: number): { added: number; shownMb: number; keptMb: number } {
    if (mb <= 0) return { added: 0, shownMb: 0, keptMb: 0 };
    const floorBack = this.payBackFloor(memberId, mb);
    const added = mb - floorBack - this.payBackSurveys(memberId, mb - floorBack);
    const { bucket_mb: bucket } = this.db.prepare('SELECT bucket_mb FROM members WHERE id = ?').get(memberId) as { bucket_mb: number };
    const shown = (b: number) => Math.max(0, b - this.config.floorReserveMb);
    const shownMb = shown(bucket + added) - shown(bucket);
    return { added, shownMb, keptMb: mb - shownMb };
  }

  /** Pay back data used at 32 kbit/s beyond the line's data out of `mb` earned. Returns the MB that took (rounded up). */
  private payBackFloor(memberId: string, mb: number): number {
    const { floor_owed_kb: owed } = this.db.prepare('SELECT floor_owed_kb FROM members WHERE id = ?').get(memberId) as { floor_owed_kb: number };
    if (owed <= 0) return 0;
    const paidBackMb = Math.min(mb, Math.ceil(owed / 1000));
    const settledKb = Math.min(owed, paidBackMb * 1000);
    this.db.prepare('UPDATE members SET floor_owed_kb = floor_owed_kb - ? WHERE id = ?').run(settledKb, memberId);
    this.freePlan.floorUsed(-settledKb);
    return paidBackMb;
  }

  /** Pay back data from surveys the network took back out of `mb` earned. Returns the MB that took. */
  private payBackSurveys(memberId: string, mb: number): number {
    const { survey_owed_mb: owed } = this.db.prepare('SELECT survey_owed_mb FROM members WHERE id = ?').get(memberId) as { survey_owed_mb: number };
    const back = Math.min(mb, owed);
    if (back <= 0) return 0;
    this.db.prepare('UPDATE members SET survey_owed_mb = survey_owed_mb - ? WHERE id = ?').run(back, memberId);
    this.freePlan.surveyRepaid(back);
    return back;
  }

  /** Everything the speed profile depends on. */
  private lineState(m: MemberRow): LineState {
    return {
      premiumUntil: this.premiumEnds(this.subscription(m.id)),
      premiumMbLeft: m.premium_mb_left,
      bucketMb: m.bucket_mb,
      reserveMb: this.config.floorReserveMb,
    };
  }

  /** On premium speed now: paying, with this month's premium data left. No sponsored messages or polls then. */
  private onPremiumData(m: MemberRow): boolean {
    return decideProfile(this.lineState(m), this.now()) === 'PREMIUM_MAX';
  }

  private premiumEnds(sub: Subscription | null): string | null {
    return premiumEndsAt(sub, this.config.renewalGraceHours);
  }

  private async stopProviderSubscription(memberId: string) {
    try {
      await this.deps.payments.cancelSubscription(memberId);
      this.logEvent(memberId, 'subscription.stopped_at_provider', {});
    } catch (err) {
      this.logEvent(memberId, 'subscription.stop_failed', { error: String(err) });
    }
  }

  private member(memberId: string): MemberRow {
    const row = this.db.prepare('SELECT * FROM members WHERE id = ? AND deleted_at IS NULL').get(memberId) as StoredMember | undefined;
    if (!row) throw new BoltError('unknown_member', 404, 'Member not found.');
    return this.open(row);
  }

  /** Open a stored member's sealed fields. Opened values stay in memory; they are never written back in clear. */
  private open(row: StoredMember): MemberRow {
    const v = this.vault;
    return {
      id: row.id,
      birth_date: v.open('birth_date', row.birth_date_enc) ?? '',
      parental_consent_ref: v.open('consent_ref', row.consent_ref_enc),
      gender: v.open('gender', row.gender_enc),
      country: v.open('country', row.country_enc),
      token_hash: row.token_hash,
      sim_id: row.sim_id,
      activation_code: v.open('activation_code', row.activation_code_enc),
      push_token: v.open('push_token', row.push_token_enc),
      push_lang: row.push_lang === 'nl' ? 'nl' : 'en',
      bucket_mb: row.bucket_mb,
      floor_owed_kb: row.floor_owed_kb,
      poll_strikes: row.poll_strikes,
      premium_mb_left: row.premium_mb_left,
      line_fund_mc: row.line_fund_mc,
      line_fund_day: row.line_fund_day,
      line_warned_at: row.line_warned_at,
      line_closed_at: row.line_closed_at,
      parent_consent_at: row.parent_consent_at,
      google_ads_at: row.google_ads_at,
      parent_google_ads: row.parent_google_ads,
      age_checked_at: row.age_checked_at,
      age_check_idx: row.age_check_idx,
      parent_checked_at: row.parent_checked_at,
      parent_check_idx: row.parent_check_idx,
      polls_blocked_until: row.polls_blocked_until,
      surveys_on_at: row.surveys_on_at,
      surveys_off: row.surveys_off,
      survey_reversals: row.survey_reversals,
      survey_owed_mb: row.survey_owed_mb,
      bucket_updated_at: row.bucket_updated_at,
      applied_profile: row.applied_profile,
      created_at: row.created_at,
    };
  }

  private subscription(memberId: string): Subscription | null {
    const row = this.db.prepare('SELECT * FROM subscriptions WHERE member_id = ?').get(memberId) as SubscriptionRow | undefined;
    if (!row) return null;
    return { status: row.status, paidThrough: row.paid_through, failedAttempts: row.failed_attempts, nextRetryAt: row.next_retry_at };
  }

  private saveSubscription(memberId: string, s: Subscription, now: Date) {
    this.db
      .prepare(
        `INSERT INTO subscriptions (member_id, status, paid_through, failed_attempts, next_retry_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (member_id) DO UPDATE SET
           status = excluded.status, paid_through = excluded.paid_through, failed_attempts = excluded.failed_attempts,
           next_retry_at = excluded.next_retry_at, updated_at = excluded.updated_at`,
      )
      .run(memberId, s.status, s.paidThrough, s.failedAttempts, s.nextRetryAt, now.toISOString());
  }

  private insertCredit(memberId: string, transactionId: string, source: CreditSource, outcome: CreditOutcome, mb: number, now: Date) {
    this.db
      .prepare('INSERT INTO credits (transaction_id, member_id, source, outcome, mb, local_day, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(transactionId, memberId, source, outcome, mb, localDate(now, this.config.timezone), now.toISOString());
  }

  private unpushedCredits(memberId: string): CreditRow[] {
    return this.db
      .prepare('SELECT transaction_id, mb FROM credits WHERE member_id = ? AND pushed_at IS NULL AND mb > 0 ORDER BY created_at')
      .all(memberId) as unknown as CreditRow[];
  }

  private adCreditsToday(memberId: string): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM credits WHERE member_id = ? AND local_day = ? AND outcome = 'credited' AND source IN ('admob', 'direct')",
      )
      .get(memberId, this.today()) as { n: number };
    return row.n;
  }

  private finishedViewsByCampaign(): Map<string, number> {
    const rows = this.db.prepare('SELECT campaign_id, SUM(finished) AS n FROM campaign_stats GROUP BY campaign_id').all() as {
      campaign_id: string;
      n: number;
    }[];
    return new Map(rows.map((r) => [r.campaign_id, r.n]));
  }

  /** The only things about a member that targeting and sponsor counts may use. */
  private viewer(m: MemberRow): Viewer {
    return {
      age: ageOn(m.birth_date, this.today()),
      gender: (m.gender as Gender | null) ?? 'undisclosed',
      country: m.country ?? 'NL',
    };
  }

  /** Add to the sponsor-facing counts. No member id goes in: the counts can't be traced back. */
  private countForSponsor(campaignId: string, viewer: Viewer, n: { started: number; finished: number; mb: number }) {
    this.db
      .prepare(
        `INSERT INTO campaign_stats (campaign_id, day, age_band, gender, country, started, finished, mb_given) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (campaign_id, day, age_band, gender, country) DO UPDATE SET
           started = started + excluded.started, finished = finished + excluded.finished, mb_given = mb_given + excluded.mb_given`,
      )
      .run(campaignId, this.today(), ageBand(viewer.age), viewer.gender, viewer.country, n.started, n.finished, n.mb);
  }

  private viewsToday(memberId: string): Map<string, number> {
    const since = new Date(this.now().getTime() - 36 * 3_600_000).toISOString();
    const rows = this.db
      .prepare('SELECT campaign_id, started_at FROM views WHERE member_id = ? AND started_at >= ?')
      .all(memberId, since) as { campaign_id: string; started_at: string }[];
    const today = this.today();
    const counts = new Map<string, number>();
    for (const r of rows) {
      if (localDate(new Date(r.started_at), this.config.timezone) !== today) continue;
      counts.set(r.campaign_id, (counts.get(r.campaign_id) ?? 0) + 1);
    }
    return counts;
  }

  /** Send an app notification to the member's logged-in phone, if it allowed them. Never fails the caller. */
  private async notify(m: MemberRow, notice: Notice) {
    if (!m.push_token) return;
    try {
      await this.deps.push.send(m.push_token, noticeText(notice, m.push_lang));
      this.logEvent(m.id, 'notice.sent', { kind: notice.kind });
    } catch (err) {
      // The phone uninstalled the app or turned notifications off: forget its token.
      if (err instanceof DeviceGoneError) this.db.prepare('UPDATE members SET push_token_enc = NULL WHERE id = ?').run(m.id);
      this.logEvent(m.id, 'notice.failed', { kind: notice.kind, error: String(err) });
    }
  }

  // -------------------------------------------------------------- sessions

  /**
   * Start a new session for a member. The old phone is logged out (its token stops working), told
   * so if it gets notifications, and stops getting them: the new phone registers its own.
   */
  startSession(memberId: string, reason: 'passkey' | 'recovery_code'): { token: string } {
    const before = this.member(memberId);
    const token = newToken();
    this.db.prepare('UPDATE members SET token_hash = ?, push_token_enc = NULL WHERE id = ?').run(hashToken(token), memberId);
    this.logEvent(memberId, 'member.logged_in', { with: reason });
    void this.notify(before, { kind: 'loggedInElsewhere' });
    return { token };
  }

  /** Let this phone get notifications. `token` comes from the push service on the phone. */
  setPushToken(memberId: string, input: { token: string | null; lang?: Lang }) {
    this.member(memberId);
    this.db
      .prepare('UPDATE members SET push_token_enc = ?, push_lang = ? WHERE id = ?')
      .run(input.token ? this.vault.seal('push_token', input.token) : null, input.lang ?? 'en', memberId);
    return this.status(memberId);
  }

  private logEvent(memberId: string | null, type: string, detail: unknown) {
    this.db
      .prepare('INSERT INTO events (member_id, type, detail, at) VALUES (?, ?, ?, ?)')
      .run(memberId, type, JSON.stringify(detail), this.now().toISOString());
  }

  private normalizeTimestamp(value: string): string {
    const t = Date.parse(value);
    if (Number.isNaN(t)) throw new BoltError('invalid_timestamp', 400, `Not a valid timestamp: ${value}`);
    return new Date(t).toISOString();
  }

  private now(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }

  private today(): string {
    return localDate(this.now(), this.config.timezone);
  }
}
