/**
 * The only speed profiles a BOLT SIM can be on.
 *
 * There is deliberately no "barred" profile. Running out of data or missing a
 * payment changes the speed, never the connection. Closing a line (fraud, a
 * member's own request, a legal order) is a separate manual process and is not
 * something billing or data logic can trigger.
 */
export const PROFILES = ['FLOOR_32K', 'LIFELINE_128K', 'FREE_1M', 'SPONSORED_MAX', 'PREMIUM_MAX'] as const;
export type Profile = (typeof PROFILES)[number];

export interface LineState {
  /** When premium speed ends (ISO timestamp), or null if the member never paid. See premiumEndsAt. */
  premiumUntil: string | null;
  /** End of the member's current sponsored month (full speed while data lasts), or null. */
  sponsoredUntil: string | null;
  /** Sponsored data left, in MB. */
  bucketMb: number;
  /**
   * Fallback budget left, in kB: data at 128 kbit/s that the member's own ads paid for. Below zero
   * it's data used at the floor speed, which their next earnings pay back first.
   */
  fallbackKb: number;
}

export function isPremium(premiumUntil: string | null, now: Date): boolean {
  return premiumUntil !== null && Date.parse(premiumUntil) > now.getTime();
}

export function decideProfile(line: LineState, now: Date): Profile {
  if (isPremium(line.premiumUntil, now)) return 'PREMIUM_MAX';
  if (line.bucketMb > 0) {
    // A brand is paying for this month: the member's data runs at full speed.
    const sponsored = line.sponsoredUntil !== null && Date.parse(line.sponsoredUntil) > now.getTime();
    return sponsored ? 'SPONSORED_MAX' : 'FREE_1M';
  }
  // Out of data: 128 kbit/s while the fallback budget the member's ads paid for lasts, then the floor.
  // Never off: messages and notifications still get through at 32 kbit/s.
  return line.fallbackKb > 0 ? 'LIFELINE_128K' : 'FLOOR_32K';
}
