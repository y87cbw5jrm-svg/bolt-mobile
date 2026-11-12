import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import { harness } from './helpers.js';

describe('HTTP protections', () => {
  it('sends browser protections on every response', async () => {
    const h = harness();
    const res = await h.app.inject({ method: 'GET', url: '/health' });
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.equal(res.headers['x-frame-options'], 'DENY');
    assert.equal(res.headers['referrer-policy'], 'no-referrer');
    assert.match(String(res.headers['strict-transport-security']), /max-age=\d+/);
  });

  it('never lets personal data be cached, including error answers', async () => {
    const h = harness();
    const m = await h.join(20);
    assert.equal((await h.app.inject({ method: 'GET', url: '/v1/me', headers: m.auth })).headers['cache-control'], 'no-store');
    assert.equal((await h.app.inject({ method: 'GET', url: '/v1/me' })).headers['cache-control'], 'no-store');
    assert.equal((await h.app.inject({ method: 'GET', url: '/admin/api/dashboard' })).headers['cache-control'], 'no-store');
  });

  it('lets the console pages run only their own script', async () => {
    const h = harness();
    for (const url of ['/admin', '/sponsor']) {
      const res = await h.app.inject({ method: 'GET', url });
      const csp = String(res.headers['content-security-policy']);
      const script = /<script>([\s\S]*?)<\/script>/.exec(res.body)![1]!;
      const hash = createHash('sha256').update(script).digest('base64');
      assert.ok(csp.includes(`script-src 'sha256-${hash}'`), `${url} allows exactly its own script`);
      assert.ok(!/script-src[^;]*unsafe-inline/.test(csp), 'no inline scripts in general');
      assert.match(csp, /frame-ancestors 'none'/);
      assert.match(csp, /connect-src 'self'/);
    }
  });

  it('refuses oversized requests', async () => {
    const h = harness();
    const res = await h.app.inject({ method: 'POST', url: '/v1/members', payload: { birthDate: '2000-01-01', parentalConsentRef: 'x'.repeat(70_000) } });
    assert.equal(res.statusCode, 413);
  });
});
