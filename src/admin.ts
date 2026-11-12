import type { DatabaseSync } from 'node:sqlite';
import { BoltError, toCampaign, type Bolt, type CampaignInput, type CampaignRow } from './bolt.js';
import type { Config } from './config.js';
import { campaignState, revenueCents, type CampaignState } from './core/campaigns.js';
import { normalizePhone } from './core/phone.js';
import { premiumEndsAt, type SubscriptionStatus } from './core/subscription.js';
import type { PaymentProvider } from './gateways/payments.js';
import type { Vault } from './vault.js';

/**
 * Tools for BOLT staff: campaigns and sponsor reports, the pilot dashboard,
 * and member support. Reports are aggregates by day and age band; they never
 * show who watched what.
 */
export interface AdminDeps {
  db: DatabaseSync;
  config: Config;
  bolt: Bolt;
  payments: PaymentProvider;
  vault: Vault;
  now?: () => Date;
}

export interface CampaignSummary {
  id: string;
  sponsor: string;
  category: string;
  minAge: number;
  durationSec: number;
  creativeUrl: string;
  cpmCents: number;
  startsAt: string | null;
  endsAt: string | null;
  maxViews: number | null;
  active: boolean;
  state: CampaignState;
  started: number;
  finished: number;
  revenueCents: number;
}

export interface ReportRow {
  day: string;
  ageBand: string;
  started: number;
  finished: number;
  mbGiven: number;
  revenueCents: number;
}

export type CampaignPatch = Partial<Omit<CampaignInput, 'id'>> & { active?: boolean };

const DAY_MS = 86_400_000;

export class Admin {
  private readonly db: DatabaseSync;

  constructor(private readonly deps: AdminDeps) {
    this.db = deps.db;
  }

  // -------------------------------------------------------------- campaigns

  listCampaigns(): CampaignSummary[] {
    const rows = this.db.prepare('SELECT * FROM campaigns ORDER BY id').all() as unknown as CampaignRow[];
    const counts = new Map(
      (
        this.db
          .prepare('SELECT campaign_id, COUNT(*) AS started, COUNT(completed_at) AS finished FROM views GROUP BY campaign_id')
          .all() as { campaign_id: string; started: number; finished: number }[]
      ).map((r) => [r.campaign_id, r]),
    );
    return rows.map((row) => {
      const c = toCampaign(row);
      const n = counts.get(c.id);
      const finished = n?.finished ?? 0;
      return {
        id: c.id,
        sponsor: c.sponsor,
        category: c.category,
        minAge: c.minAge,
        durationSec: c.durationSec,
        creativeUrl: c.creativeUrl,
        cpmCents: c.cpmCents,
        startsAt: c.startsAt,
        endsAt: c.endsAt,
        maxViews: c.maxViews,
        active: c.active,
        state: campaignState(c, finished, this.now()),
        started: n?.started ?? 0,
        finished,
        revenueCents: revenueCents(finished, c.cpmCents),
      };
    });
  }

  createCampaign(input: CampaignInput) {
    this.checkDates(input.startsAt ?? null, input.endsAt ?? null);
    return this.deps.bolt.addCampaign(input);
  }

