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
}

/**
 * Targeting is contextual only: the member's age decides what they may see.
 * Nothing about their browsing, location or network use is involved.
 */
export function eligibleFor(campaign: Campaign, age: number): boolean {
  if (age < campaign.minAge) return false;
  if (age < ADULT_AGE && BLOCKED_FOR_MINORS.has(campaign.category)) return false;
  return true;
}
