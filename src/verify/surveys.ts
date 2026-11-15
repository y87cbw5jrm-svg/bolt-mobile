import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

/** Compare two strings without leaking where they differ. */
function sameText(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

const base64Url = (raw: Buffer) => raw.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

// ------------------------------------------------------------------ TapResearch

/**
 * Check a TapResearch postback. Its last parameter is `sig`: the lowercase hex HMAC-MD5, keyed with the app's
 * API secret, of the query string before it, percent-decoded with literal `+` kept. Returns the parameters of
 * the signed part, or null if the signature is missing or wrong.
 *
 * https://supply-docs.tapresearch.com/docs/3.x/hosted-link/handling-rewards#signature-validation
 */
export function verifyTapResearchQuery(rawQuery: string, apiSecret: string): URLSearchParams | null {
  const at = rawQuery.lastIndexOf('&sig=');
  if (at < 0 || !apiSecret) return null;
  const signed = rawQuery.slice(0, at);
  const given = rawQuery.slice(at + '&sig='.length);
  let decoded: string;
  try {
    decoded = decodeURIComponent(signed);
  } catch {
    return null;
  }
  const expected = createHmac('md5', apiSecret).update(decoded).digest('hex');
  return sameText(expected, given.toLowerCase()) ? new URLSearchParams(signed) : null;
}

/** Sign a query string the way TapResearch does. For tests and for checking a set-up by hand. */
export function signTapResearchQuery(query: string, apiSecret: string): string {
  return `${query}&sig=${createHmac('md5', apiSecret).update(decodeURIComponent(query)).digest('hex')}`;
}

// ------------------------------------------------------------------ TheoremReach

/**
 * Check a TheoremReach reward callback. Its last parameter is `hash`: the HMAC-SHA1 of the whole URL
 * TheoremReach called up to `&hash=`, keyed with the app's secret key, as raw bytes in URL-safe Base64 without
 * padding. Returns the query parameters of the signed part, or null if the signature is missing or wrong.
 *
 * https://theoremreach.com/docs/surveys_api (Authentication & Request Signing), https://theoremreach.com/docs/routers
 */
export function verifyTheoremReachUrl(url: string, secretKey: string): URLSearchParams | null {
  const at = url.lastIndexOf('&hash=');
  if (at < 0 || !secretKey) return null;
  const signed = url.slice(0, at);
  const given = url.slice(at + '&hash='.length);
  const expected = base64Url(createHmac('sha1', secretKey).update(signed).digest());
  if (!sameText(expected, given)) return null;
  const q = signed.indexOf('?');
  return new URLSearchParams(q < 0 ? '' : signed.slice(q + 1));
}

/** Sign a URL the way TheoremReach does. For tests, and for its optional signed entry link. */
export function signTheoremReachUrl(url: string, secretKey: string): string {
  return `${url}&hash=${base64Url(createHmac('sha1', secretKey).update(url).digest())}`;
}

// ------------------------------------------------------------------ inBrain

/**
 * The signature inBrain puts in a callback's `Sig`: the MD5 of PanelistId + RewardId + the callback secret.
 * It doesn't cover the amount, so BOLT also caps what one survey can pay.
 *
 * https://docs.inbrain.ai/docs/survey-link/specifications/s2s-callbacks
 */
export function inBrainCallbackSig(panelistId: string, rewardId: string, callbackSecret: string): string {
  return createHash('md5').update(`${panelistId}${rewardId}${callbackSecret}`).digest('hex');
}

export function verifyInBrainCallback(body: { Sig?: unknown; PanelistId?: unknown; RewardId?: unknown }, callbackSecret: string): boolean {
  if (typeof body.Sig !== 'string' || typeof body.PanelistId !== 'string' || typeof body.RewardId !== 'string' || !callbackSecret) return false;
  return sameText(inBrainCallbackSig(body.PanelistId, body.RewardId, callbackSecret), body.Sig.toLowerCase());
}

/**
 * The signature BOLT can add to inBrain's survey wall link, so inBrain knows the user id came from BOLT:
 * the HMAC-SHA256 of the id, keyed with the panelist signature secret, in URL-safe Base64 without padding.
 *
 * https://docs.inbrain.ai/docs/survey-link/getting-started/panelist-signature-validation
 */
export function inBrainPanelistSig(userId: string, panelistSecret: string): string {
  return base64Url(createHmac('sha256', panelistSecret).update(userId).digest());
}
