import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { RateLimiter } from '../src/rate-limit.js';
import { bornYearsAgo, harness } from './helpers.js';

describe('rate limiter', () => {
  it('allows the limit within the window, then says when to come back', () => {
    let now = 0;
    const limiter = new RateLimiter(() => now);
    const limit = { max: 3, windowMs: 60_000 };
    for (let i = 0; i < 3; i++) assert.deepEqual(limiter.take('k', limit), { ok: true });
    now = 20_000;
    assert.deepEqual(limiter.take('k', limit), { ok: false, retryAfterSec: 40 });
    assert.deepEqual(limiter.take('other', limit), { ok: true }, 'each sender has its own count');
    now = 60_001;
    assert.deepEqual(limiter.take('k', limit), { ok: true });
  });
});

describe('per-sender limits on the API', () => {
  const signup = (h: ReturnType<typeof harness>, extra: Record<string, unknown> = {}) =>
    h.app.inject({ method: 'POST', url: '/v1/members', payload: { birthDate: bornYearsAgo(20) }, ...extra });

  it('limits sign-ups per IP address, without affecting other addresses', async () => {
    const h = harness();
    for (let i = 0; i < 10; i++) assert.equal((await signup(h)).statusCode, 201);
    const blocked = await signup(h);
    assert.equal(blocked.statusCode, 429);
    assert.equal(blocked.json().error, 'rate_limited');
    assert.ok(Number(blocked.headers['retry-after']) > 0);
    assert.equal((await signup(h, { remoteAddress: '10.0.0.2' })).statusCode, 201);
  });

  it('ignores forwarded addresses unless a proxy is configured, so they cannot be forged', async () => {
    const direct = harness();
    for (let i = 0; i < 10; i++) await signup(direct, { headers: { 'x-forwarded-for': `203.0.113.${i}` } });
    assert.equal((await signup(direct, { headers: { 'x-forwarded-for': '203.0.113.99' } })).statusCode, 429);

    const proxied = harness({ trustProxy: true });
    for (let i = 0; i < 12; i++) {
      assert.equal((await signup(proxied, { headers: { 'x-forwarded-for': `203.0.113.${i}` } })).statusCode, 201);
    }
  });

  it('limits recovery-code guesses per IP address', async () => {
    const h = harness();
    for (let i = 0; i < 30; i++) {
      const res = await h.app.inject({ method: 'POST', url: '/v1/login/recovery-code', payload: { code: `AAAAA-AAAAA-AAAAA-AAA${String(i).padStart(2, '0')}` } });
      assert.equal(res.statusCode, 400);
    }
    const res = await h.app.inject({ method: 'POST', url: '/v1/login/recovery-code', payload: { code: 'AAAAA-AAAAA-AAAAA-AAAAA' } });
    assert.equal(res.json().error, 'rate_limited');
  });
});
