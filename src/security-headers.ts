import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

/**
 * Browser-facing protections on every response, and a strict Content Security
 * Policy for the two HTML pages (staff console, sponsor portal): only their
 * own inline script may run, identified by its hash, and they can talk to
 * this server only.
 */

/** SHA-256 hashes (base64) of a page's inline scripts, for script-src. */
export function inlineScriptHashes(html: string): string[] {
  return [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => createHash('sha256').update(m[1] ?? '').digest('base64'));
}

export function pageCsp(html: string): string {
  const scripts = inlineScriptHashes(html).map((h) => `'sha256-${h}'`);
  return [
    "default-src 'none'",
    `script-src ${scripts.join(' ')}`,
    // Inline style attributes only; styles can't run code.
    "style-src 'unsafe-inline'",
    "connect-src 'self'",
    "img-src 'self' data: blob:",
    // The staff console previews sponsor videos from this server.
    "media-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

/** Paths whose responses can hold personal or business data: never stored by browsers or proxies. */
const PRIVATE_PREFIXES = ['/v1/', '/admin', '/sponsor', '/internal/'];

export function registerSecurityHeaders(app: FastifyInstance) {
  app.addHook('onSend', async (req, reply, payload) => {
    reply
      .header('strict-transport-security', 'max-age=63072000; includeSubDomains')
      .header('x-content-type-options', 'nosniff')
      .header('x-frame-options', 'DENY')
      .header('referrer-policy', 'no-referrer')
      .header('cross-origin-opener-policy', 'same-origin')
      .header('permissions-policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
    if (PRIVATE_PREFIXES.some((p) => req.url.startsWith(p))) reply.header('cache-control', 'no-store');
    return payload;
  });
}
