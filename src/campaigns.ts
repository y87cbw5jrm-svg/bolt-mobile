import type { DatabaseSync } from 'node:sqlite';
import { BoltError, toCampaign, type Bolt, type CampaignInput, type CampaignRow } from './bolt.js';
import {
  campaignRevenueCents,
  campaignState,
  MIN_GROUP_SIZE,
  type CampaignState,
  type Gender,
} from './core/campaigns.js';
import { hashToken, newId, newToken } from './core/tokens.js';

/**
 * Campaigns, their reports, and sponsor logins. Used by the staff console
 * and by the sponsor portal, so both see exactly the same numbers.
 *
 * Everything a sponsor can reach is built here from campaign_stats, which
 * only holds counts per campaign, day, age group, gender and country. Groups
 * with fewer than MIN_GROUP_SIZE finished views are folded together, so a
 * small group can't point at one person.
 *
 * For a sponsored month, a "finished view" is a member who joined: they
 * watched the brand's message once and their month started. The sponsor pays
 * per member, so the same counts and the same folding apply.
 */

export interface CampaignSummary {
  id: string;
  sponsor: string;
  sponsorAccountId: string | null;
  category: string;
  creativeUrl: string;
  durationSec: number;
  targeting: { minAge: number; maxAge: number | null; countries: string[] | null; genders: Gender[] | null };
  /** 'views': paid per 1,000 finished messages. 'month': a sponsored month, paid per member who joins. */
  kind: 'views' | 'month';
  cpmCents: number;
  /** Sponsored month: data per member (MB) and price per member (cents). */
  monthMb: number | null;
  monthPriceCents: number | null;
  startsAt: string | null;
  endsAt: string | null;
  maxViews: number | null;
  active: boolean;
  state: CampaignState;
  started: number;
  finished: number;
  revenueCents: number;
}

export interface GroupRow {
  ageBand: string;
  gender: string;
  country: string;
  finished: number;
  mbGiven: number;
  revenueCents: number;
}

export interface DayRow {
  day: string;
  started: number;
  finished: number;
  revenueCents: number;
}

export interface CampaignReport {
  campaign: CampaignSummary;
  from: string | null;
  to: string | null;
  minGroupSize: number;
  /** Totals per day, without any breakdown by person. */
  days: DayRow[];
  /** Age group × gender × country, only for groups with at least minGroupSize finished views. */
  groups: GroupRow[];
  /** Everything in smaller groups, added together. */
  otherGroups: { groups: number; finished: number; mbGiven: number; revenueCents: number };
  totals: { started: number; finished: number; mbGiven: number; revenueCents: number };
}

export type CampaignPatch = Partial<Omit<CampaignInput, 'id'>> & { active?: boolean };

export class Campaigns {
  constructor(private readonly deps: { db: DatabaseSync; bolt: Bolt; now?: () => Date }) {}

  private get db() {
    return this.deps.db;
  }

  // -------------------------------------------------------------- campaigns

