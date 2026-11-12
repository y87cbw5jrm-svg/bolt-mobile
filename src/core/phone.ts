/**
 * Normalise a phone number to E.164 (+31612345678). Numbers without a country
 * code are read as Dutch (06 12345678). Returns null for anything that isn't a
 * plausible phone number.
 */
export function normalizePhone(input: string, defaultCountryCode = '31'): string | null {
  let s = input.trim().replace(/\(0\)/g, '').replace(/[\s\-().]/g, '');
  if (s.startsWith('00')) s = `+${s.slice(2)}`;
  else if (s.startsWith('0')) s = `+${defaultCountryCode}${s.slice(1)}`;
  if (!/^\+[1-9]\d{7,14}$/.test(s)) return null;
  // Dutch numbers are always 9 digits after +31.
  if (s.startsWith('+31') && s.length !== 12) return null;
  return s;
}
