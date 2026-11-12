import { ADULT_AGE } from './age.js';

/** Categories never shown to under-18s (Dutch Advertising Code and sector codes). */
export const BLOCKED_FOR_MINORS: ReadonlySet<string> = new Set(['alcohol', 'gambling', 'tobacco', 'vaping']);

export interface Campaign {
  id: string;
  sponsor: string;
  creativeUrl: string;
  durationSec: number;
  category: string;
  minAge: number;
  active: boolean;
  /** What the sponsor pays per 1,000 finished views, in cents. */
  cpmCents: number;
  startsAt: string | null;
  endsAt: string | null;
  /** The sponsor's budget in finished views. null: no cap. */
  maxViews: number | null;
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

/**
 * Targeting is contextual only: the member's age decides what they may see.
 * Nothing about their browsing, location or network use is involved.
 */
export function eligibleFor(campaign: Campaign, age: number): boolean {
  if (age < campaign.minAge) return false;
  if (age < ADULT_AGE && BLOCKED_FOR_MINORS.has(campaign.category)) return false;
  return true;
}
