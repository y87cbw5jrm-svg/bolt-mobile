/** Typed client for the BOLT backend (see ../../../README.md for the API). */

export type Profile = 'FLOOR_32K' | 'FREE_1M' | 'PREMIUM_MAX';
export type SubscriptionStatus = 'active' | 'past_due' | 'lapsed' | 'cancelled';
export type Gender = 'female' | 'male' | 'other' | 'undisclosed';

export interface MemberStatus {
  memberId: string;
  esim: {
    /**
     * unpaid: waiting for the one-time payment. age_check: paid, waiting for the member's bank check of age.
     * provisioning: being created. ready: can be installed. too_young: the bank showed the member is younger than
     * BOLT allows; the payment is refunded.
     */
    state: 'unpaid' | 'age_check' | 'provisioning' | 'ready' | 'too_young';
    priceCents: number;
    activationCode: string | null;
  };
  /** The bank check of age: needed (from 16), parent (under 16: a parent's check counts), done. */
  ageCheck: { state: 'needed' | 'parent' | 'done'; triesLeft: number };
  /** Passkeys the member can log in with on another phone. */
  passkeys: number;
  /** Whether this phone gets notifications. */
  notifications: boolean;
  /** Sponsors only ever see this as a count per group. */
  gender: Gender;
  country: string;
  plan: 'premium' | 'free';
  profile: Profile;
  networkSynced: boolean;
  bucketMb: number;
  /** Data used at the 32 kbit/s floor, paid back first from the next data the member earns. In MB. */
  floorOwedMb: number;
  /** Polls: attention checks that may still go wrong before polls switch off for a day, and until when they're off. */
  polls: { strikesLeft: number; blocked: boolean; blockedUntil: string | null };
  /** While paying for premium: this month's premium data left at full speed, in MB. */
  premiumDataMb: number | null;
  /** If the network charges per line: days this free line still pays for, and whether to warn. Null otherwise. */
  line: { daysLeft: number; warn: boolean } | null;
  /** The line was closed because it stopped paying for itself; a new eSIM brings the member back. */
  lineClosed: boolean;
  premiumUntil: string | null;
  renewalPending: boolean;
  subscription: SubscriptionStatus | null;
  /** A new eSIM waiting to take over after a lost phone. */
  replacement: { state: 'waiting'; effectiveAt: string } | null;
  /** A brand paying for this member's data for a week, until endsAt. */
  sponsoredWeek: {
    sponsor: string;
    endsAt: string;
    /** The sponsor's ad, on the home screen for the whole week: an image on BOLT's own server, and a line of text. */
    banner: { url: string; width: number; height: number; text: string | null } | null;
  } | null;
  isMinor: boolean;
  /** Under 16: whether a parent has agreed yet. Until they have, BOLT doesn't start. null from 16. */
  parentConsent: 'needed' | 'given' | null;
  /**
   * Rewarded surveys, or null when the member can't have them. companies: the survey companies this member may
   * use (it depends on their age). off: 'reversals' after too many were rejected, 'network' while a survey
   * company pauses them. owedMb: data from rejected surveys, paid back first.
   */
  /** companies: optedIn = the member said yes to that company (only then can it be opened); seat = where it's based. */
  surveys: { on: boolean; off: 'reversals' | 'network' | null; owedMb: number; companies: { id: string; name: string; optedIn: boolean; seat: string }[] } | null;
  /** Ads from Google: off unless the member turned them on. allowed: under 16 only if a parent allowed them. */
  googleAds: { on: boolean; allowed: boolean };
  /** How ad networks treat this member: under 16 as a child, 16–17 as a teen. */
  adAge: 'child' | 'teen' | 'adult';
  /** Data added to the line today for what the member did: messages, polls, sponsored weeks and surveys. */
  earnedTodayMb: number;
  messagesLeftToday: number;
  rewardMbPerMessage: number;
  /** Data one ad-network (AdMob) ad adds. 0 when there are none. */
  adRewardMb: number;
}

export interface SignupResult {
  memberId: string;
  token: string;
  /** Shown once: how the member logs in on a new phone without a passkey. */
  recoveryCode: string;
  /** Only set when the eSIM is free; otherwise it follows the paid order. */
  esim: { simId: string; activationCode: string } | null;
  status: MemberStatus;
}

export interface Pricing {
  currency: 'EUR';
  esimPriceCents: number;
  premiumPriceCents: number;
  /** Data at full speed each paid premium month, in MB. */
  premiumDataMb: number;
  /** A physical SIM, delivered: the eSIM price plus delivery. */
  physicalSimPriceCents: number;
  replacementPriceCents: number;
  replacementDelayHours: number;
}

export interface ReplacementStart {
  orderId: string | null;
  /** null when the replacement is free and already waiting. */
  checkoutUrl: string | null;
  amountCents: number;
  status: MemberStatus;
}