  updateCampaign(id: string, patch: CampaignPatch) {
    const current = this.db.prepare('SELECT * FROM campaigns WHERE id = ?').get(id) as CampaignRow | undefined;
    if (!current) throw new BoltError('unknown_campaign', 404, 'Campaign not found.');
    const next = {
      sponsor: patch.sponsor ?? current.sponsor,
      creative_url: patch.creativeUrl ?? current.creative_url,
      duration_sec: patch.durationSec ?? current.duration_sec,
      category: (patch.category ?? current.category).toLowerCase(),
      min_age: patch.minAge ?? current.min_age,
      cpm_cents: patch.cpmCents ?? current.cpm_cents,
      starts_at: patch.startsAt !== undefined ? patch.startsAt : current.starts_at,
      ends_at: patch.endsAt !== undefined ? patch.endsAt : current.ends_at,
      max_views: patch.maxViews !== undefined ? patch.maxViews : current.max_views,
      active: patch.active !== undefined ? (patch.active ? 1 : 0) : current.active,
    };
    this.checkDates(next.starts_at, next.ends_at);
    this.db
      .prepare(
        `UPDATE campaigns SET sponsor = ?, creative_url = ?, duration_sec = ?, category = ?, min_age = ?, cpm_cents = ?,
           starts_at = ?, ends_at = ?, max_views = ?, active = ? WHERE id = ?`,
      )
      .run(
        next.sponsor,
        next.creative_url,
        next.duration_sec,
        next.category,
        next.min_age,
        next.cpm_cents,
        next.starts_at,
        next.ends_at,
        next.max_views,
        next.active,
        id,
      );
    const summary = this.listCampaigns().find((c) => c.id === id);
    if (!summary) throw new BoltError('unknown_campaign', 404, 'Campaign not found.');
    return summary;
  }

  /** Started and finished views per day and age band, with the data given and what the sponsor owes. */
  campaignReport(id: string, from?: string, to?: string) {
    const campaign = this.listCampaigns().find((c) => c.id === id);
    if (!campaign) throw new BoltError('unknown_campaign', 404, 'Campaign not found.');
    const lo = from ?? '0000-01-01';
    const hi = to ?? '9999-12-31';

    const started = this.db
      .prepare(
        `SELECT started_day AS day, age_band, COUNT(*) AS n FROM views
         WHERE campaign_id = ? AND started_day BETWEEN ? AND ? GROUP BY started_day, age_band`,
      )
      .all(id, lo, hi) as { day: string; age_band: string; n: number }[];
    const finished = this.db
      .prepare(
        `SELECT v.completed_day AS day, v.age_band, COUNT(*) AS n, COALESCE(SUM(c.mb), 0) AS mb
         FROM views v LEFT JOIN credits c ON c.transaction_id = 'view:' || v.id
         WHERE v.campaign_id = ? AND v.completed_day BETWEEN ? AND ? GROUP BY v.completed_day, v.age_band`,
      )
      .all(id, lo, hi) as { day: string; age_band: string; n: number; mb: number }[];

    const rows = new Map<string, ReportRow>();
    const row = (day: string, band: string) => {
      const key = `${day}|${band}`;
      let r = rows.get(key);
      if (!r) rows.set(key, (r = { day, ageBand: band, started: 0, finished: 0, mbGiven: 0, revenueCents: 0 }));
      return r;
    };
    for (const s of started) row(s.day, s.age_band).started = s.n;
    for (const f of finished) {
      const r = row(f.day, f.age_band);
      r.finished = f.n;
      r.mbGiven = f.mb;
      r.revenueCents = revenueCents(f.n, campaign.cpmCents);
    }
    const list = [...rows.values()].sort((a, b) => a.day.localeCompare(b.day) || a.ageBand.localeCompare(b.ageBand));
    const totalFinished = list.reduce((n, r) => n + r.finished, 0);
    return {
      campaign,
      from: from ?? null,
      to: to ?? null,
      rows: list,
      totals: {
        started: list.reduce((n, r) => n + r.started, 0),
        finished: totalFinished,
        mbGiven: list.reduce((n, r) => n + r.mbGiven, 0),
        // From the total, so rounding per row doesn't add up to a different invoice.
        revenueCents: revenueCents(totalFinished, campaign.cpmCents),
      },
    };
  }

