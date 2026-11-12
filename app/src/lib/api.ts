/** Typed client for the BOLT backend (see ../../../README.md for the API). */

export type Profile = 'LIFELINE_128K' | 'FREE_1M' | 'PREMIUM_MAX';
export type SubscriptionStatus = 'active' | 'past_due' | 'lapsed' | 'cancelled';

export interface MemberStatus {
  memberId: string;
  plan: 'premium' | 'free';
  profile: Profile;
  networkSynced: boolean;
  bucketMb: number;
  premiumUntil: string | null;
  renewalPending: boolean;
  subscription: SubscriptionStatus | null;
  isMinor: boolean;
  messagesLeftToday: number;
  rewardMbPerMessage: number;
}

export interface SignupResult {
  memberId: string;
  token: string;
  esim: { simId: string; activationCode: string };
  status: MemberStatus;
}

export interface ViewStart {
  viewId: string;
  viewToken: string;
  campaign: { id: string; sponsor: string; creativeUrl: string; durationSec: number };
  rewardMb: number;
  expiresAt: string;
}

export interface CreditResult {
  outcome: 'credited' | 'daily_cap' | 'not_eligible' | 'duplicate';
  mb: number;
  status: MemberStatus;
}

export interface PremiumStart {
  checkoutUrl: string;
  payer: 'member' | 'parent';
  amountCents: number;
}

export class ApiError extends Error {
  constructor(
    /** HTTP status, or 0 when the request never reached the server. */
    readonly status: number,
    /** The backend's error code, e.g. "daily_cap", or "offline". */
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export type Api = ReturnType<typeof createApi>;

export function createApi(baseUrl: string, getToken: () => string | null, fetchImpl: typeof fetch = (...args) => fetch(...args)) {
  const base = baseUrl.replace(/\/+$/, '');

  async function call<T>(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = {};
    const token = getToken();
    if (token) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers['content-type'] = 'application/json';

    let res: Response;
    try {
      res = await fetchImpl(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    } catch {
      throw new ApiError(0, 'offline', 'Could not reach BOLT.');
    }
    const data = (await res.json().catch(() => null)) as { error?: string; message?: string } | null;
    if (!res.ok) throw new ApiError(res.status, data?.error ?? 'unknown', data?.message ?? `HTTP ${res.status}`);
    return data as T;
  }

  return {
    signup: (birthDate: string) => call<SignupResult>('POST', '/v1/members', { birthDate }),
    me: () => call<MemberStatus>('GET', '/v1/me'),
    startView: () => call<ViewStart>('POST', '/v1/me/views'),
    completeView: (viewId: string, viewToken: string) =>
      call<CreditResult>('POST', `/v1/me/views/${encodeURIComponent(viewId)}/complete`, { viewToken }),
    startPremium: () => call<PremiumStart>('POST', '/v1/me/premium'),
    cancelPremium: () => call<MemberStatus>('DELETE', '/v1/me/premium'),
  };
}