export interface SignupOptions {
  countries: string[];
  genders: Gender[];
}

/** Options from the server for the phone's passkey sheet, and the challenge to send the answer back with. */
export interface PasskeyStart {
  challengeId: string;
  options: unknown;
}

export interface LoginResult {
  memberId: string;
  token: string;
  /** After logging in with a recovery code: the new one to keep (the old one is used up). */
  recoveryCode?: string;
  status: MemberStatus;
}

export interface EsimOrder {
  orderId: string;
  checkoutUrl: string;
  amountCents: number;
}

export interface ViewStart {
  viewId: string;
  viewToken: string;
  /** videoUrl: BOLT's own copy of the sponsor's video (never the sponsor's link). null for a poll. */
  campaign: { id: string; sponsor: string; videoUrl: string | null; durationSec: number };
  rewardMb: number;
  expiresAt: string;
}

/** A sponsored week the member can join by watching the brand's message once. */
export interface Offer {
  id: string;
  sponsor: string;
  /** Data the week gives, in MB. */
  mb: number;
  days: number;
  durationSec: number;
}

/** A sponsored poll the member can answer: a few multiple-choice questions a brand pays for. */
export interface PollSummary {
  id: string;
  sponsor: string;
  questions: number;
  /** About how long it takes. */
  seconds: number;
  rewardMb: number;
}

export interface PollList {
  /** Polls the member can still answer today. */
  leftToday: number;
  /** Polls are off for this member until blockedUntil: they got too many attention checks wrong. */
  blocked: boolean;
  blockedUntil: string | null;
  polls: PollSummary[];
}

export interface PollStart {
  viewId: string;
  viewToken: string;
  sponsor: string;
  questions: { text: string; options: string[] }[];
  /** Answers can be sent this many seconds after starting. */
  minSeconds: number;
  rewardMb: number;
  expiresAt: string;
}

export interface CreditResult {
  outcome: 'credited' | 'daily_cap' | 'not_eligible' | 'duplicate';
  /** Data added that the member can see. */
  mb: number;
  /** What went first to the hidden backup data that keeps the line at 32 kbit/s when the rest runs out. */
  keptMb: number;
  status: MemberStatus;
}

/** A poll's answers: credited like a message, or an attention check gone wrong (no data, a strike; at the limit, polls are off for a day). */
export type PollResult = Omit<CreditResult, 'outcome'> & {
  outcome: CreditResult['outcome'] | 'failed_check' | 'polls_blocked';
  strikesLeft: number;
  blockedUntil: string | null;
};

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

/** How long a request may take before the app gives up and says it's offline. Long enough for 32 kbit/s. */
const TIMEOUT_MS = 25_000;

