import { ADULT_AGE } from './age.js';

/** Categories never shown to under-18s (Dutch Advertising Code and sector codes). */
export const BLOCKED_FOR_MINORS: ReadonlySet<string> = new Set(['alcohol', 'gambling', 'tobacco', 'vaping']);

export const GENDERS = ['female', 'male', 'other', 'undisclosed'] as const;
export type Gender = (typeof GENDERS)[number];
/** Genders a campaign may target. Members who keep their gender to themselves are never matched by gender. */
export const TARGETABLE_GENDERS = ['female', 'male', 'other'] as const;

/** Groups smaller than this are never shown to sponsors on their own: they are folded into "other groups". */
export const MIN_GROUP_SIZE = 10;

/** What ad targeting and sponsor reports may use about a member. Nothing else is ever used. */
export interface Viewer {
  age: number;
  gender: Gender;
  /** ISO 3166-1 alpha-2, e.g. "NL". */
  country: string;
}

export interface Campaign {
  id: string;
  sponsor: string;
  /** The sponsor login that may see this campaign's report, if any. */
  sponsorAccountId: string | null;
  creativeUrl: string;
  durationSec: number;
  category: string;
  minAge: number;
  maxAge: number | null;
  /** Countries to show in. null: all. */
  countries: string[] | null;
  /** Genders to show to (adults only). null: everyone. */
  genders: Gender[] | null;
  active: boolean;
  /** What the sponsor pays per 1,000 finished views, in cents. */
  cpmCents: number;
  startsAt: string | null;
  endsAt: string | null;
  /** The sponsor's budget: finished views, or for a sponsored month, members. null: no cap. */
  maxViews: number | null;
  /** 'views': paid per 1,000 finished messages. 'month': a sponsored month, paid per member who joins. 'poll': paid per completed answer. */
  kind: CampaignKind;
  /** Sponsored month: data each member gets, in MB. */
  monthMb: number | null;
  /** Sponsored month: what the sponsor pays per member, in cents. */
  monthPriceCents: number | null;
  /** Poll: what the sponsor pays per completed answer, in cents. */
  pollPriceCents: number | null;
  /** Poll: the questions, each with its choices. */
  pollQuestions: PollQuestion[] | null;
}

export const CAMPAIGN_KINDS = ['views', 'month', 'poll'] as const;
export type CampaignKind = (typeof CAMPAIGN_KINDS)[number];

export interface PollQuestion {
  text: string;
  options: string[];
  /**
   * Set on an attention check: the index of the one right choice ("To show you're reading, pick Bus").
   * Never sent to the member, never counted in the results and never shown to the brand.
   */
  check?: number;
}

/** A question as the member sees it: without the right answer of an attention check. */
export const memberQuestion = (q: PollQuestion) => ({ text: q.text, options: q.options });

/** A question cleaned up for storing: trimmed, keeping the attention check's right answer. */
export const cleanQuestion = (q: PollQuestion): PollQuestion => ({
  text: q.text.trim(),
  options: q.options.map((o) => o.trim()),
  ...(q.check !== undefined && q.check !== null ? { check: q.check } : {}),
});

/** Whether a member's answers get every attention check right. */
export const passesChecks = (questions: PollQuestion[], answers: number[]) =>
  questions.every((q, i) => q.check === undefined || answers[i] === q.check);

/** Limits that keep polls quick to answer. */
export const POLL_LIMITS = { questions: 5, minOptions: 2, maxOptions: 6, questionChars: 140, optionChars: 60 } as const;

/** The least time a poll takes to answer honestly: a few seconds per question. */
export const pollMinSeconds = (questions: number) => Math.max(5, 3 * questions);