  campaignReportCsv(id: string, from?: string, to?: string): string {
    const r = this.campaignReport(id, from, to);
    const euros = (cents: number) => (cents / 100).toFixed(2);
    const lines = [
      'day,age_band,started_views,finished_views,mb_given,amount_eur',
      ...r.rows.map((x) => [x.day, x.ageBand, x.started, x.finished, x.mbGiven, euros(x.revenueCents)].join(',')),
      ['total', '', r.totals.started, r.totals.finished, r.totals.mbGiven, euros(r.totals.revenueCents)].join(','),
    ];
    return `${lines.join('\n')}\n`;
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

    const campaignRevenue = (
      this.db
        .prepare(
          `SELECT c.cpm_cents AS cpm, COUNT(*) AS n FROM views v JOIN campaigns c ON c.id = v.campaign_id
           WHERE v.completed_at >= ? GROUP BY c.id`,
        )
        .all(sinceIso) as { cpm: number; n: number }[]
    ).reduce((sum, r) => sum + revenueCents(r.n, r.cpm), 0);
    const directViews = count('SELECT COUNT(*) AS n FROM views WHERE completed_at >= ?', sinceIso);
    const adNetworkViews = count("SELECT COUNT(*) AS n FROM credits WHERE source = 'admob' AND outcome = 'credited' AND created_at >= ?", sinceIso);
    const mbGiven = count("SELECT COALESCE(SUM(mb), 0) AS n FROM credits WHERE outcome = 'credited' AND created_at >= ?", sinceIso);

    const esimPaid = this.db
      .prepare("SELECT COUNT(*) AS n, COALESCE(SUM(amount_cents), 0) AS cents FROM esim_orders WHERE status = 'paid' AND paid_at >= ?")
      .get(sinceIso) as { n: number; cents: number };
    const refundsDue = count("SELECT COUNT(*) AS n FROM esim_orders WHERE status = 'refund_due'");
    const premiumPayments = count("SELECT COUNT(*) AS n FROM payment_events WHERE type = 'payment.succeeded' AND received_at >= ?", sinceIso);

    const perMonth = (value: number) => (free > 0 ? Math.round(((value / free) * 30) / days) : null);
    return {
      days,
      members: { total, withEsim, unpaid: total - withEsim, premium, free },
      sponsors: {
        directViews,
        adNetworkViews,
        directRevenueCents: campaignRevenue,
        revenuePerFreeMemberPerMonthCents: perMonth(campaignRevenue),
      },
      data: { mbGiven, mbPerFreeMemberPerMonth: perMonth(mbGiven) },
      premium: { share: withEsim > 0 ? premium / withEsim : null, paymentsReceived: premiumPayments },
      esim: { ordersPaid: esimPaid.n, revenueCents: esimPaid.cents, refundsDue },
    };
  }

  // -------------------------------------------------------------- support

  /** Find members by BOLT number, recovery number or member id. */
  searchMembers(query: string) {
    const q = query.trim();
    if (!q) return [];
    const phone = normalizePhone(q);
    const v = this.deps.vault;
    // Phone numbers are matched by blind index: the database never holds them in clear.
    const rows = this.db
      .prepare(
        `SELECT id, msisdn_enc, recovery_enc, created_at, sim_id FROM members
         WHERE deleted_at IS NULL AND (id = ? OR (? IS NOT NULL AND (msisdn_idx = ? OR recovery_idx = ?))) ORDER BY created_at DESC LIMIT 50`,
      )
      .all(q, phone, v.index('msisdn', phone), v.index('recovery_phone', phone)) as {
      id: string;
      msisdn_enc: string | null;
      recovery_enc: string | null;
      created_at: string;
      sim_id: string | null;
    }[];
    return rows.map((r) => ({
      memberId: r.id,
      boltNumber: v.open('msisdn', r.msisdn_enc),
      recoveryPhone: v.open('recovery_phone', r.recovery_enc),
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
    return { status, orders, credits, events: events.map((e) => ({ ...e, detail: e.detail ? (JSON.parse(e.detail) as unknown) : null })) };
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

  private checkDates(startsAt: string | null, endsAt: string | null) {
    for (const d of [startsAt, endsAt]) {
      if (d !== null && Number.isNaN(Date.parse(d))) throw new BoltError('invalid_date', 400, `Not a valid date: ${d}`);
    }
    if (startsAt && endsAt && Date.parse(endsAt) <= Date.parse(startsAt)) {
      throw new BoltError('invalid_dates', 400, 'The end date must be after the start date.');
    }
  }

  private now(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }
}
