/** The web preview has no ad network: only BOLT's own sponsored messages play there. */
export function adsAvailable(): boolean {
  return false;
}

export type AdOutcome = 'earned' | 'closed' | 'unavailable';

export async function showRewardedAd(_ticket: string, _adAge: 'child' | 'teen' | 'adult'): Promise<AdOutcome> {
  return 'unavailable';
}
