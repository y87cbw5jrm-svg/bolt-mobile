import { ADULT_AGE } from './age.js';

/**
 * Every campaign (message, poll or sponsored week) has one of these categories, with the youngest age it may be
 * shown to under Dutch rules. null: not allowed at all. A campaign can raise its own minimum age, never lower it.
 */
export const CATEGORY_MIN_AGE = {
  retail: 0,
  education: 0,
  food: 0,
  entertainment: 0,
  sport: 0,
  travel: 0,
  finance: 0,
  public: 0,
  // BOLT's own rule, stricter than the law (the Netherlands has none): no energy drinks under 16. The Voedingscentrum
  // advises none under 13; England and Norway ban sales to under-16s.
  energy_drinks: 16,
  // Never aimed at minors (Reclamecode voor Alcoholhoudende Dranken).
  alcohol: 18,
  // BOLT's own rules: minors can't take out credit, open crypto accounts or use dating services, so no ads for them.
  credit: 18,
  crypto: 18,
  dating: 18,
  // Gambling and lotteries: licensed operators may not aim ads at minors or at 18-24-year-olds (Wet op de
  // kansspelen art. 4a, Besluit werving, reclame en verslavingspreventie kansspelen; 2023 rule on online gambling).
  gambling: 24,
  // Advertising tobacco and e-cigarettes is banned (Tabaks- en rookwarenwet; EU Tobacco Products Directive art. 20).
  tobacco: null,
  vaping: null,
} as const satisfies Record<string, number | null>;
export type Category = keyof typeof CATEGORY_MIN_AGE;
export const CATEGORIES = Object.keys(CATEGORY_MIN_AGE) as Category[];

/** The youngest age a category may be shown to, or null when it may not be advertised (or isn't a category). */
export function categoryMinAge(category: string): number | null {
  return Object.hasOwn(CATEGORY_MIN_AGE, category) ? CATEGORY_MIN_AGE[category as Category] : null;
}

/** Why a category can't be used for a campaign, or null when it can. */
export function categoryProblem(category: string): string | null {
  if (!Object.hasOwn(CATEGORY_MIN_AGE, category)) return `Choose one of these categories: ${CATEGORIES.filter((c) => CATEGORY_MIN_AGE[c] !== null).join(', ')}.`;
  if (categoryMinAge(category) === null) return 'Advertising tobacco and e-cigarettes is banned in the Netherlands.';
  return null;
}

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
  /** The sponsor's budget: finished views, or for a sponsored week, members. null: no cap. */
  maxViews: number | null;
  /** 'views': paid per 1,000 finished messages. 'week': a sponsored week, paid per member who joins. 'poll': paid per completed answer. */
  kind: CampaignKind;
  /** Sponsored week: data each member gets, in MB. */
  weekMb: number | null;
  /** Sponsored week: what the sponsor pays per member, in cents. */
  weekPriceCents: number | null;
  /** Poll: what the sponsor pays per completed answer, in cents. */
  pollPriceCents: number | null;
  /** Poll: the questions, each with its choices. */
  pollQuestions: PollQuestion[] | null;
}

export const CAMPAIGN_KINDS = ['views', 'week', 'poll'] as const;
export type CampaignKind = (typeof CAMPAIGN_KINDS)[number];

export interface PollQuestion {
  text: string;
  options: string[];
}

/** A question cleaned up for storing. */
export const cleanQuestion = (q: PollQuestion): PollQuestion => ({ text: q.text.trim(), options: q.options.map((o) => o.trim()) });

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
  }
  return null;
}

export type AgeBand = '13-15' | '16-17' | '18-24' | '25+';

export function ageBand(age: number): AgeBand {
  if (age < 16) return '13-15';
  if (age < ADULT_AGE) return '16-17';
  if (age < 25) return '18-24';
  return '25+';
}

export type CampaignState = 'running' | 'paused' | 'scheduled' | 'ended' | 'budget_used' | 'awaiting_payment';

/** Whether a campaign can be shown now. The cap can be passed by views already playing when it's reached. */
/**
 * `unpaid`: what the sponsor still owes for this campaign and the most BOLT lets it owe. At that, the campaign
 * waits until staff record a payment, so a sponsor who doesn't pay can't leave BOLT with more than that.
 */
export function campaignState(c: Campaign, finishedViews: number, now: Date, unpaid?: { owedCents: number; limitCents: number }): CampaignState {
  if (!c.active) return 'paused';
  if (c.startsAt && Date.parse(c.startsAt) > now.getTime()) return 'scheduled';
  if (c.endsAt && Date.parse(c.endsAt) <= now.getTime()) return 'ended';
  if (c.maxViews !== null && finishedViews >= c.maxViews) return 'budget_used';
  if (unpaid && unpaid.owedCents >= unpaid.limitCents) return 'awaiting_payment';
  return 'running';
}

/** Revenue in cents for a number of finished views. */
export const revenueCents = (finishedViews: number, cpmCents: number) => Math.round((finishedViews * cpmCents) / 1000);

/** What a campaign has earned: per 1,000 views, or per member for a sponsored week. */
export function campaignRevenueCents(c: Pick<Campaign, 'kind' | 'cpmCents' | 'weekPriceCents' | 'pollPriceCents'>, finished: number): number {
  if (c.kind === 'week') return finished * (c.weekPriceCents ?? 0);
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

/** How long a brand's sponsored week lasts. */
export const SPONSORED_DAYS = 7;

/**
 * Whether a campaign may be shown to a viewer. Only age, gender and country
 * are used; nothing about browsing, location or network use.
 */
export function eligibleFor(campaign: Campaign, viewer: Viewer): boolean {
  const { age } = viewer;
  if (age < campaign.minAge) return false;
  if (campaign.maxAge !== null && age > campaign.maxAge) return false;
  // The category's own minimum (alcohol 18, gambling 24); categories that can't be advertised are never shown.
  const categoryMin = categoryMinAge(campaign.category);
  if (categoryMin === null || age < categoryMin) return false;
  if (campaign.countries && !campaign.countries.includes(viewer.country)) return false;
  if (campaign.genders) {
    // Choosing ads by gender is profiling: never for minors.
    if (age < ADULT_AGE) return false;
    if (!campaign.genders.includes(viewer.gender)) return false;
  }
  return true;
}
