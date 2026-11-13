import type { DatabaseSync } from 'node:sqlite';
import type { Config } from './config.js';
import { ADULT_AGE, ageOn, checkAge, isValidDate, localDate } from './core/age.js';
import {
  ageBand,
  campaignState,
  eligibleFor,
  GENDERS,
  SPONSORED_MONTH_DAYS,
  type Campaign,
  type CampaignKind,
  type Gender,
  type PollQuestion,
  type Viewer,
} from './core/campaigns.js';
import { loginCodeSms, recoveryCodeSms, replacementRequestedSms, SMS, type Lang } from './core/messages.js';
import { normalizePhone } from './core/phone.js';
import { decideProfile, isPremium, type LineState, type Profile } from './core/policy.js';
import { FreePlan } from './free-plan.js';
import { applyPaymentEvent, premiumEndsAt, type PaymentEvent, type Subscription, type SubscriptionStatus } from './core/subscription.js';
import { randomInt } from 'node:crypto';
import { hashToken, newId, newToken, safeEqual } from './core/tokens.js';
import { transaction } from './db.js';
import type { NetworkGateway } from './gateways/network.js';
import type { Payer, PaymentProvider } from './gateways/payments.js';
import type { SmsSender } from './gateways/sms.js';
import type { Vault } from './vault.js';
import { AdmobVerificationError, verifyAdmobCallback, type AdmobKeyStore } from './verify/admob.js';

export class BoltError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface BoltDeps {
  db: DatabaseSync;
  config: Config;
  network: NetworkGateway;
  payments: PaymentProvider;
  sms: SmsSender;
  admobKeys: AdmobKeyStore;
  vault: Vault;
  now?: () => Date;
}

export type EsimState = 'unpaid' | 'provisioning' | 'ready';

export interface MemberStatus {
  memberId: string;
  esim: {
    /** unpaid: waiting for the one-time payment. provisioning: paid, eSIM being created. ready: can be installed. */
    state: EsimState;
    priceCents: number;
    activationCode: string | null;
  };
  /** The member's BOLT phone number (E.164), once the eSIM exists. They log in with it. */
  boltNumber: string | null;
  /** A second number login codes can go to, for when the phone with the eSIM is lost. */
  recoveryPhone: string | null;
  /** Shared with sponsors only as counts per group. */
  gender: Gender;
  country: string;
  plan: 'premium' | 'free';
  profile: Profile;
  /** False while the network hasn't confirmed the latest profile or data credits. The next tick retries. */
  networkSynced: boolean;
  bucketMb: number;
  /** End of the paid period. Premium can run a few days past it while a renewal settles. */
  premiumUntil: string | null;
  renewalPending: boolean;
  subscription: SubscriptionStatus | null;
  /** A new eSIM waiting to take over after a lost phone. */
  replacement: { state: 'waiting'; effectiveAt: string } | null;
  /** A brand paying for this member's month: their data runs at full speed until endsAt. */
  sponsoredMonth: { sponsor: string; endsAt: string } | null;
  isMinor: boolean;
  messagesLeftToday: number;
  /** Data one finished sponsored message adds, for the app's button. */
  rewardMbPerMessage: number;
}

type CreditSource = 'welcome' | 'courtesy' | 'admob' | 'direct' | 'sponsor_month' | 'poll';
type CreditOutcome = 'credited' | 'daily_cap' | 'not_eligible';

/** A member as stored: personal fields sealed. */
interface StoredMember {
  id: string;
  birth_date_enc: string | null;
  consent_ref_enc: string | null;
  gender_enc: string | null;
  country_enc: string | null;
  token_hash: string;
  sim_id: string | null;
  msisdn_enc: string | null;
  activation_code_enc: string | null;
  recovery_enc: string | null;
  bucket_mb: number;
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
  msisdn: string | null;
  activation_code: string | null;
  recovery_phone: string | null;
  bucket_mb: number;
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
  month_mb: number | null;
  month_price_cents: number | null;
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
  monthMb?: number | null;
  monthPriceCents?: number | null;
  pollPriceCents?: number | null;
  pollQuestions?: PollQuestion[] | null;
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
}

/** Texts go into the support history without their digits: login codes must never be stored. */
const redactDigits = (text: string) => text.replace(/\d/g, '•');

const CODE_TTL_SEC = 600;
const CODE_ATTEMPTS = 5;
const CODES_PER_HOUR = 3;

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
  monthMb: r.month_mb,
  monthPriceCents: r.month_price_cents,
  pollPriceCents: r.poll_price_cents,
  pollQuestions: r.poll_questions ? (JSON.parse(r.poll_questions) as PollQuestion[]) : null,
});

export class Bolt {
  private readonly db: DatabaseSync;
  private readonly config: Config;
  /** Keeps the free plan paying for itself: sizes rewards and records free-plan money. */
  readonly freePlan: FreePlan;

  constructor(private readonly deps: BoltDeps) {
    this.db = deps.db;
    this.config = deps.config;
    this.freePlan = new FreePlan({ db: deps.db, config: deps.config, now: () => this.now() });
  }