export function createApi(
  baseUrl: string,
  getToken: () => string | null,
  fetchImpl: typeof fetch = (...args) => fetch(...args),
  opts: {
    /** The server no longer accepts this phone's login (logged in on another phone, or the account is gone). */
    onUnauthorized?: () => void;
    timeoutMs?: number;
  } = {},
) {
  const base = baseUrl.replace(/\/+$/, '');

  async function call<T>(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown, timeoutMs = opts.timeoutMs ?? TIMEOUT_MS): Promise<T> {
    const headers: Record<string, string> = {};
    const token = getToken();
    if (token) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers['content-type'] = 'application/json';

    // A request that hangs (a dead spot, a train tunnel) ends as "offline" instead of a spinner that never stops.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: Response;
    let data: { error?: string; message?: string } | null;
    try {
      res = await fetchImpl(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: controller.signal });
      data = (await res.json().catch(() => null)) as { error?: string; message?: string } | null;
      if (controller.signal.aborted) throw new Error('timed out');
    } catch {
      throw new ApiError(0, 'offline', 'Could not reach BOLT.');
    } finally {
      clearTimeout(timer);
    }
    if (res.status === 401 && token) opts.onUnauthorized?.();
    if (!res.ok) throw new ApiError(res.status, data?.error ?? 'unknown', data?.message ?? `HTTP ${res.status}`);
    return data as T;
  }

  return {
    pricing: () => call<Pricing>('GET', '/v1/pricing'),
    signupOptions: () => call<SignupOptions>('GET', '/v1/signup-options'),
    signup: (birthDate: string, gender: Gender, country: string) => call<SignupResult>('POST', '/v1/members', { birthDate, gender, country }),
    updateGender: (gender: Gender) => call<MemberStatus>('PATCH', '/v1/me', { gender }),
    orderEsim: () => call<EsimOrder>('POST', '/v1/me/esim-order'),
    /** From 16, after paying: the bank's page where the member shows their age (iDIN or itsme). */
    startAgeCheck: () => call<{ url: string }>('POST', '/v1/me/age-check'),
    requestReplacement: () => call<ReplacementStart>('POST', '/v1/me/esim-replacement'),
    cancelReplacement: () => call<MemberStatus>('POST', '/v1/me/esim-replacement/cancel'),
    // Logging in without texts: a passkey, or the recovery code (which is then replaced by a new one).
    loginPasskeyOptions: () => call<PasskeyStart>('POST', '/v1/login/passkey/options'),
    loginPasskey: (challengeId: string, response: unknown) => call<LoginResult>('POST', '/v1/login/passkey', { challengeId, response }),
    loginRecoveryCode: (code: string) => call<LoginResult>('POST', '/v1/login/recovery-code', { code }),
    passkeyOptions: () => call<PasskeyStart>('POST', '/v1/me/passkeys/options'),
    addPasskey: (challengeId: string, response: unknown) =>
      call<{ passkeys: number; status: MemberStatus }>('POST', '/v1/me/passkeys', { challengeId, response }),
    newRecoveryCode: () => call<{ recoveryCode: string }>('POST', '/v1/me/recovery-code'),
    setPushToken: (token: string | null, lang: 'en' | 'nl') => call<MemberStatus>('PUT', '/v1/me/push-token', { token, lang }),
    me: () => call<MemberStatus>('GET', '/v1/me'),
    // A copy of everything can be large: give it time on a slow line.
    exportData: () => call<Record<string, unknown>>('GET', '/v1/me/export', undefined, 120_000),
    deleteAccount: () => call<{ deleted: true }>('DELETE', '/v1/me', { confirm: 'DELETE' }),
    startView: () => call<ViewStart>('POST', '/v1/me/views'),
    /** Under 16: a link for a parent, who agrees and pays the eSIM on their own phone. */
    parentLink: () => call<{ url: string; expiresAt: string }>('POST', '/v1/me/parent-link'),
    /** A one-time ticket for the next ad-network ad, given to Google instead of the member id. */
    adTicket: () => call<{ ticket: string; expiresAt: string }>('POST', '/v1/me/ad-ticket'),
    /** Open one company's surveys (after showing who runs them): turns surveys on and returns its survey wall's link. */
    openSurveys: (company: string) => call<{ url: string }>('POST', `/v1/me/surveys/${encodeURIComponent(company)}`),
    /** Turn surveys off: every survey company the member used is asked to delete its profile of them. */
    closeSurveys: () => call<MemberStatus>('DELETE', '/v1/me/surveys'),
    /** Say yes to one survey company, after reading who it is and what it sees. */
    optInSurveys: (company: string) => call<MemberStatus>('POST', `/v1/me/surveys/${encodeURIComponent(company)}/opt-in`),
    /** Stop with one survey company: BOLT asks it to delete what it holds. */
    optOutSurveys: (company: string) => call<MemberStatus>('DELETE', `/v1/me/surveys/${encodeURIComponent(company)}`),
    /** Turn ads from Google on or off. */
    setGoogleAds: (on: boolean) => call<MemberStatus>('PUT', '/v1/me/google-ads', { on }),
    offers: () => call<Offer[]>('GET', '/v1/me/offers'),
    /** Starts a view of the brand's message; completing it (completeView) starts the week. */
    claimOffer: (campaignId: string) => call<ViewStart>('POST', `/v1/me/offers/${encodeURIComponent(campaignId)}/claim`),
    polls: () => call<PollList>('GET', '/v1/me/polls'),
    /** `lang`: the language of the check question BOLT adds to every poll. */
    startPoll: (campaignId: string, lang: 'en' | 'nl') =>
      call<PollStart>('POST', `/v1/me/polls/${encodeURIComponent(campaignId)}/start?lang=${lang}`),
    /** One answer per question: the index of the chosen option. */
    answerPoll: (viewId: string, viewToken: string, answers: number[]) =>
      call<PollResult>('POST', `/v1/me/views/${encodeURIComponent(viewId)}/answers`, { viewToken, answers }),
    /** The same, answered with only what changed: for the 32 kbit/s floor, where every byte counts. */
    answerPollBrief: (viewId: string, viewToken: string, answers: number[]) =>
      call<Omit<PollResult, 'status'> & Pick<MemberStatus, 'profile' | 'bucketMb' | 'floorOwedMb'>>(
        'POST',
        `/v1/me/views/${encodeURIComponent(viewId)}/answers?brief=true`,
        { viewToken, answers },
      ),
    completeView: (viewId: string, viewToken: string) =>
      call<CreditResult>('POST', `/v1/me/views/${encodeURIComponent(viewId)}/complete`, { viewToken }),
    startPremium: () => call<PremiumStart>('POST', '/v1/me/premium'),
    cancelPremium: () => call<MemberStatus>('DELETE', '/v1/me/premium'),
  };
}
