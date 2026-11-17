import type { DatabaseSync } from 'node:sqlite';
import { BoltError, type Bolt } from './bolt.js';
import type { Config } from './config.js';
import { localDate } from './core/age.js';
import { campaignRevenueCents, type CampaignKind } from './core/campaigns.js';
import { normalizePhone } from './core/phone.js';
import { premiumEndsAt, type SubscriptionStatus } from './core/subscription.js';
import type { PaymentProvider } from './gateways/payments.js';
import type { Vault } from './vault.js';

/**
 * Tools for BOLT staff: the pilot dashboard and member support. Campaigns and
 * sponsor reports live in campaigns.ts, shared with the sponsor portal.
 */
export interface AdminDeps {
  db: DatabaseSync;
  config: Config;
  bolt: Bolt;
  payments: PaymentProvider;
  vault: Vault;
  now?: () => Date;
}

const DAY_MS = 86_400_000;

export class Admin {
  private readonly db: DatabaseSync;

  constructor(private readonly deps: AdminDeps) {
    this.db = deps.db;
  }

  // ---------------------------------------------------------------- pilot

  /**
   * The three numbers the pilot is about, over the last `days` days: sponsor
   * revenue per free member, data given per free member, and the premium share.
   */
  dashboard(days = 30) {
    const now = this.now();
    const sinceIso = new Date(now.getTime() - days * DAY_MS).toISOString();
    const count = (sql: string, ...args: (string | number)[]) => (this.db.prepare(sql).get(...args) as { n: number }).n;

    const total = count('SELECT COUNT(*) AS n FROM members WHERE deleted_at IS NULL');
    const withEsim = count('SELECT COUNT(*) AS n FROM members WHERE sim_id IS NOT NULL');
    const subs = this.db.prepare('SELECT status, paid_through FROM subscriptions').all() as { status: SubscriptionStatus; paid_through: string | null }[];
    const premium = subs.filter((s) => {
      const ends = premiumEndsAt({ status: s.status, paidThrough: s.paid_through, failedAttempts: 0, nextRetryAt: null }, this.deps.config.renewalGraceHours);
      return ends !== null && Date.parse(ends) > now.getTime();
    }).length;
    const free = Math.max(0, withEsim - premium);

    const sinceDay = localDate(new Date(now.getTime() - days * DAY_MS), this.deps.config.timezone);
    const perCampaign = this.db
      .prepare(
        `SELECT c.kind, c.cpm_cents, c.week_price_cents, c.poll_price_cents, SUM(s.finished) AS n FROM campaign_stats s JOIN campaigns c ON c.id = s.campaign_id
         WHERE s.day > ? GROUP BY c.id`,
      )
      .all(sinceDay) as { kind: CampaignKind; cpm_cents: number; week_price_cents: number | null; poll_price_cents: number | null; n: number }[];
    const earned = (r: (typeof perCampaign)[number]) =>
      campaignRevenueCents({ kind: r.kind, cpmCents: r.cpm_cents, weekPriceCents: r.week_price_cents, pollPriceCents: r.poll_price_cents }, r.n);
    const campaignRevenue = perCampaign.reduce((sum, r) => sum + earned(r), 0);
    const weekRevenue = perCampaign.filter((r) => r.kind === 'week').reduce((sum, r) => sum + earned(r), 0);
    const directViews = perCampaign.filter((r) => r.kind === 'views').reduce((sum, r) => sum + r.n, 0);
    const weeksJoined = perCampaign.filter((r) => r.kind === 'week').reduce((sum, r) => sum + r.n, 0);
    const pollAnswers = perCampaign.filter((r) => r.kind === 'poll').reduce((sum, r) => sum + r.n, 0);
    const pollRevenue = perCampaign.filter((r) => r.kind === 'poll').reduce((sum, r) => sum + earned(r), 0);
    const weeksActive = count('SELECT COUNT(DISTINCT member_id) AS n FROM sponsored_weeks WHERE ends_at > ?', now.toISOString());
    const adNetworkViews = count("SELECT COUNT(*) AS n FROM credits WHERE source = 'admob' AND outcome = 'credited' AND created_at >= ?", sinceIso);
    // Free data only: premium data is paid for by premium members.
    const mbGiven = count("SELECT COALESCE(SUM(mb), 0) AS n FROM credits WHERE outcome = 'credited' AND source != 'premium' AND created_at >= ?", sinceIso);

    const esimPaid = this.db
      .prepare("SELECT COUNT(*) AS n, COALESCE(SUM(amount_cents), 0) AS cents FROM esim_orders WHERE status = 'paid' AND paid_at >= ?")
      .get(sinceIso) as { n: number; cents: number };
    const refundsDue = count("SELECT COUNT(*) AS n FROM esim_orders WHERE status = 'refund_due'");
    const parentFlags = count('SELECT COUNT(*) AS n FROM parent_flags WHERE reviewed_at IS NULL');
    const premiumPayments = count("SELECT COUNT(*) AS n FROM payment_events WHERE type = 'payment.succeeded' AND received_at >= ?", sinceIso);

    const perMonth = (value: number) => (free > 0 ? Math.round(((value / free) * 30) / days) : null);
    return {
      days,
      members: { total, withEsim, unpaid: total - withEsim, premium, free },
      sponsors: {
        directViews,
        adNetworkViews,
        directRevenueCents: campaignRevenue,
        sponsoredWeeksJoined: weeksJoined,
        sponsoredWeeksActive: weeksActive,
        sponsoredWeekRevenueCents: weekRevenue,
        pollAnswers,
        pollRevenueCents: pollRevenue,
        revenuePerFreeMemberPerMonthCents: perMonth(campaignRevenue),
      },
      data: { mbGiven, mbPerFreeMemberPerMonth: perMonth(mbGiven) },
      premium: { share: withEsim > 0 ? premium / withEsim : null, paymentsReceived: premiumPayments },
      esim: { ordersPaid: esimPaid.n, revenueCents: esimPaid.cents, refundsDue },
      parentFlags,
    };
  }

