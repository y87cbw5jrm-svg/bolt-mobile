import type { DatabaseSync } from 'node:sqlite';
import { BoltError, toCampaign, type Bolt, type CampaignInput, type CampaignRow } from './bolt.js';
import {
  campaignRevenueCents,
  campaignState,
  categoryMinAge,
  categoryProblem,
  cleanQuestion,
  groupsToShow,
  MIN_GROUP_SIZE,
  pollMinSeconds,
  pollProblem,
  type CampaignKind,
  type CampaignState,
  type Gender,
  type PollQuestion,
} from './core/campaigns.js';
import { hashToken, newId, newToken } from './core/tokens.js';
import { checkBanner } from './core/banner.js';
import { checkVideo } from './core/video.js';
import { VideoFetchError, type VideoFetcher } from './gateways/video-fetch.js';

/**
 * Campaigns, their reports, and sponsor logins. Used by the staff console
 * and by the sponsor portal, so both see exactly the same numbers.
 *
 * Everything a sponsor can reach is built here from campaign_stats, which
 * only holds counts per campaign, day, age group, gender and country. Groups
 * with fewer than MIN_GROUP_SIZE finished views are folded together, so a
 * small group can't point at one person.
 *
 * For a sponsored week, a "finished view" is a member who joined: they
 * watched the brand's message once and their week started. The sponsor pays
 * per member, so the same counts and the same folding apply.
 */

/** A sponsored week's banner, as the app and the consoles get it. `path` is on BOLT's own server. */
export interface BannerSummary {
  path: string;
  width: number;
  height: number;
  text: string | null;
}

/**
 * Store (or replace) a sponsored week's banner after checking it. Used by the staff console and the example data.
 */
export function storeBanner(db: DatabaseSync, campaignId: string, data: Buffer, text: string | null, now: Date): BannerSummary {
  const checked = checkBanner(data, text);
  if (!checked.ok) throw new BoltError('invalid_banner', 400, checked.problem);
  const { contentType, width, height, hash } = checked.image;
  db.prepare(
    `INSERT INTO campaign_banners (campaign_id, content_type, data, width, height, hash, text, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(campaign_id) DO UPDATE SET content_type = excluded.content_type, data = excluded.data, width = excluded.width,
       height = excluded.height, hash = excluded.hash, text = excluded.text, updated_at = excluded.updated_at`,
  ).run(campaignId, contentType, data, width, height, hash, text, now.toISOString());
  return { path: bannerPath(campaignId, hash), width, height, text };
}

export const bannerPath = (campaignId: string, hash: string) => `/banners/${encodeURIComponent(campaignId)}/${hash}`;

/** BOLT's own copy of a campaign's video, as the console gets it. `path` is on BOLT's own server. */
export interface VideoSummary {
  path: string;
  sizeBytes: number;
  /** Downloaded from the campaign's video link, or uploaded by staff. */
  source: 'link' | 'upload';
  storedAt: string;
}

export const videoPath = (campaignId: string, hash: string) => `/videos/${encodeURIComponent(campaignId)}/${hash}`;

/** Store (or replace) BOLT's own copy of a campaign's video after checking it. `source` is the link, or 'upload'. */
export function storeVideo(db: DatabaseSync, campaignId: string, data: Buffer, source: string, now: Date): VideoSummary {
  const checked = checkVideo(data);
  if (!checked.ok) throw new BoltError('invalid_video', 400, checked.problem);
  db.prepare(
    `INSERT INTO campaign_videos (campaign_id, content_type, data, hash, source_url, stored_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(campaign_id) DO UPDATE SET content_type = excluded.content_type, data = excluded.data, hash = excluded.hash,
       source_url = excluded.source_url, stored_at = excluded.stored_at`,
  ).run(campaignId, checked.contentType, data, checked.hash, source, now.toISOString());
  return { path: videoPath(campaignId, checked.hash), sizeBytes: data.length, source: source === 'upload' ? 'upload' : 'link', storedAt: now.toISOString() };
}