  list(filter: { sponsorAccountId?: string } = {}): CampaignSummary[] {
    const rows = (
      filter.sponsorAccountId
        ? this.db.prepare('SELECT * FROM campaigns WHERE sponsor_account_id = ? ORDER BY id').all(filter.sponsorAccountId)
        : this.db.prepare('SELECT * FROM campaigns ORDER BY id').all()
    ) as unknown as CampaignRow[];
    const counts = new Map(
      (
        this.db
          .prepare('SELECT campaign_id, SUM(started) AS started, SUM(finished) AS finished FROM campaign_stats GROUP BY campaign_id')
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
        sponsorAccountId: c.sponsorAccountId,
        category: c.category,
        creativeUrl: c.creativeUrl,
        durationSec: c.durationSec,
        targeting: { minAge: c.minAge, maxAge: c.maxAge, countries: c.countries, genders: c.genders },
        kind: c.kind,
        cpmCents: c.cpmCents,
        monthMb: c.monthMb,
        monthPriceCents: c.monthPriceCents,
        startsAt: c.startsAt,
        endsAt: c.endsAt,
        maxViews: c.maxViews,
        active: c.active,
        state: campaignState(c, finished, this.now()),
        started: n?.started ?? 0,
        finished,
        revenueCents: campaignRevenueCents(c, finished),
      };
    });
  }

  get(id: string, filter: { sponsorAccountId?: string } = {}): CampaignSummary {
    const c = this.list(filter).find((x) => x.id === id);
    // A sponsor asking for someone else's campaign gets the same answer as for one that doesn't exist.
    if (!c) throw new BoltError('unknown_campaign', 404, 'Campaign not found.');
    return c;
  }

  create(input: CampaignInput) {
    this.checkInput(input.startsAt ?? null, input.endsAt ?? null, input.minAge ?? 0, input.maxAge ?? null, input.sponsorAccountId ?? null);
    this.checkMonth(input.kind ?? 'views', input.monthMb ?? null, input.monthPriceCents ?? null);
    this.checkPrice(input.kind ?? 'views', input.cpmCents ?? 0, input.monthMb ?? null, input.monthPriceCents ?? null);
    return this.deps.bolt.addCampaign(input);
  }

  update(id: string, patch: CampaignPatch) {
    const current = this.db.prepare('SELECT * FROM campaigns WHERE id = ?').get(id) as unknown as CampaignRow | undefined;
    if (!current) throw new BoltError('unknown_campaign', 404, 'Campaign not found.');
    // The kind is fixed: switching would change what members were promised and what the sponsor was billed for.
    if (patch.kind !== undefined && patch.kind !== current.kind) {
      throw new BoltError('kind_fixed', 400, 'A campaign cannot change between messages and sponsored months. Create a new one.');
    }
    const pick = <T>(value: T | undefined, fallback: T): T => (value !== undefined ? value : fallback);
    const next = {
      sponsor: pick(patch.sponsor, current.sponsor),
      creative_url: pick(patch.creativeUrl, current.creative_url),
      duration_sec: pick(patch.durationSec, current.duration_sec),
      category: pick(patch.category, current.category).toLowerCase(),
      min_age: pick(patch.minAge, current.min_age),
      max_age: pick(patch.maxAge, current.max_age),
      cpm_cents: pick(patch.cpmCents, current.cpm_cents),
      starts_at: pick(patch.startsAt, current.starts_at),
      ends_at: pick(patch.endsAt, current.ends_at),
      max_views: pick(patch.maxViews, current.max_views),
      target_countries:
        patch.countries !== undefined ? (patch.countries?.length ? JSON.stringify(patch.countries.map((c) => c.toUpperCase())) : null) : current.target_countries,
      target_genders: patch.genders !== undefined ? (patch.genders?.length ? JSON.stringify(patch.genders) : null) : current.target_genders,
      sponsor_account_id: pick(patch.sponsorAccountId, current.sponsor_account_id),
      active: patch.active !== undefined ? (patch.active ? 1 : 0) : current.active,
      month_mb: current.kind === 'month' ? pick(patch.monthMb, current.month_mb) : null,
      month_price_cents: current.kind === 'month' ? pick(patch.monthPriceCents, current.month_price_cents) : null,
    };
    this.checkInput(next.starts_at, next.ends_at, next.min_age, next.max_age, next.sponsor_account_id);
    this.checkMonth(current.kind, next.month_mb, next.month_price_cents);
    // A price change has to pay for the data. Pausing, dates or targeting never fail on price: if costs
    // went up since, the campaign just gives less data per message.
    if (patch.cpmCents !== undefined || patch.monthMb !== undefined || patch.monthPriceCents !== undefined) {
      this.checkPrice(current.kind, next.cpm_cents, next.month_mb, next.month_price_cents);
    }
    this.db
      .prepare(
        `UPDATE campaigns SET sponsor = ?, creative_url = ?, duration_sec = ?, category = ?, min_age = ?, max_age = ?, cpm_cents = ?,
           starts_at = ?, ends_at = ?, max_views = ?, target_countries = ?, target_genders = ?, sponsor_account_id = ?, active = ?,
           month_mb = ?, month_price_cents = ? WHERE id = ?`,
      )
      .run(
        next.sponsor,
        next.creative_url,
        next.duration_sec,
        next.category,
        next.min_age,
        next.max_age,
        next.cpm_cents,
        next.starts_at,
        next.ends_at,
        next.max_views,
        next.target_countries,
        next.target_genders,
        next.sponsor_account_id,
        next.active,
        next.month_mb,
        next.month_price_cents,
        id,
      );
    return this.get(id);
  }

  // ----------------------------------------------------------------- report

  report(id: string, opts: { from?: string; to?: string; sponsorAccountId?: string } = {}): CampaignReport {
    const campaign = this.get(id, { sponsorAccountId: opts.sponsorAccountId });
    const lo = opts.from ?? '0000-01-01';
    const hi = opts.to ?? '9999-12-31';
    const revenue = (finished: number) => campaignRevenueCents(campaign, finished);

    const days = (
      this.db
        .prepare(
          `SELECT day, SUM(started) AS started, SUM(finished) AS finished FROM campaign_stats
           WHERE campaign_id = ? AND day BETWEEN ? AND ? GROUP BY day ORDER BY day`,
        )
        .all(id, lo, hi) as { day: string; started: number; finished: number }[]
    ).map((d) => ({ day: d.day, started: d.started, finished: d.finished, revenueCents: revenue(d.finished) }));

    const all = this.db
      .prepare(
        `SELECT age_band, gender, country, SUM(finished) AS finished, SUM(mb_given) AS mb FROM campaign_stats
         WHERE campaign_id = ? AND day BETWEEN ? AND ? GROUP BY age_band, gender, country HAVING SUM(finished) > 0
         ORDER BY age_band, gender, country`,
      )
      .all(id, lo, hi) as { age_band: string; gender: string; country: string; finished: number; mb: number }[];

    const groups: GroupRow[] = [];
    const otherGroups = { groups: 0, finished: 0, mbGiven: 0, revenueCents: 0 };
    for (const g of all) {
      if (g.finished >= MIN_GROUP_SIZE) {
        groups.push({ ageBand: g.age_band, gender: g.gender, country: g.country, finished: g.finished, mbGiven: g.mb, revenueCents: revenue(g.finished) });
      } else {
        otherGroups.groups++;
        otherGroups.finished += g.finished;
        otherGroups.mbGiven += g.mb;
      }
    }
    otherGroups.revenueCents = revenue(otherGroups.finished);

    const finished = days.reduce((n, d) => n + d.finished, 0);
    return {
      campaign,
      from: opts.from ?? null,
      to: opts.to ?? null,
      minGroupSize: MIN_GROUP_SIZE,
      days,
      groups,
      otherGroups,
      totals: {
        started: days.reduce((n, d) => n + d.started, 0),
        finished,
        mbGiven: all.reduce((n, g) => n + g.mb, 0),
        // From the total, so rounding per row doesn't add up to a different invoice.
        revenueCents: revenue(finished),
      },
    };
  }

  reportCsv(id: string, opts: { from?: string; to?: string; sponsorAccountId?: string } = {}): string {
    const r = this.report(id, opts);
    const euros = (cents: number) => (cents / 100).toFixed(2);
    const counted = r.campaign.kind === 'month' ? 'members_joined' : 'finished_views';
    const lines = [
      `age_band,gender,country,${counted},mb_given,amount_eur`,
      ...r.groups.map((g) => [g.ageBand, g.gender, g.country, g.finished, g.mbGiven, euros(g.revenueCents)].join(',')),
      [`other groups (fewer than ${r.minGroupSize} ${r.campaign.kind === 'month' ? 'members' : 'views'} each)`, '', '', r.otherGroups.finished, r.otherGroups.mbGiven, euros(r.otherGroups.revenueCents)].join(','),
      ['total', '', '', r.totals.finished, r.totals.mbGiven, euros(r.totals.revenueCents)].join(','),
    ];
    return `${lines.join('\n')}\n`;
  }

  // -------------------------------------------------------- sponsor logins

  /** Create a sponsor login. The token is shown once and only its hash is kept. */
  createSponsorAccount(name: string) {
    const id = newId('spa');
    const token = `spn_${newToken()}`;
    this.db
      .prepare('INSERT INTO sponsor_accounts (id, name, token_hash, created_at) VALUES (?, ?, ?, ?)')
      .run(id, name.trim(), hashToken(token), this.now().toISOString());
    return { id, name: name.trim(), token };
  }

  listSponsorAccounts() {
    return (
      this.db
        .prepare(
          `SELECT a.id, a.name, a.created_at, a.disabled_at, COUNT(c.id) AS campaigns FROM sponsor_accounts a
           LEFT JOIN campaigns c ON c.sponsor_account_id = a.id GROUP BY a.id ORDER BY a.name`,
        )
        .all() as { id: string; name: string; created_at: string; disabled_at: string | null; campaigns: number }[]
    ).map((a) => ({ id: a.id, name: a.name, createdAt: a.created_at, disabled: a.disabled_at !== null, campaigns: a.campaigns }));
  }

  disableSponsorAccount(id: string) {
    const changed = this.db.prepare('UPDATE sponsor_accounts SET disabled_at = ? WHERE id = ? AND disabled_at IS NULL').run(this.now().toISOString(), id);
    if (Number(changed.changes) !== 1) throw new BoltError('unknown_sponsor', 404, 'Sponsor login not found or already disabled.');
    return { id, disabled: true };
  }

  authenticateSponsor(token: string): { id: string; name: string } | null {
    const row = this.db.prepare('SELECT id, name FROM sponsor_accounts WHERE token_hash = ? AND disabled_at IS NULL').get(hashToken(token)) as
      | { id: string; name: string }
      | undefined;
    return row ?? null;
  }

  private checkInput(startsAt: string | null, endsAt: string | null, minAge: number, maxAge: number | null, sponsorAccountId: string | null) {
    for (const d of [startsAt, endsAt]) {
      if (d !== null && Number.isNaN(Date.parse(d))) throw new BoltError('invalid_date', 400, `Not a valid date: ${d}`);
    }
    if (startsAt && endsAt && Date.parse(endsAt) <= Date.parse(startsAt)) {
      throw new BoltError('invalid_dates', 400, 'The end date must be after the start date.');
    }
    if (maxAge !== null && maxAge < minAge) throw new BoltError('invalid_ages', 400, 'The maximum age must be at least the minimum age.');
    if (sponsorAccountId && !this.db.prepare('SELECT 1 FROM sponsor_accounts WHERE id = ?').get(sponsorAccountId)) {
      throw new BoltError('unknown_sponsor', 400, 'That sponsor login does not exist.');
    }
  }

  /** The free plan pays for itself: a campaign's price has to pay for the data it gives. */
  private checkPrice(kind: 'views' | 'month', cpmCents: number, monthMb: number | null, monthPriceCents: number | null) {
    const plan = this.deps.bolt.freePlan;
    const euros = (cents: number) => `€${(cents / 100).toFixed(2)}`;
    if (kind === 'views') {
      const min = plan.checkCpm(cpmCents);
      if (min !== null) {
        throw new BoltError(
          'price_too_low',
          400,
          `That price doesn't pay for ${plan.minimumPrices().minMbPerMessage} MB per message. It has to be at least ${euros(min)} per 1,000 views.`,
        );
      }
      return;
    }
    const min = plan.checkMonth(monthMb ?? 0, monthPriceCents ?? 0);
    if (min !== null) {
      throw new BoltError('price_too_low', 400, `That price doesn't pay for the month's data. It has to be at least ${euros(min)} per member.`);
    }
  }

  private checkMonth(kind: 'views' | 'month', monthMb: number | null, monthPriceCents: number | null) {
    if (kind !== 'month') return;
    if (monthMb === null || !Number.isInteger(monthMb) || monthMb < 100) {
      throw new BoltError('invalid_month', 400, 'A sponsored month needs data per member: at least 100 MB.');
    }
    if (monthPriceCents === null || !Number.isInteger(monthPriceCents) || monthPriceCents < 1) {
      throw new BoltError('invalid_month', 400, 'A sponsored month needs a price per member.');
    }
  }

  private now(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }
}
