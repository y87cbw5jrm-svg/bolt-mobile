import { createHash } from 'node:crypto';

/**
 * Sponsor videos. BOLT keeps its own copy of each one and serves it from its own server: the app never contacts a
 * sponsor's server, so a sponsor can't see who watched or when (sponsors only get totals by age group, gender and
 * country). Only MP4, recognised by its bytes, which every phone plays.
 */

export const VIDEO_MAX_BYTES = 25_000_000;

export function checkVideo(data: Buffer): { ok: true; contentType: 'video/mp4'; hash: string } | { ok: false; problem: string } {
  if (data.length === 0 || data.length > VIDEO_MAX_BYTES) return { ok: false, problem: `The video must be at most ${VIDEO_MAX_BYTES / 1_000_000} MB.` };
  // An MP4 file starts with its size and the "ftyp" box.
  if (data.length < 12 || data.toString('latin1', 4, 8) !== 'ftyp') return { ok: false, problem: 'The video must be an MP4 file.' };
  return { ok: true, contentType: 'video/mp4', hash: createHash('sha256').update(data).digest('base64url').slice(0, 16) };
}