export interface CampaignSummary {
  id: string;
  sponsor: string;
  sponsorAccountId: string | null;
  category: string;
  /** Sponsored weeks: the ad that stays on the member's home screen for the week, if there is one. */
  banner: BannerSummary | null;
  /** Messages and sponsored weeks: BOLT's own copy of the video. Without one the campaign isn't shown. */
  video: VideoSummary | null;
  creativeUrl: string;
  durationSec: number;
  targeting: { minAge: number; maxAge: number | null; countries: string[] | null; genders: Gender[] | null };
  /** 'views': paid per 1,000 finished messages. 'week': a sponsored week, paid per member who joins. 'poll': paid per answer. */
  kind: CampaignKind;
  cpmCents: number;
  /** Sponsored week: data per member (MB) and price per member (cents). */
  weekMb: number | null;
  weekPriceCents: number | null;
  /** Poll: price per completed answer (cents) and the questions. */
  pollPriceCents: number | null;
  pollQuestions: PollQuestion[] | null;
  startsAt: string | null;
  endsAt: string | null;
  maxViews: number | null;
  active: boolean;
  state: CampaignState;
  started: number;
  finished: number;
  revenueCents: number;
  /** What the sponsor has paid, and still owes. At UNPAID_CAMPAIGN_LIMIT_CENTS owed the campaign waits for payment. */
  paidCents: number;
  owedCents: number;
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
  /** Poll answers, for polls only. */
  poll?: PollResults;
}

/**
 * What a poll's sponsor learns: totals per choice, overall and per age group, gender and country.
 * Only once the poll has closed (so results can't be compared day by day to single someone out),
 * only with at least MIN_GROUP_SIZE answers, and with small groups folded so the fold is either
 * empty or at least MIN_GROUP_SIZE too. Answers to different questions are never linked.
 */
export interface PollResults {
  available: boolean;
  /** Why the answers aren't shown yet: 'open' until the poll closes, 'too_few' under MIN_GROUP_SIZE answers. */
  reason: 'open' | 'too_few' | null;
  responses: number;
  questions: {
    text: string;
    options: string[];
    /** Answers per choice, everyone together. null while not available. */
    totals: number[] | null;
    groups: { ageBand: string; gender: string; country: string; responses: number; counts: number[] }[];
    otherGroups: { groups: number; responses: number; counts: number[] } | null;
  }[];
}

export type CampaignPatch = Partial<Omit<CampaignInput, 'id'>> & { active?: boolean };

interface KindFields {
  cpmCents: number;
  weekMb: number | null;
  weekPriceCents: number | null;
  pollPriceCents: number | null;
  pollQuestions: PollQuestion[] | null;
}

