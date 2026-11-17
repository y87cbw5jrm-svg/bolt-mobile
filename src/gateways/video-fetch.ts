import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';

/**
 * Downloads a sponsor's video once, when staff save a campaign with its link, so BOLT can serve its own copy. The
 * link is typed by staff, so the download is fenced in: HTTPS on the standard port only, a host name (no IP
 * addresses, no local names) that resolves only to public internet addresses, at most three redirects (each checked
 * the same way), a size limit and a time limit. That keeps it from reaching BOLT's own network.
 */

export type VideoFetcher = (url: string) => Promise<Buffer>;

export class VideoFetchError extends Error {}

type Lookup = (host: string) => Promise<{ address: string }[]>;

function publicV4(ip: string): boolean {
  const [a = 0, b = 0, c = 0] = ip.split('.').map(Number);
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false; // carrier-grade NAT
  if (a === 169 && b === 254) return false; // link-local, cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 192 && b === 0 && c === 0) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  return true;
}

/** Whether an address is on the public internet (not private, loopback, link-local, multicast or reserved). */
export function isPublicAddress(ip: string): boolean {
  if (isIP(ip) === 4) return publicV4(ip);
  if (isIP(ip) !== 6) return false;
  const x = ip.toLowerCase();
  if (x === '::' || x === '::1') return false;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(x);
  if (mapped) return publicV4(mapped[1]!);
  if (/^f[cd]/.test(x) || /^fe[89ab]/.test(x) || x.startsWith('ff')) return false;
  return true;
}

async function checkTarget(raw: string, lookup: Lookup): Promise<URL> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new VideoFetchError('not a link');
  }
  if (u.protocol !== 'https:') throw new VideoFetchError('only https:// links');
  if (u.username || u.password) throw new VideoFetchError('no names or passwords in the link');
  if (u.port && u.port !== '443') throw new VideoFetchError('only the standard https port');
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (isIP(host)) throw new VideoFetchError('a host name, not an IP address');
  if (!host.includes('.') || /\.(localhost|local|internal|lan|home|corp)$/.test(host)) throw new VideoFetchError('a host on the public internet');
  let addresses: { address: string }[];
  try {
    addresses = await lookup(host);
  } catch {
    throw new VideoFetchError('the host could not be found');
  }
  if (addresses.length === 0 || addresses.some((a) => !isPublicAddress(a.address))) throw new VideoFetchError('the host is not on the public internet');
  return u;
}

export function safeVideoFetcher(opts: { maxBytes: number; fetchImpl?: typeof fetch; lookup?: Lookup; timeoutMs?: number }): VideoFetcher {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const lookup: Lookup = opts.lookup ?? ((host) => dnsLookup(host, { all: true }));
  const timeoutMs = opts.timeoutMs ?? 60_000;
  return async (start) => {
    let url = start;
    for (let hop = 0; hop <= 3; hop++) {
      const target = await checkTarget(url, lookup);
      let res: Response;
      try {
        res = await fetchImpl(target.toString(), { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
      } catch {
        throw new VideoFetchError('the server could not be reached');
      }
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        if (!location) throw new VideoFetchError(`a redirect without an address (${res.status})`);
        url = new URL(location, target).toString();
        continue;
      }
      if (!res.ok || !res.body) throw new VideoFetchError(`the server answered ${res.status}`);
      if (Number(res.headers.get('content-length') ?? 0) > opts.maxBytes) throw new VideoFetchError('the file is too big');
      const chunks: Buffer[] = [];
      let size = 0;
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > opts.maxBytes) {
          await reader.cancel();
          throw new VideoFetchError('the file is too big');
        }
        chunks.push(Buffer.from(value));
      }
      return Buffer.concat(chunks);
    }
    throw new VideoFetchError('too many redirects');
  };
}
