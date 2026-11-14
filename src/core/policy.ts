/**
 * The only speed profiles a BOLT SIM can be on.
 *
 * There is deliberately no "barred" profile. Running out of data or missing a
 * payment changes the speed, never the connection. Closing a line (fraud, a
 * member's own request, a legal order) is a separate manual process and is not
 * something billing or data logic can trigger.
 */
export const PROFILES = ['FLOOR_32K', 'FREE_1M', 'SPONSORED_MAX', 'PREMIUM_MAX'] as const;
export type Profile = (typeof PROFILES)[number];

export interface LineState {
  /** When premium speed ends (ISO timestamp), or null if the member never paid. See premiumEndsAt. */
  premiumUntil: string | null;
  /** End of the member's current sponsored month (full speed while data lasts), or null. */
  sponsoredUntil: string | null;
  /** Data on the line, in MB, including the hidden reserve. */
  bucketMb: number;
  /**
   * The last MB of every account, kept back for use at 32 kbit/s: prepaid, so the floor's cost is
   * covered before it's used. The member sees bucketMb minus this.
   */
  reserveMb: number;
}

export function isPremium(premiumUntil: string | null, now: Date): boolean {
  return premiumUntil !== null && Date.parse(premiumUntil) > now.getTime();
}

export function decideProfile(line: LineState, now: Date): Profile {
  if (isPremium(line.premiumUntil, now)) return 'PREMIUM_MAX';
  if (line.bucketMb > line.reserveMb) {
    // A brand is paying for this month: the member's data runs at full speed.
    const sponsored = line.sponsoredUntil !== null && Date.parse(line.sponsoredUntil) > now.getTime();
    return sponsored ? 'SPONSORED_MAX' : 'FREE_1M';
  }
  // Out of data the member can see: the 32 kbit/s floor, using the hidden reserve. Never off: messages,
  // notifications and polls still get through.
  return 'FLOOR_32K';
}
