import { createHash } from 'node:crypto';

/**
 * A sponsored week's banner: the sponsor's ad that stays on the member's home screen for the whole week. BOLT
 * serves it from its own server, so the sponsor never learns who looks at it (as with everything else, sponsors
 * only see totals by age group, gender and country).
 *
 * Only plain bitmap images (PNG, JPEG, WebP) are accepted, recognised by their first bytes rather than by what the
 * uploader says: never SVG or anything that can carry a script. Small, so it costs members almost no data, and
 * wide (about 3:1, for example 1200 × 400), so it fits the card in the app.
 */

export type BannerType = 'image/png' | 'image/jpeg' | 'image/webp';

export const BANNER_MAX_BYTES = 150_000;
export const BANNER_TEXT_MAX = 90;
const MIN_WIDTH = 600;
const MAX_WIDTH = 2400;
const MIN_RATIO = 2;
const MAX_RATIO = 4;

export interface BannerImage {
  contentType: BannerType;
  width: number;
  height: number;
  /** Short hash of the bytes: in the banner's URL, so a new banner is never mixed up with a cached old one. */
  hash: string;
}

/** What kind of image the bytes are, and how big, or null if they aren't a PNG, JPEG or WebP BOLT can read. */
export function imageInfo(buf: Buffer): { contentType: BannerType; width: number; height: number } | null {
  // PNG: signature, then the IHDR chunk with width and height.
  if (buf.length >= 24 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) && buf.toString('latin1', 12, 16) === 'IHDR') {
    return { contentType: 'image/png', width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  // JPEG: walk the segments to the frame header (SOFn).
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) return null;
      const marker = buf[i + 1]!;
      if (marker === 0xff) {
        i += 1;
        continue;
      }
      const sof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (sof) return { contentType: 'image/jpeg', width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
      if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
        i += 2;
        continue;
      }
      i += 2 + buf.readUInt16BE(i + 2);
    }
    return null;
  }
  // WebP: RIFF container, then a VP8, VP8L or VP8X chunk.
  if (buf.length >= 30 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') {
    const chunk = buf.toString('latin1', 12, 16);
    if (chunk === 'VP8 ') return { contentType: 'image/webp', width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    if (chunk === 'VP8L') {
      const bits = buf.readUInt32LE(21);
      return { contentType: 'image/webp', width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    if (chunk === 'VP8X') return { contentType: 'image/webp', width: buf.readUIntLE(24, 3) + 1, height: buf.readUIntLE(27, 3) + 1 };
  }
  return null;
}

/** Checks a banner and its text. Returns what's wrong, or the image's details. */
export function checkBanner(data: Buffer, text: string | null): { ok: true; image: BannerImage } | { ok: false; problem: string } {
  if (data.length === 0 || data.length > BANNER_MAX_BYTES) return { ok: false, problem: `The banner must be at most ${BANNER_MAX_BYTES / 1000} kB.` };
  const info = imageInfo(data);
  if (!info) return { ok: false, problem: 'The banner must be a PNG, JPEG or WebP image.' };
  const ratio = info.width / Math.max(1, info.height);
  if (info.width < MIN_WIDTH || info.width > MAX_WIDTH || ratio < MIN_RATIO || ratio > MAX_RATIO) {
    return { ok: false, problem: `The banner must be ${MIN_WIDTH} to ${MAX_WIDTH} pixels wide and 2 to 4 times as wide as high (1200 × 400 works best); this one is ${info.width} × ${info.height}.` };
  }
  if (text !== null && (text.length > BANNER_TEXT_MAX || /[\u0000-\u001f\u007f]/.test(text))) {
    return { ok: false, problem: `The text must be one line of at most ${BANNER_TEXT_MAX} characters.` };
  }
  return { ok: true, image: { ...info, hash: createHash('sha256').update(data).digest('base64url').slice(0, 16) } };
}
