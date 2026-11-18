import type { MemberStatus } from './api';

/** A saved status, if it's this member's and has the shape the screens expect. */
export function readSavedStatus(raw: string | null, memberId: string): MemberStatus | null {
  if (!raw) return null;
  try {
    const saved = JSON.parse(raw) as Partial<MemberStatus> | null;
    const sound =
      saved !== null &&
      typeof saved === 'object' &&
      saved.memberId === memberId &&
      typeof saved.bucketMb === 'number' &&
      typeof saved.earnedTodayMb === 'number' &&
      typeof saved.profile === 'string' &&
      typeof saved.esim === 'object' &&
      typeof saved.ageCheck === 'object' &&
      typeof saved.googleAds === 'object' &&
      typeof saved.polls === 'object' &&
      (saved.surveys === null || Array.isArray(saved.surveys?.companies));
    return sound ? (saved as MemberStatus) : null;
  } catch {
    return null;
  }
}