/** Why a poll's questions are not acceptable, or null. */
export function pollProblem(questions: unknown): string | null {
  if (!Array.isArray(questions) || questions.length < 1 || questions.length > POLL_LIMITS.questions) {
    return `A poll has 1 to ${POLL_LIMITS.questions} questions.`;
  }
  for (const q of questions as PollQuestion[]) {
    if (!q || typeof q.text !== 'string' || !q.text.trim() || q.text.length > POLL_LIMITS.questionChars) {
      return `Each question needs text of at most ${POLL_LIMITS.questionChars} characters.`;
    }
    if (!Array.isArray(q.options) || q.options.length < POLL_LIMITS.minOptions || q.options.length > POLL_LIMITS.maxOptions) {
      return `Each question has ${POLL_LIMITS.minOptions} to ${POLL_LIMITS.maxOptions} choices.`;
    }
    if (q.options.some((o) => typeof o !== 'string' || !o.trim() || o.length > POLL_LIMITS.optionChars)) {
      return `Each choice needs text of at most ${POLL_LIMITS.optionChars} characters.`;
    }
    if (new Set(q.options.map((o) => o.trim().toLowerCase())).size !== q.options.length) return 'The choices of a question must differ.';
    if (q.check !== undefined && (!Number.isInteger(q.check) || q.check < 0 || q.check >= q.options.length)) {
      return "An attention check's right answer must be one of its choices.";
    }
  }
  const checks = (questions as PollQuestion[]).filter((q) => q.check !== undefined).length;
  if (checks > 1) return 'A poll has at most one attention check.';
  if (checks === questions.length) return 'A poll needs at least one real question next to its attention check.';
  return null;
}

export type AgeBand = '13-15' | '16-17' | '18-24' | '25+';

export function ageBand(age: number): AgeBand {
  if (age < 16) return '13-15';
  if (age < ADULT_AGE) return '16-17';
  if (age < 25) return '18-24';
  return '25+';
}

export type CampaignState = 'running' | 'paused' | 'scheduled' | 'ended' | 'budget_used';

/** Whether a campaign can be shown now. The cap can be passed by views already playing when it's reached. */
export function campaignState(c: Campaign, finishedViews: number, now: Date): CampaignState {
  if (!c.active) return 'paused';
  if (c.startsAt && Date.parse(c.startsAt) > now.getTime()) return 'scheduled';
  if (c.endsAt && Date.parse(c.endsAt) <= now.getTime()) return 'ended';
  if (c.maxViews !== null && finishedViews >= c.maxViews) return 'budget_used';
  return 'running';
}

/** Revenue in cents for a number of finished views. */
export const revenueCents = (finishedViews: number, cpmCents: number) => Math.round((finishedViews * cpmCents) / 1000);

/** What a campaign has earned: per 1,000 views, or per member for a sponsored month. */
export function campaignRevenueCents(c: Pick<Campaign, 'kind' | 'cpmCents' | 'monthPriceCents' | 'pollPriceCents'>, finished: number): number {
  if (c.kind === 'month') return finished * (c.monthPriceCents ?? 0);
  if (c.kind === 'poll') return finished * (c.pollPriceCents ?? 0);
  return revenueCents(finished, c.cpmCents);
}

/**
 * Which groups a report may show on their own. Groups under MIN_GROUP_SIZE are folded into
 * "other groups"; if that fold would itself be under MIN_GROUP_SIZE (but not empty), the
 * smallest shown groups are folded in too, so the fold can't be worked out from the total.
 */
export function groupsToShow<T extends { size: number }>(groups: T[]): { shown: T[]; folded: T[] } {
  const sorted = [...groups].sort((a, b) => a.size - b.size);
  let folded = sorted.filter((g) => g.size < MIN_GROUP_SIZE);
  let shown = sorted.filter((g) => g.size >= MIN_GROUP_SIZE);
  const total = (list: T[]) => list.reduce((n, g) => n + g.size, 0);
  while (total(folded) > 0 && total(folded) < MIN_GROUP_SIZE && shown.length > 0) {
    folded = [...folded, shown[0]!];
    shown = shown.slice(1);
  }
  return { shown, folded };
}

/** How long a sponsored month lasts. */
export const SPONSORED_MONTH_DAYS = 30;

/**
 * Whether a campaign may be shown to a viewer. Only age, gender and country
 * are used; nothing about browsing, location or network use.
 */
export function eligibleFor(campaign: Campaign, viewer: Viewer): boolean {
  const { age } = viewer;
  if (age < campaign.minAge) return false;
  if (campaign.maxAge !== null && age > campaign.maxAge) return false;
  if (age < ADULT_AGE && BLOCKED_FOR_MINORS.has(campaign.category)) return false;
  if (campaign.countries && !campaign.countries.includes(viewer.country)) return false;
  if (campaign.genders) {
    // Choosing ads by gender is profiling: never for minors.
    if (age < ADULT_AGE) return false;
    if (!campaign.genders.includes(viewer.gender)) return false;
  }
  return true;
}