  // -------------------------------------------------------------- support

  /** Find members by the eSIM's phone number (if the network gave one) or member id. */
  searchMembers(query: string) {
    const q = query.trim();
    if (!q) return [];
    const phone = normalizePhone(q);
    const v = this.deps.vault;
    // Phone numbers are matched by blind index: the database never holds them in clear.
    const rows = this.db
      .prepare(
        `SELECT id, msisdn_enc, created_at, sim_id FROM members
         WHERE deleted_at IS NULL AND (id = ? OR (? IS NOT NULL AND msisdn_idx = ?)) ORDER BY created_at DESC LIMIT 50`,
      )
      .all(q, phone, phone ? v.index('msisdn', phone) : null) as {
      id: string;
      msisdn_enc: string | null;
      created_at: string;
      sim_id: string | null;
    }[];
    return rows.map((r) => ({
      memberId: r.id,
      boltNumber: v.open('msisdn', r.msisdn_enc),
      hasEsim: r.sim_id !== null,
      createdAt: r.created_at,
    }));
  }

  memberDetail(memberId: string) {
    const status = this.deps.bolt.status(memberId);
    const orders = this.db
      .prepare('SELECT id, amount_cents, status, created_at, paid_at, refunded_at FROM esim_orders WHERE member_id = ? ORDER BY created_at DESC')
      .all(memberId);
    const events = this.db
      .prepare('SELECT type, detail, at FROM events WHERE member_id = ? ORDER BY id DESC LIMIT 100')
      .all(memberId) as { type: string; detail: string | null; at: string }[];
    const credits = this.db
      .prepare("SELECT source, COUNT(*) AS n, COALESCE(SUM(mb), 0) AS mb FROM credits WHERE member_id = ? AND outcome = 'credited' GROUP BY source")
      .all(memberId);
    // The eSIM's phone number, if the network gave one: for support only, the app doesn't show it.
    const row = this.db.prepare('SELECT msisdn_enc FROM members WHERE id = ?').get(memberId) as { msisdn_enc: string | null } | undefined;
    const esimNumber = this.deps.vault.open('msisdn', row?.msisdn_enc ?? null);
    return { status, esimNumber, orders, credits, events: events.map((e) => ({ ...e, detail: e.detail ? (JSON.parse(e.detail) as unknown) : null })) };
  }