export class Campaigns {
  constructor(
    private readonly deps: {
      db: DatabaseSync;
      bolt: Bolt;
      /** Downloads a sponsor's video once, so BOLT can serve its own copy (gateways/video-fetch.ts). */
      fetchVideo?: VideoFetcher;
      now?: () => Date;
    },
  ) {}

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
    const paid = this.deps.bolt.campaignPaidCents();
    const banners = new Map(
      (this.db.prepare('SELECT campaign_id, width, height, hash, text FROM campaign_banners').all() as { campaign_id: string; width: number; height: number; hash: string; text: string | null }[]).map(
        (b) => [b.campaign_id, { path: bannerPath(b.campaign_id, b.hash), width: b.width, height: b.height, text: b.text }],
      ),
    );
    const videos = new Map(
      (
        this.db.prepare('SELECT campaign_id, hash, length(data) AS size, source_url, stored_at FROM campaign_videos').all() as {
          campaign_id: string;
          hash: string;
          size: number;
          source_url: string;
          stored_at: string;
        }[]
      ).map((v) => [
        v.campaign_id,
        { path: videoPath(v.campaign_id, v.hash), sizeBytes: v.size, source: v.source_url === 'upload' ? ('upload' as const) : ('link' as const), storedAt: v.stored_at },
      ]),
    );
    return rows.map((row) => {
      const c = toCampaign(row);
      const n = counts.get(c.id);
      const finished = n?.finished ?? 0;
      const unpaid = this.deps.bolt.campaignUnpaid(c, finished, paid);
      return {
        id: c.id,
        sponsor: c.sponsor,
        sponsorAccountId: c.sponsorAccountId,
        category: c.category,
        banner: banners.get(c.id) ?? null,
        video: videos.get(c.id) ?? null,
        creativeUrl: c.creativeUrl,
        durationSec: c.durationSec,
        targeting: { minAge: c.minAge, maxAge: c.maxAge, countries: c.countries, genders: c.genders },
        kind: c.kind,
        cpmCents: c.cpmCents,
        weekMb: c.weekMb,
        weekPriceCents: c.weekPriceCents,
        pollPriceCents: c.pollPriceCents,
        pollQuestions: c.pollQuestions,
        startsAt: c.startsAt,
        endsAt: c.endsAt,
        maxViews: c.maxViews,
        active: c.active,
        state: campaignState(c, finished, this.now(), unpaid),
        started: n?.started ?? 0,
        finished,
        revenueCents: campaignRevenueCents(c, finished),
        paidCents: unpaid.paidCents,
        owedCents: unpaid.owedCents,
      };
    });
  }

  /** A sponsored week's banner: the sponsor's ad on the member's home screen for the week. Replaces any earlier one. */
  setBanner(id: string, input: { dataBase64: string; text: string | null }): BannerSummary {
    const c = this.get(id);
    if (c.kind !== 'week') throw new BoltError('not_a_week', 409, 'Only a sponsored week has a banner.');
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(input.dataBase64)) throw new BoltError('invalid_banner', 400, 'The banner must be sent as base64.');
    const text = input.text?.trim() || null;
    return storeBanner(this.db, id, Buffer.from(input.dataBase64, 'base64'), text, this.now());
  }

  removeBanner(id: string) {
    this.get(id);
    this.db.prepare('DELETE FROM campaign_banners WHERE campaign_id = ?').run(id);
  }

  /** The banner's image, for BOLT to serve. Only for the current version (`hash`): an old link finds nothing. */
  bannerImage(id: string, hash: string): { contentType: string; data: Buffer } | null {
    const row = this.db.prepare('SELECT content_type, data FROM campaign_banners WHERE campaign_id = ? AND hash = ?').get(id, hash) as
      | { content_type: string; data: Uint8Array }
      | undefined;
    return row ? { contentType: row.content_type, data: Buffer.from(row.data) } : null;
  }

  get(id: string, filter: { sponsorAccountId?: string } = {}): CampaignSummary {
    const c = this.list(filter).find((x) => x.id === id);
    // A sponsor asking for someone else's campaign gets the same answer as for one that doesn't exist.
    if (!c) throw new BoltError('unknown_campaign', 404, 'Campaign not found.');
    return c;
  }

  async create(input: Omit<CampaignInput, 'creativeUrl' | 'durationSec'> & { creativeUrl?: string; durationSec?: number }) {
    const kind = input.kind ?? 'views';
    this.checkInput(input.startsAt ?? null, input.endsAt ?? null, input.minAge ?? 0, input.maxAge ?? null, input.sponsorAccountId ?? null, input.category.toLowerCase());
    const fields = {
      cpmCents: input.cpmCents ?? 0,
      weekMb: input.weekMb ?? null,
      weekPriceCents: input.weekPriceCents ?? null,
      pollPriceCents: input.pollPriceCents ?? null,
      pollQuestions: input.pollQuestions ?? null,
    };
    this.checkKind(kind, fields);
    this.checkPrice(kind, fields);
    if (kind === 'poll') {
      // A poll has no video: it takes as long as reading and answering its questions.
      const questions = (input.pollQuestions ?? []).map(cleanQuestion);
      return this.deps.bolt.addCampaign({ ...input, creativeUrl: '', durationSec: pollMinSeconds(questions.length), pollQuestions: questions });
    }
    if (!input.durationSec) throw new BoltError('creative_required', 400, 'A message needs its length in seconds.');
    // BOLT downloads the video now and keeps its own copy, so members' phones never contact the sponsor's server. Without
    // a link, staff upload the file afterwards; until then the campaign isn't shown.
    let video: Buffer | null = null;
    if (input.creativeUrl) {
      checkVideoUrl(input.creativeUrl);
      video = await this.download(input.creativeUrl);
    }
    const created = this.deps.bolt.addCampaign({ ...input, creativeUrl: input.creativeUrl ?? '', durationSec: input.durationSec });
    if (video && input.creativeUrl) storeVideo(this.db, created.id, video, input.creativeUrl, this.now());
    return created;
  }

  /** Staff upload a campaign's video file. Replaces any earlier one. */
  uploadVideo(id: string, data: Buffer): VideoSummary {
    const c = this.get(id);
    if (c.kind === 'poll') throw new BoltError('no_video', 409, 'A poll has no video.');
    return storeVideo(this.db, id, data, 'upload', this.now());
  }

  /** BOLT's copy of a video, for serving. Only the current version (`hash`): an old link finds nothing. */
  videoFile(id: string, hash: string): { contentType: string; size: number } | null {
    const row = this.db.prepare('SELECT content_type, length(data) AS size FROM campaign_videos WHERE campaign_id = ? AND hash = ?').get(id, hash) as
      | { content_type: string; size: number }
      | undefined;
    return row ? { contentType: row.content_type, size: row.size } : null;
  }

  /** Part of a stored video, for range requests (phones fetch videos in parts). */
  videoBytes(id: string, start: number, length: number): Buffer {
    const row = this.db.prepare('SELECT substr(data, ?, ?) AS part FROM campaign_videos WHERE campaign_id = ?').get(start + 1, length, id) as { part: Uint8Array } | undefined;
    return Buffer.from(row?.part ?? new Uint8Array());
  }

  private async download(url: string): Promise<Buffer> {
    if (!this.deps.fetchVideo) throw new BoltError('video_unavailable', 400, 'This server cannot download videos. Upload the file instead.');
    let data: Buffer;
    try {
      data = await this.deps.fetchVideo(url);
    } catch (err) {
      const why = err instanceof VideoFetchError ? err.message : 'the download failed';
      throw new BoltError('video_unavailable', 400, `BOLT couldn't download the video (${why}). Check the link, or upload the file.`);
    }
    const checked = checkVideo(data);
    if (!checked.ok) throw new BoltError('invalid_video', 400, checked.problem);
    return data;
  }

  async update(id: string, patch: CampaignPatch) {
    const current = this.db.prepare('SELECT * FROM campaigns WHERE id = ?').get(id) as unknown as CampaignRow | undefined;
    if (!current) throw new BoltError('unknown_campaign', 404, 'Campaign not found.');
    // The kind is fixed: switching would change what members were promised and what the sponsor was billed for.
    if (patch.kind !== undefined && patch.kind !== current.kind) {
      throw new BoltError('kind_fixed', 400, 'A campaign cannot change between messages, sponsored weeks and polls. Create a new one.');
    }
    // Changing questions once people have answered would mix answers to different questions.
    if (patch.pollQuestions !== undefined && current.kind === 'poll' && this.get(id).finished > 0) {
      throw new BoltError('poll_answered', 409, 'People have already answered this poll, so its questions can no longer change. Create a new poll.');
    }
    // A new video link: BOLT downloads it first, so a link that fails changes nothing.
    let video: Buffer | null = null;
    if (patch.creativeUrl !== undefined && current.kind !== 'poll' && patch.creativeUrl !== current.creative_url) {
      checkVideoUrl(patch.creativeUrl);
      video = await this.download(patch.creativeUrl);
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
      week_mb: current.kind === 'week' ? pick(patch.weekMb, current.week_mb) : null,
      week_price_cents: current.kind === 'week' ? pick(patch.weekPriceCents, current.week_price_cents) : null,
      poll_price_cents: current.kind === 'poll' ? pick(patch.pollPriceCents, current.poll_price_cents) : null,
      poll_questions:
        current.kind === 'poll'
          ? patch.pollQuestions !== undefined && patch.pollQuestions !== null
            ? JSON.stringify(patch.pollQuestions.map(cleanQuestion))
            : current.poll_questions
          : null,
    };
    const fields = {
      cpmCents: next.cpm_cents,
      weekMb: next.week_mb,
      weekPriceCents: next.week_price_cents,
      pollPriceCents: next.poll_price_cents,
      pollQuestions: next.poll_questions ? (JSON.parse(next.poll_questions) as PollQuestion[]) : null,
    };
    this.checkInput(next.starts_at, next.ends_at, next.min_age, next.max_age, next.sponsor_account_id, next.category);
    this.checkKind(current.kind, fields);
    if (current.kind === 'poll') next.duration_sec = pollMinSeconds(fields.pollQuestions?.length ?? 1);
    // A price change has to pay for the data. Pausing, dates or targeting never fail on price: if costs
    // went up since, the campaign just gives less data per message.
    if (patch.cpmCents !== undefined || patch.weekMb !== undefined || patch.weekPriceCents !== undefined || patch.pollPriceCents !== undefined) {
      this.checkPrice(current.kind, fields);
    }
    this.db
      .prepare(
        `UPDATE campaigns SET sponsor = ?, creative_url = ?, duration_sec = ?, category = ?, min_age = ?, max_age = ?, cpm_cents = ?,
           starts_at = ?, ends_at = ?, max_views = ?, target_countries = ?, target_genders = ?, sponsor_account_id = ?, active = ?,
           week_mb = ?, week_price_cents = ?, poll_price_cents = ?, poll_questions = ? WHERE id = ?`,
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
        next.week_mb,
        next.week_price_cents,
        next.poll_price_cents,
        next.poll_questions,
        id,
      );
    if (video && patch.creativeUrl) storeVideo(this.db, id, video, patch.creativeUrl, this.now());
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
      ...(campaign.kind === 'poll' ? { poll: this.pollResults(campaign) } : {}),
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
    const counted = r.campaign.kind === 'week' ? 'members_joined' : r.campaign.kind === 'poll' ? 'answers' : 'finished_views';
    const lines = [
      `age_band,gender,country,${counted},mb_given,amount_eur`,
      ...r.groups.map((g) => [g.ageBand, g.gender, g.country, g.finished, g.mbGiven, euros(g.revenueCents)].join(',')),
      [`other groups (fewer than ${r.minGroupSize} ${r.campaign.kind === 'week' ? 'members' : r.campaign.kind === 'poll' ? 'answers' : 'views'} each)`, '', '', r.otherGroups.finished, r.otherGroups.mbGiven, euros(r.otherGroups.revenueCents)].join(','),
      ['total', '', '', r.totals.finished, r.totals.mbGiven, euros(r.totals.revenueCents)].join(','),
    ];
    return `${lines.join('\n')}\n`;
  }

  private pollResults(campaign: CampaignSummary): PollResults {
    // BOLT's check question is added per member when the poll starts: it's never among these, and never counted.
    const questions = (campaign.pollQuestions ?? []).map((q, index) => ({ ...q, index }));
    const responses = campaign.finished;
    const closed = campaign.state === 'ended' || campaign.state === 'budget_used';
    const reason = !closed ? 'open' : responses < MIN_GROUP_SIZE ? 'too_few' : null;
    if (reason) {
      return { available: false, reason, responses, questions: questions.map((q) => ({ text: q.text, options: q.options, totals: null, groups: [], otherGroups: null })) };
    }

    // Group sizes: everyone in a group answered every question, so the people who finished.
    const sizes = this.db
      .prepare(
        `SELECT age_band, gender, country, SUM(finished) AS size FROM campaign_stats WHERE campaign_id = ?
         GROUP BY age_band, gender, country HAVING SUM(finished) > 0`,
      )
      .all(campaign.id) as { age_band: string; gender: string; country: string; size: number }[];
    const { shown, folded } = groupsToShow(sizes);
    const key = (g: { age_band: string; gender: string; country: string }) => `${g.age_band}|${g.gender}|${g.country}`;
    const foldedKeys = new Set(folded.map(key));
    const answers = this.db.prepare('SELECT question, option, age_band, gender, country, count FROM poll_answers WHERE campaign_id = ?').all(campaign.id) as {
      question: number;
      option: number;
      age_band: string;
      gender: string;
      country: string;
      count: number;
    }[];

    return {
      available: true,
      reason: null,
      responses,
      questions: questions.map((q) => {
        const qi = q.index;
        const zero = () => q.options.map(() => 0);
        const totals = zero();
        const perGroup = new Map<string, number[]>();
        const other = zero();
        for (const a of answers) {
          if (a.question !== qi || a.option >= q.options.length) continue;
          totals[a.option]! += a.count;
          if (foldedKeys.has(key(a))) other[a.option]! += a.count;
          else {
            const counts = perGroup.get(key(a)) ?? zero();
            counts[a.option]! += a.count;
            perGroup.set(key(a), counts);
          }
        }
        return {
          text: q.text,
          options: q.options,
          totals,
          groups: shown
            .map((g) => ({ ageBand: g.age_band, gender: g.gender, country: g.country, responses: g.size, counts: perGroup.get(key(g)) ?? zero() }))
            .sort((a, b) => `${a.ageBand}|${a.gender}|${a.country}`.localeCompare(`${b.ageBand}|${b.gender}|${b.country}`)),
          otherGroups: folded.length ? { groups: folded.length, responses: folded.reduce((n, g) => n + g.size, 0), counts: other } : null,
        };
      }),
    };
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

  private checkInput(startsAt: string | null, endsAt: string | null, minAge: number, maxAge: number | null, sponsorAccountId: string | null, category: string) {
    const problem = categoryProblem(category);
    if (problem) throw new BoltError('invalid_category', 400, problem);
    // Nobody can be shown a campaign below its category's minimum age, so a range entirely below it reaches no one.
    const categoryMin = categoryMinAge(category) ?? 0;
    if (maxAge !== null && maxAge < categoryMin) {
      throw new BoltError('invalid_ages', 400, `${category} can only be shown to people aged ${categoryMin} and over.`);
    }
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
  private checkPrice(kind: CampaignKind, f: KindFields) {
    const plan = this.deps.bolt.freePlan;
    const euros = (cents: number) => `€${(cents / 100).toFixed(2)}`;
    if (kind === 'poll') {
      const min = plan.checkPoll(f.pollPriceCents ?? 0);
      if (min !== null) {
        throw new BoltError(
          'price_too_low',
          400,
          `That price doesn't pay for ${plan.minimumPrices().minMbPerPoll} MB per answer. It has to be at least ${euros(min)} per answer.`,
        );
      }
      return;
    }
    if (kind === 'views') {
      const min = plan.checkCpm(f.cpmCents);
      if (min !== null) {
        throw new BoltError(
          'price_too_low',
          400,
          `That price doesn't pay for ${plan.minimumPrices().minMbPerMessage} MB per message. It has to be at least ${euros(min)} per 1,000 views.`,
        );
      }
      return;
    }
    const min = plan.checkWeek(f.weekMb ?? 0, f.weekPriceCents ?? 0);
    if (min !== null) {
      throw new BoltError('price_too_low', 400, `That price doesn't pay for the week's data. It has to be at least ${euros(min)} per member.`);
    }
  }

  private checkKind(kind: CampaignKind, f: KindFields) {
    if (kind === 'poll') {
      const problem = pollProblem(f.pollQuestions);
      if (problem) throw new BoltError('invalid_poll', 400, problem);
      if (f.pollPriceCents === null || !Number.isInteger(f.pollPriceCents) || f.pollPriceCents < 1) {
        throw new BoltError('invalid_poll', 400, 'A poll needs a price per answer.');
      }
      return;
    }
    if (kind !== 'week') return;
    const { weekMb, weekPriceCents } = f;
    if (weekMb === null || !Number.isInteger(weekMb) || weekMb < 100) {
      throw new BoltError('invalid_week', 400, 'A sponsored week needs data per member: at least 100 MB.');
    }
    if (weekPriceCents === null || !Number.isInteger(weekPriceCents) || weekPriceCents < 1) {
      throw new BoltError('invalid_week', 400, 'A sponsored week needs a price per member.');
    }
  }

  private now(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }
}

/**
 * A sponsor's video is fetched by members' phones: only over https, so nobody on the way can swap what a member
 * (often a young one) is shown, and never a link of another kind.
 */
function checkVideoUrl(value: string) {
  let url: URL | null = null;
  try {
    url = new URL(value);
  } catch {
    // Not a link at all.
  }
  if (!url || url.protocol !== 'https:') throw new BoltError('invalid_video_url', 400, 'The video URL must start with https://');
}
