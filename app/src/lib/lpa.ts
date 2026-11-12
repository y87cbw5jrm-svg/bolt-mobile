export interface LpaCode {
  raw: string;
  /** Server the phone downloads the eSIM profile from. */
  smdpAddress: string;
  /** One-time code that picks this member's profile on that server. */
  matchingId: string;
}

/** Parse an eSIM activation code (GSMA SGP.22): LPA:1$<SM-DP+ address>$<matching ID>[$...]. */
export function parseLpa(code: string): LpaCode | null {
  const raw = code.trim();
  const m = /^LPA:1\$([^$\s]+)\$([^$\s]*)/i.exec(raw);
  if (!m || !m[1]) return null;
  return { raw, smdpAddress: m[1], matchingId: m[2] ?? '' };
}

/**
 * Apple's universal link for installing an eSIM from a code, without scanning a
 * QR (iOS 17.4 and later). Opening it on the iPhone starts the eSIM setup.
 */
export function appleEsimInstallUrl(code: string): string {
  return `https://esimsetup.apple.com/esim_qrcode_provisioning?carddata=${encodeURIComponent(code.trim())}`;
}