  /**
   * Parents (one bank login each) who agreed for more children than PARENT_FLAG_CHILDREN, newest first. The bank
   * login is known to BOLT only as a blind index: `ref` is the start of it, to tell flags apart. The children's
   * member ids lead to their accounts.
   */
  parentFlags() {
    const rows = this.db
      .prepare('SELECT parent_check_idx, children, flagged_at, updated_at, reviewed_at, reviewed_by FROM parent_flags ORDER BY reviewed_at IS NOT NULL, updated_at DESC')
      .all() as { parent_check_idx: string; children: number; flagged_at: string; updated_at: string; reviewed_at: string | null; reviewed_by: string | null }[];
    return rows.map((r) => ({
      ref: r.parent_check_idx.slice(0, 12),
      children: r.children,
      flaggedAt: r.flagged_at,
      updatedAt: r.updated_at,
      reviewedAt: r.reviewed_at,
      reviewedBy: r.reviewed_by,
      memberIds: (
        this.db.prepare('SELECT id FROM members WHERE parent_check_idx = ? AND deleted_at IS NULL ORDER BY parent_consent_at').all(r.parent_check_idx) as { id: string }[]
      ).map((m) => m.id),
    }));
  }

  /** Staff looked at a flagged parent. A new child for the same parent flags them again. */
  reviewParentFlag(ref: string, staffName: string) {
    if (!/^[A-Za-z0-9_-]{12}$/.test(ref)) throw new BoltError('unknown_flag', 404, 'No such flag.');
    const changed = this.db
      .prepare("UPDATE parent_flags SET reviewed_at = ?, reviewed_by = ? WHERE substr(parent_check_idx, 1, 12) = ? AND reviewed_at IS NULL")
      .run(this.now().toISOString(), staffName, ref).changes;
    if (Number(changed) === 0) throw new BoltError('unknown_flag', 404, 'No such flag, or it was already reviewed.');
    return this.parentFlags();
  }

  refundsDue() {
    return this.db
      .prepare("SELECT id, member_id AS memberId, amount_cents AS amountCents, paid_at AS paidAt FROM esim_orders WHERE status = 'refund_due' ORDER BY paid_at")
      .all();
  }

  /** Refund a duplicate eSIM payment through the payment provider. */
  async refundOrder(orderId: string) {
    const order = this.db.prepare('SELECT * FROM esim_orders WHERE id = ?').get(orderId) as
      | { id: string; member_id: string; amount_cents: number; status: string; payment_ref: string | null }
      | undefined;
    if (!order) throw new BoltError('unknown_order', 404, 'Order not found.');
    if (order.status !== 'refund_due') throw new BoltError('not_refundable', 409, 'Only orders marked for a refund can be refunded here.');
    try {
      await this.deps.payments.refund({ orderId: order.id, paymentRef: order.payment_ref, amountCents: order.amount_cents });
    } catch (err) {
      throw new BoltError('refund_failed', 502, `The payment provider refused the refund: ${String(err)}`);
    }
    const at = this.now().toISOString();
    this.db.prepare("UPDATE esim_orders SET status = 'refunded', refunded_at = ? WHERE id = ?").run(at, order.id);
    this.db
      .prepare('INSERT INTO events (member_id, type, detail, at) VALUES (?, ?, ?, ?)')
      .run(order.member_id, 'order.refunded', JSON.stringify({ orderId: order.id }), at);
    return { orderId: order.id, status: 'refunded' };
  }

  private now(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }
}
