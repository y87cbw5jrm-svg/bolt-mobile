import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Check a BitLabs callback. BitLabs appends `&hash=` to every callback: the hex HMAC-SHA1 of the whole URL it
 * called (scheme, host, path and query, exactly as sent), keyed with the app secret. Returns the query
 * parameters of the signed part, or null if the signature is missing or wrong.
 *
 * https://developer.bitlabs.ai/docs/securing-callbacks-through-hashing
 */
export function verifyBitlabsUrl(url: string, appSecret: string): URLSearchParams | null {
  const at = url.lastIndexOf('&hash=');
  if (at < 0 || !appSecret) return null;
  const signed = url.slice(0, at);
  const given = url.slice(at + '&hash='.length);
  if (!/^[0-9a-f]{40}$/i.test(given)) return null;
  const expected = createHmac('sha1', appSecret).update(signed).digest();
  if (!timingSafeEqual(expected, Buffer.from(given, 'hex'))) return null;
  const q = signed.indexOf('?');
  return new URLSearchParams(q < 0 ? '' : signed.slice(q + 1));
}

/** Sign a URL the way BitLabs does. For tests and for checking a callback set-up by hand. */
export function signBitlabsUrl(url: string, appSecret: string): string {
  return `${url}&hash=${createHmac('sha1', appSecret).update(url).digest('hex')}`;
}
