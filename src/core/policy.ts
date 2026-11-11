/**
 * The only speed profiles a BOLT SIM can be on.
 *
 * There is deliberately no "barred" profile. Running out of data or missing a
 * payment changes the speed, never the connection. Closing a line (fraud, a
 * member's own request, a legal order) is a separate manual process and is not
 * something billing or data logic can trigger.
 */
export const PROFILES = ['LIFELINE_128K', 'FREE_1M', 'PREMIUM_MAX'] as const;
export type Profile = (typeof PROFILES)[number];

export interface LineState {
  /** End of the last paid premium period (ISO timestamp), or null if never paid. */
  paidThrough: string | null;
  /** Sponsored data left, in MB. */
  bucketMb: number;
}

export function isPremium(paidThrough: string | null, now: Date): boolean {
  return paidThrough !== null && Date.parse(paidThrough) > now.getTime();
}

export function decideProfile(line: LineState, now: Date): Profile {
  if (isPremium(line.paidThrough, now)) return 'PREMIUM_MAX';
  if (line.bucketMb > 0) return 'FREE_1M';
  return 'LIFELINE_128K';
}