  private get vault(): Vault {
    return this.deps.vault;
  }

  // ---------------------------------------------------------------- members

  async signup(input: { birthDate: string; parentalConsentRef?: string; gender?: Gender; country?: string }) {
    if (!isValidDate(input.birthDate)) {
      throw new BoltError('invalid_birth_date', 400, 'Birth date must be a real date written as YYYY-MM-DD.');
    }
    const gender = input.gender ?? 'undisclosed';
    if (!GENDERS.includes(gender)) throw new BoltError('invalid_gender', 400, 'Unknown gender option.');
    const country = (input.country ?? this.config.countries[0] ?? 'NL').toUpperCase();
    if (!this.config.countries.includes(country)) {
      throw new BoltError('country_not_served', 403, 'BOLT is not available in your country yet.');
    }
    const decision = checkAge(input.birthDate, this.today(), this.config.minAge, Boolean(input.parentalConsentRef));
    if (!decision.allowed) {
      throw decision.reason === 'below_min_age'
        ? new BoltError('below_min_age', 403, `BOLT is open to members aged ${this.config.minAge} and over.`)
        : new BoltError('parental_consent_required', 403, 'Members under 16 need verified consent from a parent or guardian.');
    }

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
        this.vault.seal('consent_ref', decision.age < 16 ? (input.parentalConsentRef ?? null) : null),
        this.vault.seal('gender', gender),
        this.vault.seal('country', country),
        hashToken(token),
        now.toISOString(),
        now.toISOString(),
      );
    this.logEvent(memberId, 'member.created', { isMinor: decision.isMinor });

