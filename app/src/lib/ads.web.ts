/** The web preview has no ad network: only BOLT's own sponsored messages play there. */
export function adsAvailable(): boolean {
  return false;
}

export type AdOutcome = 'earned' | 'closed' | 'unavailable';

export async function showRewardedAd(_memberId: string, _isMinor: boolean): Promise<AdOutcome> {
  return 'unavailable';
}
