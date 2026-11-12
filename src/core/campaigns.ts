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
  /** 'views': paid per 1,000 finished messages. 'month': a sponsored month, paid per member who joins. */
  kind: 'views' | 'month';
  /** Sponsored month: data each member gets, in MB. */
  monthMb: number | null;
  /** Sponsored month: what the sponsor pays per member, in cents. */
  monthPriceCents: number | null;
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
export function campaignRevenueCents(c: Pick<Campaign, 'kind' | 'cpmCents' | 'monthPriceCents'>, finished: number): number {
  return c.kind === 'month' ? finished * (c.monthPriceCents ?? 0) : revenueCents(finished, c.cpmCents);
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