    // A free eSIM is created straight away; a paid one once the order is paid (see applyOrderEvent).
    if (this.config.esimPriceCents === 0 && !(await this.provisionEsim(memberId))) {
      throw new BoltError('esim_unavailable', 503, 'We could not create your eSIM right now. Try again in a few minutes.');
    }
    const m = this.member(memberId);
    const esim = m.sim_id && m.activation_code ? { simId: m.sim_id, activationCode: m.activation_code } : null;
    return { memberId, token, esim, status: this.status(memberId) };
  }

  // -------------------------------------------------------------- eSIM order

  /** Start paying the one-time eSIM price. Returns the checkout link (for the member or a parent). */
  async orderEsim(memberId: string) {
    const m = this.member(memberId);
    if (m.sim_id || this.hasPaidOrder(memberId) || this.config.esimPriceCents === 0) {
      throw new BoltError('already_ordered', 409, 'Your eSIM is already paid for.');
    }
    const orderId = newId('ord');
    const amountCents = this.config.esimPriceCents;
    this.db
      .prepare("INSERT INTO esim_orders (id, member_id, amount_cents, status, created_at) VALUES (?, ?, ?, 'open', ?)")
      .run(orderId, memberId, amountCents, this.now().toISOString());
    try {
      const { checkoutUrl } = await this.deps.payments.createOneOffPayment({ memberId, orderId, amountCents, description: 'BOLT eSIM' });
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
      | { id: string; member_id: string; status: string; kind: 'esim' | 'replacement'; amount_cents: number }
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
      return true;
    });
    if (newlyPaid === null) return { duplicate: true, status: this.status(order.member_id) };
    if (newlyPaid === true) await this.reconcile(order.member_id);
    if (newlyPaid === 'replacement') {
      const waiting = this.waitingReplacement(order.member_id);
      if (waiting) await this.sendSms(this.member(order.member_id), replacementRequestedSms(this.formatWhen(waiting.effectiveAt)));
    }
    return { duplicate: false, status: this.status(order.member_id) };
  }

  pricing() {
    return {
      currency: 'EUR',
      esimPriceCents: this.config.esimPriceCents,
      premiumPriceCents: this.config.premiumPriceCents,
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
      await this.sendSms(m, replacementRequestedSms(this.formatWhen(effectiveAt)));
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

  status(memberId: string): MemberStatus {
    const m = this.member(memberId);
    const sub = this.subscription(memberId);
    const profile = decideProfile(this.lineState(m), this.now());
    const premium = profile === 'PREMIUM_MAX';
    const hasSim = m.sim_id !== null;
    const month = this.activeSponsoredMonth(memberId);
    return {
      memberId,
      esim: {
        state: hasSim ? 'ready' : this.hasPaidOrder(memberId) ? 'provisioning' : 'unpaid',
        priceCents: this.config.esimPriceCents,
        activationCode: m.activation_code,
      },
      boltNumber: m.msisdn,
      recoveryPhone: m.recovery_phone,
      gender: (m.gender as Gender | null) ?? 'undisclosed',
      country: m.country ?? 'NL',
      plan: premium ? 'premium' : 'free',
      profile,
      networkSynced: !hasSim || (m.applied_profile === profile && this.unpushedCredits(memberId).length === 0),
      bucketMb: m.bucket_mb,
      premiumUntil: premium ? (sub?.paidThrough ?? null) : null,
      renewalPending: premium && sub?.paidThrough != null && Date.parse(sub.paidThrough) <= this.now().getTime(),
      subscription: sub?.status ?? null,
      replacement: this.waitingReplacement(memberId),
      sponsoredMonth: month ? { sponsor: month.sponsor, endsAt: month.endsAt } : null,
      isMinor: ageOn(m.birth_date, this.today()) < ADULT_AGE,
      messagesLeftToday: premium || !hasSim ? 0 : Math.max(0, this.config.dailyMessageCap - this.adCreditsToday(memberId)),
      // What the next message would give: it depends on what its sponsor pays.
      rewardMbPerMessage: premium || !hasSim ? 0 : (this.nextMessage(m)?.rewardMb ?? 0),
    };
  }

  // ------------------------------------------------- sponsored messages: direct

  /** Start a direct-sold sponsored message. The app plays it, then calls completeView with the token. */
  startView(memberId: string) {
    const m = this.member(memberId);
    if (!m.sim_id) throw new BoltError('no_esim', 409, 'Your eSIM is not ready yet.');
    const st = this.status(memberId);
    if (st.plan === 'premium') throw new BoltError('premium_member', 409, "Premium members don't get sponsored messages.");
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
   * now isn't shown. During a sponsored month that brand's messages come first; otherwise the
   * one seen least today.
   */
  private nextMessage(m: MemberRow): { campaign: Campaign; rewardMb: number } | null {
    const margin = this.freePlan.margin().marginPercent;
    const payable = this.runningCampaignsFor(m, 'views')
      .map((campaign) => ({ campaign, rewardMb: this.freePlan.rewardForCpm(campaign.cpmCents, margin) }))
      .filter((c) => c.rewardMb > 0);
    const month = this.activeSponsoredMonth(m.id);
    const shown = this.viewsToday(m.id);
    const first = (c: Campaign) => (month?.sponsorAccountId && c.sponsorAccountId === month.sponsorAccountId ? 0 : 1);
    const [next] = payable.sort((a, b) => first(a.campaign) - first(b.campaign) || (shown.get(a.campaign.id) ?? 0) - (shown.get(b.campaign.id) ?? 0));
    return next ?? null;
  }

  // ---------------------------------------------------------- sponsored polls

  /**
   * Sponsored polls this member can answer now, and how many more they can answer today. Each
   * gives what its price per answer pays for after the margin. Each poll can be answered once.
   */
  polls(memberId: string) {
    const m = this.member(memberId);
    if (!m.sim_id || this.status(memberId).plan === 'premium') return { leftToday: 0, polls: [] };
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
        questions: c.pollQuestions?.length ?? 0,
        seconds: c.durationSec,
        rewardMb: this.freePlan.rewardForPoll(c.pollPriceCents ?? 0, margin),
      }))
      .filter((p) => p.rewardMb > 0);
    return { leftToday, polls };
  }

  /** Start answering a poll: returns its questions and a one-time token, like a message view. */
  startPoll(memberId: string, campaignId: string) {
    const m = this.member(memberId);
    const { leftToday, polls } = this.polls(memberId);
    if (m.sim_id && leftToday <= 0) throw new BoltError('daily_cap', 429, "You've answered today's polls. More tomorrow.");
    const poll = polls.find((p) => p.id === campaignId);
    const campaign = this.runningCampaignsFor(m, 'poll').find((c) => c.id === campaignId);
    if (!poll || !campaign) throw new BoltError('poll_unavailable', 409, "This poll isn't available to you right now.");
    const view = this.beginView(m, campaign, poll.rewardMb);
    return {
      viewId: view.viewId,
      viewToken: view.viewToken,
      sponsor: campaign.sponsor,
      questions: campaign.pollQuestions ?? [],
      minSeconds: campaign.durationSec,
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
    const campaign = toCampaign(this.db.prepare('SELECT * FROM campaigns WHERE id = ?').get(view.campaign_id) as unknown as CampaignRow);
    const questions = campaign.pollQuestions;
    if (campaign.kind !== 'poll' || !questions) throw new BoltError('not_a_poll', 400, 'That is not a poll.');
    if (answers.length !== questions.length || answers.some((a, i) => !Number.isInteger(a) || a < 0 || a >= questions[i]!.options.length)) {
      throw new BoltError('invalid_answers', 400, 'Pick one answer for every question.');
    }
    const elapsedMs = this.now().getTime() - Date.parse(view.started_at);
    if (elapsedMs < view.duration_sec * 1000) throw new BoltError('too_early', 409, 'Take a moment to read the questions.');
    if (elapsedMs > this.config.viewTokenTtlSec * 1000) throw new BoltError('view_expired', 410, 'This poll expired. Start it again.');

    const now = this.now();
    const result = transaction(this.db, () => {
      if (this.pollsToday(memberId) >= this.config.dailyPollCap) {
        throw new BoltError('daily_cap', 429, "You've answered today's polls. More tomorrow.");
      }
      const marked = this.db.prepare('UPDATE views SET completed_at = ? WHERE id = ? AND completed_at IS NULL').run(now.toISOString(), viewId);
      if (Number(marked.changes) !== 1) throw new BoltError('already_completed', 409, 'You have already answered this poll.');
      const member = this.member(memberId);
      const viewer = this.viewer(member);
      const band = ageBand(viewer.age);
      // Only totals. Nothing here says who answered, when, or how they answered the other questions.
      const add = this.db.prepare(
        `INSERT INTO poll_answers (campaign_id, question, option, age_band, gender, country, count) VALUES (?, ?, ?, ?, ?, ?, 1)
         ON CONFLICT (campaign_id, question, option, age_band, gender, country) DO UPDATE SET count = count + 1`,
      );
      answers.forEach((option, question) => add.run(campaign.id, question, option, band, viewer.gender, viewer.country));

      const eligible = Boolean(member.sim_id) && !isPremium(this.premiumEnds(this.subscription(memberId)), now);
      const mb = eligible ? view.reward_mb : 0;
      this.insertCredit(memberId, `poll:${viewId}`, 'poll', eligible ? 'credited' : 'not_eligible', mb, now);
      if (mb > 0) this.db.prepare('UPDATE members SET bucket_mb = bucket_mb + ?, bucket_updated_at = ? WHERE id = ?').run(mb, now.toISOString(), memberId);
      this.countForSponsor(campaign.id, viewer, { started: 0, finished: 1, mb });
      this.freePlan.pollAnswered(campaign.pollPriceCents ?? 0, mb);
      return { outcome: eligible ? ('credited' as const) : ('not_eligible' as const), mb };
    });
    if (result.mb > 0) await this.reconcile(memberId);
    return { ...result, status: this.status(memberId) };
  }

  private pollsToday(memberId: string): number {
    return (
      this.db
        .prepare("SELECT COUNT(*) AS n FROM credits WHERE member_id = ? AND local_day = ? AND source = 'poll' AND outcome = 'credited'")
        .get(memberId, this.today()) as { n: number }
    ).n;
  }

  // ------------------------------------------------------ sponsored months

  /** Sponsored months this member can join now. */
  offers(memberId: string) {
    const m = this.member(memberId);
    if (!m.sim_id || this.status(memberId).plan === 'premium' || this.activeSponsoredMonth(memberId)) return [];
    const joined = new Set(
      (this.db.prepare('SELECT campaign_id FROM sponsored_months WHERE member_id = ?').all(memberId) as { campaign_id: string }[]).map((r) => r.campaign_id),
    );
    return this.runningCampaignsFor(m, 'month')
      .filter((c) => !joined.has(c.id))
      .map((c) => ({ id: c.id, sponsor: c.sponsor, mb: c.monthMb ?? 0, days: SPONSORED_MONTH_DAYS, durationSec: c.durationSec }));
  }

  /** Join a sponsored month by watching the brand's message once. Completing the view starts the month. */
  claimOffer(memberId: string, campaignId: string) {
    const m = this.member(memberId);
    const offer = this.offers(memberId).find((o) => o.id === campaignId);
    if (!offer) throw new BoltError('offer_unavailable', 409, "This sponsored month isn't available to you right now.");
    const campaign = this.runningCampaignsFor(m, 'month').find((c) => c.id === campaignId);
    if (!campaign) throw new BoltError('offer_unavailable', 409, "This sponsored month isn't available to you right now.");
    return this.beginView(m, campaign, campaign.monthMb ?? 0);
  }

  private async startSponsoredMonth(memberId: string, campaign: Campaign, viewId: string) {
    const now = this.now();
    const result = transaction(this.db, () => {
      // Checked again here: two quick claims must not both win, and premium may have started meanwhile.
      const member = this.member(memberId);
      if (!member.sim_id || this.activeSponsoredMonth(memberId) || isPremium(this.premiumEnds(this.subscription(memberId)), now)) {
        this.insertCredit(memberId, `month:${viewId}`, 'sponsor_month', 'not_eligible', 0, now);
        return { outcome: 'not_eligible' as const, mb: 0 };
      }
      const mb = campaign.monthMb ?? 0;
      this.db
        .prepare('INSERT INTO sponsored_months (id, member_id, campaign_id, starts_at, ends_at) VALUES (?, ?, ?, ?, ?)')
        .run(newId('spm'), memberId, campaign.id, now.toISOString(), new Date(now.getTime() + SPONSORED_MONTH_DAYS * 86_400_000).toISOString());
      this.insertCredit(memberId, `month:${viewId}`, 'sponsor_month', 'credited', mb, now);
      this.db.prepare('UPDATE members SET bucket_mb = bucket_mb + ?, bucket_updated_at = ? WHERE id = ?').run(mb, now.toISOString(), memberId);
      this.freePlan.monthJoined(campaign.monthPriceCents ?? 0, mb);
      this.logEvent(memberId, 'sponsored_month.started', { campaignId: campaign.id });
      return { outcome: 'credited' as const, mb };
    });
    if (result.mb > 0) await this.reconcile(memberId);
    return { ...result, status: this.status(memberId) };
  }

  private activeSponsoredMonth(memberId: string): { sponsor: string; sponsorAccountId: string | null; endsAt: string } | null {
    const row = this.db
      .prepare(
        `SELECT c.sponsor, c.sponsor_account_id, s.ends_at FROM sponsored_months s JOIN campaigns c ON c.id = s.campaign_id
         WHERE s.member_id = ? AND s.ends_at > ? ORDER BY s.ends_at DESC LIMIT 1`,
      )
      .get(memberId, this.now().toISOString()) as { sponsor: string; sponsor_account_id: string | null; ends_at: string } | undefined;
    return row ? { sponsor: row.sponsor, sponsorAccountId: row.sponsor_account_id, endsAt: row.ends_at } : null;
  }

  /** Campaigns of a kind that may be shown to this member now. */
  private runningCampaignsFor(m: MemberRow, kind: CampaignKind): Campaign[] {
    const viewer = this.viewer(m);
    const finished = this.finishedViewsByCampaign();
    const now = this.now();
    return (this.db.prepare('SELECT * FROM campaigns WHERE active = 1 AND kind = ? ORDER BY id').all(kind) as unknown as CampaignRow[])
      .map(toCampaign)
      .filter((c) => eligibleFor(c, viewer) && campaignState(c, finished.get(c.id) ?? 0, now) === 'running');
  }

  /** Start a server-issued view of a campaign's message. */
  private beginView(m: MemberRow, campaign: Campaign, rewardMb: number) {
    const viewer = this.viewer(m);
    const now = this.now();
    const viewId = newId('view');
    const viewToken = newToken();
    transaction(this.db, () => {
      this.db
        .prepare('INSERT INTO views (id, member_id, campaign_id, token_hash, started_at, duration_sec, reward_mb) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(viewId, m.id, campaign.id, hashToken(viewToken), now.toISOString(), campaign.durationSec, rewardMb);
      this.countForSponsor(campaign.id, viewer, { started: 1, finished: 0, mb: 0 });
    });
    return {
      viewId,
      viewToken,
      campaign: { id: campaign.id, sponsor: campaign.sponsor, creativeUrl: campaign.creativeUrl, durationSec: campaign.durationSec },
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

    const elapsedMs = this.now().getTime() - Date.parse(view.started_at);
    if (elapsedMs < view.duration_sec * 1000) throw new BoltError('too_early', 409, "The message hasn't finished yet.");
    if (elapsedMs > this.config.viewTokenTtlSec * 1000) throw new BoltError('view_expired', 410, 'This message expired. Start a new one.');

    const campaign = toCampaign(this.db.prepare('SELECT * FROM campaigns WHERE id = ?').get(view.campaign_id) as unknown as CampaignRow);
    if (campaign.kind === 'poll') throw new BoltError('answers_required', 400, 'Answer the poll to finish it.');

    const marked = this.db.prepare('UPDATE views SET completed_at = ? WHERE id = ? AND completed_at IS NULL').run(this.now().toISOString(), viewId);
    if (Number(marked.changes) !== 1) throw new BoltError('already_completed', 409, 'This message has already been rewarded.');
    const result =
      campaign.kind === 'month'
        ? await this.startSponsoredMonth(memberId, campaign, viewId)
        : await this.creditAd(memberId, 'direct', `view:${viewId}`, view.reward_mb);
    // A sponsored month counts as finished (and billed) only when the month actually started.
    if (result.outcome === 'credited' || campaign.kind === 'views') {
      this.countForSponsor(view.campaign_id, this.viewer(this.member(memberId)), { started: 0, finished: 1, mb: result.mb });
    }
    // The sponsor pays for every finished message, whether or not it added data.
    if (campaign.kind === 'views') this.freePlan.messageEarned(campaign.cpmCents);
    return result;
  }

  // ------------------------------------------------- sponsored messages: AdMob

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
    const result = await this.creditAd(reward.userId, 'admob', `admob:${reward.transactionId}`, this.freePlan.admobReward());
    if (result.outcome !== 'duplicate') this.freePlan.messageEarned(this.config.admobFloorEcpmCents);
    return { outcome: result.outcome, mb: result.mb };
  }

  // ---------------------------------------------------------------- network

  /**
   * Apply a balance report from the MVNE. Reports older than BOLT's last change
   * to the bucket are ignored. When the bucket runs out the member drops to
   * LIFELINE_128K and gets a service text; they are never disconnected.
   */
  async applyNetworkBalance(input: { simId: string; remainingMb: number; observedAt: string; lifelineMb?: number }) {
    const stored = this.db.prepare('SELECT * FROM members WHERE sim_id = ? AND deleted_at IS NULL').get(input.simId) as StoredMember | undefined;
    const m = stored ? this.open(stored) : undefined;
    if (!m) throw new BoltError('unknown_sim', 404, 'No member has that SIM.');
    const observed = Date.parse(input.observedAt);
    if (Number.isNaN(observed)) throw new BoltError('invalid_observed_at', 400, 'observedAt must be an ISO timestamp.');
    // Data used at lifeline speed since the last report: a free-plan cost no message pays for.
    if (input.lifelineMb && input.lifelineMb > 0) this.freePlan.lifelineUsed(input.lifelineMb);
    if (observed < Date.parse(m.bucket_updated_at)) return { applied: false, reason: 'stale', status: this.status(m.id) };

    const now = this.now();
    const line = this.lineState(m);
    const before = decideProfile(line, now);

    // Credits the network hasn't received yet are not in its balance; keep them.
    const pending = this.unpushedCredits(m.id).reduce((sum, c) => sum + c.mb, 0);
    const bucketMb = input.remainingMb + pending;
    this.db
      .prepare('UPDATE members SET bucket_mb = ?, bucket_updated_at = ? WHERE id = ?')
      .run(bucketMb, new Date(observed).toISOString(), m.id);
    const after = decideProfile({ ...line, bucketMb }, now);

    await this.reconcile(m.id);
    if ((before === 'FREE_1M' || before === 'SPONSORED_MAX') && after === 'LIFELINE_128K') await this.sendSms(m, SMS.bucketEmpty);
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
      // Not paid: nothing on the network yet. Paid but not created (the network was down): try now.
      return this.hasPaidOrder(memberId) ? this.provisionEsim(memberId) : true;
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

  async reconcileAll(): Promise<{ checked: number; failed: number }> {
    const ids = (this.db.prepare('SELECT id FROM members WHERE deleted_at IS NULL').all() as { id: string }[]).map((r) => r.id);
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

      const droppedToFree = event.type === 'payment.failed' && next?.failedAttempts === 1 && !isPremium(this.premiumEnds(next), now);
      if (droppedToFree && m.bucket_mb === 0 && this.config.courtesyBucketMb > 0) {
        this.insertCredit(m.id, `courtesy:${input.eventId}`, 'courtesy', 'credited', this.config.courtesyBucketMb, now);
        this.db
          .prepare('UPDATE members SET bucket_mb = bucket_mb + ?, bucket_updated_at = ? WHERE id = ?')
          .run(this.config.courtesyBucketMb, now.toISOString(), m.id);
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
    if (change.droppedToFree && change.prev?.status === 'active') await this.sendSms(m, SMS.paymentFailed);
    if (event.type === 'payment.succeeded' && (change.prev?.status === 'past_due' || change.prev?.status === 'lapsed')) {
      await this.sendSms(m, SMS.paymentRecovered);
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
    return { retries, replacements, ...sync };
  }

  /** Lines with an eSIM that aren't on premium: the ones the free plan pays the line fee for. */
  private freeLineCount(): number {
    const lines = this.db.prepare('SELECT id FROM members WHERE sim_id IS NOT NULL AND deleted_at IS NULL').all() as { id: string }[];
    const now = this.now();
    return lines.filter((l) => !isPremium(this.premiumEnds(this.subscription(l.id)), now)).length;
  }

  // ------------------------------------------------------------------ login

  /**
   * Text a login code. The member always names their BOLT number; the code
   * goes to that SIM, or to their recovery number when the phone is lost. The
   * answer is the same whether or not the number belongs to a member, so it
   * can't be used to find out who is a BOLT member.
   */
  async startLogin(input: { boltNumber: string; via: 'bolt' | 'recovery'; lang: Lang }) {
    const phone = normalizePhone(input.boltNumber);
    if (!phone) throw new BoltError('invalid_phone', 400, 'Enter your BOLT number, like 06 12345678.');
    this.checkCodeRate('login', phone);
    const stored = this.db
      .prepare('SELECT * FROM members WHERE msisdn_idx = ? AND deleted_at IS NULL')
      .get(this.vault.index('msisdn', phone)) as StoredMember | undefined;
    const m = stored ? this.open(stored) : undefined;
    const { challengeId, code } = this.newChallenge('login', phone, m?.id ?? null);

    if (m) {
      const text = loginCodeSms(code, input.lang);
      // Not awaited: an answer that takes longer for real members would give them away.
      if (input.via === 'bolt') void this.sendSms(m, text);
      else if (m.recovery_phone) void this.sendExternalSms(m.id, m.recovery_phone, text);
    }
    return { challengeId, expiresInSec: CODE_TTL_SEC };
  }

  /** Check the code and log in. The new login replaces the old one, so a lost phone is logged out. */
  verifyLogin(input: { challengeId: string; code: string }) {
    const challenge = this.useCode(input.challengeId, input.code, 'login');
    const memberId = challenge.member_id as string;
    const token = newToken();
    this.db.prepare('UPDATE members SET token_hash = ? WHERE id = ?').run(hashToken(token), memberId);
    this.logEvent(memberId, 'member.logged_in', {});
    return { memberId, token, status: this.status(memberId) };
  }

  /** Text a code to a number the member wants as their recovery number. */
  async startRecoveryPhone(memberId: string, input: { phoneNumber: string; lang: Lang }) {
    const m = this.member(memberId);
    const phone = normalizePhone(input.phoneNumber);
    if (!phone) throw new BoltError('invalid_phone', 400, 'Enter a phone number, like 06 12345678.');
    if (phone === m.msisdn) throw new BoltError('same_as_bolt_number', 400, 'Use a different number from your BOLT number.');
    this.checkCodeRate('recovery_phone', phone);
    const { challengeId, code } = this.newChallenge('recovery_phone', phone, memberId);
    try {
      await this.deps.sms.send(phone, recoveryCodeSms(code, input.lang));
      this.freePlan.smsSent();
    } catch {
      throw new BoltError('sms_unavailable', 503, "We couldn't send the text right now. Try again in a few minutes.");
    }
    return { challengeId, expiresInSec: CODE_TTL_SEC };
  }

  async verifyRecoveryPhone(memberId: string, input: { challengeId: string; code: string }) {
    const challenge = this.useCode(input.challengeId, input.code, 'recovery_phone', memberId);
    const phone = this.vault.open('challenge_target', challenge.target_enc);
    this.db
      .prepare('UPDATE members SET recovery_enc = ?, recovery_idx = ? WHERE id = ?')
      .run(this.vault.seal('recovery_phone', phone), this.vault.index('recovery_phone', phone), memberId);
    this.logEvent(memberId, 'recovery_phone.set', {});
    // Tell the BOLT SIM too, so a member notices if someone else did this.
    await this.sendSms(this.member(memberId), SMS.recoveryPhoneAdded);
    return this.status(memberId);
  }

  // -------------------------------------------------------------- campaigns

  addCampaign(input: CampaignInput) {
    const id = input.id ?? newId('cmp');
    this.db
      .prepare(
        `INSERT INTO campaigns (id, sponsor, creative_url, duration_sec, category, min_age, cpm_cents, starts_at, ends_at, max_views,
           max_age, target_countries, target_genders, sponsor_account_id, kind, month_mb, month_price_cents, poll_price_cents, poll_questions)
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
        input.kind === 'month' ? (input.monthMb ?? null) : null,
        input.kind === 'month' ? (input.monthPriceCents ?? null) : null,
        input.kind === 'poll' ? (input.pollPriceCents ?? null) : null,
        input.kind === 'poll' && input.pollQuestions ? JSON.stringify(input.pollQuestions) : null,
      );
    return { id };
  }

  // ---------------------------------------------------------------- helpers

  private async creditAd(memberId: string, source: 'admob' | 'direct', transactionId: string, rewardMb: number) {
    const now = this.now();
    const result = transaction(this.db, () => {
      if (this.db.prepare('SELECT 1 FROM credits WHERE transaction_id = ?').get(transactionId)) {
        return { outcome: 'duplicate' as const, mb: 0 };
      }
      const member = this.member(memberId);
      let outcome: CreditOutcome = 'credited';
      let mb = rewardMb;
      if (!member.sim_id) {
        outcome = 'not_eligible';
        mb = 0;
      } else if (isPremium(this.premiumEnds(this.subscription(memberId)), now)) {
        outcome = 'not_eligible';
        mb = 0;
      } else if (this.adCreditsToday(memberId) >= this.config.dailyMessageCap) {
        outcome = 'daily_cap';
        mb = 0;
      }
      this.insertCredit(memberId, transactionId, source, outcome, mb, now);
      if (mb > 0) {
        this.db
          .prepare('UPDATE members SET bucket_mb = bucket_mb + ?, bucket_updated_at = ? WHERE id = ?')
          .run(mb, now.toISOString(), memberId);
        this.freePlan.messageData(mb);
      }
      return { outcome, mb };
    });
    if (result.mb > 0) await this.reconcile(memberId);
    return { ...result, status: this.status(memberId) };
  }

  /** Create the member's eSIM and give the welcome data. Safe to repeat. Returns false if the network failed. */
  private async provisionEsim(memberId: string): Promise<boolean> {
    if (this.member(memberId).sim_id) return true;
    let esim: { simId: string; msisdn: string; activationCode: string };
    try {
      esim = await this.deps.network.provisionEsim(memberId);
    } catch (err) {
      this.logEvent(memberId, 'esim.provision_failed', { error: String(err) });
      return false;
    }
    const now = this.now();
    transaction(this.db, () => {
      const set = this.db
        .prepare(
          `UPDATE members SET sim_id = ?, msisdn_enc = ?, msisdn_idx = ?, activation_code_enc = ?, bucket_mb = bucket_mb + ?, bucket_updated_at = ?
           WHERE id = ? AND sim_id IS NULL`,
        )
        .run(
          esim.simId,
          this.vault.seal('msisdn', esim.msisdn),
          this.vault.index('msisdn', esim.msisdn),
          this.vault.seal('activation_code', esim.activationCode),
          this.config.welcomeBucketMb,
          now.toISOString(),
          memberId,
        );
      if (Number(set.changes) !== 1) return;
      if (this.config.welcomeBucketMb > 0) {
        this.insertCredit(memberId, `welcome:${memberId}`, 'welcome', 'credited', this.config.welcomeBucketMb, now);
      }
      this.freePlan.esimCreated(this.config.welcomeBucketMb);
      this.logEvent(memberId, 'esim.provisioned', { simId: esim.simId });
    });
    await this.reconcile(memberId);
    return true;
  }

  private newChallenge(purpose: 'login' | 'recovery_phone', target: string, memberId: string | null) {
    const challengeId = newId('chl');
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const now = this.now();
    this.db
      .prepare(
        'INSERT INTO challenges (id, purpose, member_id, target_idx, target_enc, code_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        challengeId,
        purpose,
        memberId,
        this.vault.index('challenge_target', target),
        this.vault.seal('challenge_target', target),
        hashToken(`${challengeId}:${code}`),
        now.toISOString(),
        new Date(now.getTime() + CODE_TTL_SEC * 1000).toISOString(),
      );
    return { challengeId, code };
  }

  /** At most a few codes per number per hour: texts cost money and codes can be guessed. */
  private checkCodeRate(purpose: 'login' | 'recovery_phone', target: string) {
    const since = new Date(this.now().getTime() - 3_600_000).toISOString();
    const { n } = this.db
      .prepare('SELECT COUNT(*) AS n FROM challenges WHERE purpose = ? AND target_idx = ? AND created_at > ?')
      .get(purpose, this.vault.index('challenge_target', target), since) as { n: number };
    if (n >= CODES_PER_HOUR) throw new BoltError('too_many_codes', 429, 'Too many codes asked for. Try again in an hour.');
  }

  /** Check a code once. Every try counts, right or wrong, and a challenge allows only a few. */
  private useCode(challengeId: string, code: string, purpose: 'login' | 'recovery_phone', memberId?: string) {
    const c = this.db.prepare('SELECT * FROM challenges WHERE id = ? AND purpose = ?').get(challengeId, purpose) as
      | { id: string; member_id: string | null; target_enc: string; code_hash: string; attempts: number; expires_at: string; used_at: string | null }
      | undefined;
    if (!c || c.used_at || (memberId !== undefined && c.member_id !== memberId)) {
      throw new BoltError('bad_code', 400, "That code isn't right.");
    }
    if (Date.parse(c.expires_at) < this.now().getTime()) throw new BoltError('code_expired', 410, 'That code has expired. Ask for a new one.');
    if (c.attempts >= CODE_ATTEMPTS) throw new BoltError('too_many_attempts', 429, 'Too many tries. Ask for a new code.');
    this.db.prepare('UPDATE challenges SET attempts = attempts + 1 WHERE id = ?').run(c.id);
    if (!c.member_id || !safeEqual(c.code_hash, hashToken(`${c.id}:${code.trim()}`))) {
      throw new BoltError('bad_code', 400, "That code isn't right.");
    }
    this.db.prepare('UPDATE challenges SET used_at = ? WHERE id = ?').run(this.now().toISOString(), c.id);
    return c;
  }

  private async sendExternalSms(memberId: string, to: string, text: string) {
    try {
      await this.deps.sms.send(to, text);
      this.freePlan.smsSent();
    } catch (err) {
      this.logEvent(memberId, 'sms.failed', { error: String(err) });
    }
  }

  /** Whether the member has paid for their first eSIM (replacements don't count). */
  private hasPaidOrder(memberId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM esim_orders WHERE member_id = ? AND kind = 'esim' AND status = 'paid'").get(memberId));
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

  /** "13 Nov, 10:00" in Amsterdam time, for texts. */
  private formatWhen(iso: string): string {
    return new Intl.DateTimeFormat('en-GB', {
      day: 'numeric',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
      timeZone: this.config.timezone,
    }).format(new Date(iso));
  }

  /** Everything the speed profile depends on. */
  private lineState(m: MemberRow): LineState {
    return {
      premiumUntil: this.premiumEnds(this.subscription(m.id)),
      sponsoredUntil: this.activeSponsoredMonth(m.id)?.endsAt ?? null,
      bucketMb: m.bucket_mb,
    };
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
      msisdn: v.open('msisdn', row.msisdn_enc),
      activation_code: v.open('activation_code', row.activation_code_enc),
      recovery_phone: v.open('recovery_phone', row.recovery_enc),
      bucket_mb: row.bucket_mb,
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

  private async sendSms(m: MemberRow, text: string) {
    if (!m.sim_id) return;
    try {
      await this.deps.network.sendServiceSms(m.sim_id, text);
      this.freePlan.smsSent();
      this.logEvent(m.id, 'sms.sent', { text: redactDigits(text) });
    } catch (err) {
      this.logEvent(m.id, 'sms.failed', { text: redactDigits(text), error: String(err) });
    }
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
