import { createPublicKey, verify, type KeyObject } from 'node:crypto';

/**
 * AdMob rewarded-ad server-side verification (SSV).
 *
 * AdMob calls our callback URL with the reward in the query string and signs
 * everything before "&signature=" with ECDSA P-256 / SHA-256. The signature
 * (web-safe base64, DER) and key_id are always the last two parameters. Public
 * keys are published as JSON and rotate, so unknown key ids trigger a refetch.
 *
 * A valid signature only proves Google sent it. Google signs callbacks for every
 * AdMob publisher with the same keys, so callers must also check that ad_unit is
 * one of BOLT's own units.
 */

export interface AdmobKeyStore {
  get(keyId: string): Promise<KeyObject | undefined>;
}

export interface AdmobReward {
  transactionId: string;
  /** Set by the app through ServerSideVerificationOptions; BOLT uses the member id. */
  userId: string;
  adUnit: string;
  customData: string | null;
  rewardAmount: number | null;
  rewardItem: string | null;
  timestamp: number | null;
}

export class AdmobVerificationError extends Error {}

export function splitSignedQuery(rawQuery: string): { signed: string; signature: string; keyId: string } {
  const i = rawQuery.indexOf('&signature=');
  if (i < 0) throw new AdmobVerificationError('missing signature');
  const tail = new URLSearchParams(rawQuery.slice(i + 1));
  const signature = tail.get('signature');
  const keyId = tail.get('key_id');
  if (!signature || !keyId) throw new AdmobVerificationError('missing signature or key_id');
  return { signed: rawQuery.slice(0, i), signature, keyId };
}

export async function verifyAdmobCallback(rawQuery: string, keys: AdmobKeyStore): Promise<AdmobReward> {
  const { signed, signature, keyId } = splitSignedQuery(rawQuery);
  const key = await keys.get(keyId);
  if (!key) throw new AdmobVerificationError(`unknown key_id ${keyId}`);

  const valid = verify('sha256', Buffer.from(signed, 'utf8'), { key, dsaEncoding: 'der' }, Buffer.from(signature, 'base64url'));
  if (!valid) throw new AdmobVerificationError('signature does not match');

  const p = new URLSearchParams(signed);
  const transactionId = p.get('transaction_id');
  const userId = p.get('user_id');
  const adUnit = p.get('ad_unit');
  if (!transactionId || !userId || !adUnit) throw new AdmobVerificationError('missing transaction_id, user_id or ad_unit');

  const num = (name: string) => {
    const v = p.get(name);
    return v === null || v === '' || Number.isNaN(Number(v)) ? null : Number(v);
  };
  return {
    transactionId,
    userId,
    adUnit,
    customData: p.get('custom_data'),
    rewardAmount: num('reward_amount'),
    rewardItem: p.get('reward_item'),
    timestamp: num('timestamp'),
  };
}

/** Fetches Google's published verifier keys and caches them. */
export class HttpAdmobKeyStore implements AdmobKeyStore {
  private keys = new Map<string, KeyObject>();
  private fetchedAt = 0;

  constructor(
    private readonly url: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly maxAgeMs = 24 * 3_600_000,
    private readonly minRefetchMs = 60_000,
  ) {}

  async get(keyId: string): Promise<KeyObject | undefined> {
    const age = Date.now() - this.fetchedAt;
    const stale = age > this.maxAgeMs;
    const unknownAndMayRefetch = !this.keys.has(keyId) && age >= this.minRefetchMs;
    if (stale || unknownAndMayRefetch) await this.refresh();
    return this.keys.get(keyId);
  }

  private async refresh(): Promise<void> {
    const res = await this.fetchImpl(this.url);
    if (!res.ok) throw new Error(`AdMob key fetch failed with HTTP ${res.status}`);
    const body = (await res.json()) as { keys?: { keyId: number | string; pem: string }[] };
    const next = new Map<string, KeyObject>();
    for (const k of body.keys ?? []) next.set(String(k.keyId), createPublicKey(k.pem));
    this.keys = next;
    this.fetchedAt = Date.now();
  }
}

/** Fixed keys, for tests. */
export class StaticAdmobKeyStore implements AdmobKeyStore {
  constructor(private readonly keys: Record<string, KeyObject>) {}
  async get(keyId: string) {
    return this.keys[keyId];
  }
}
