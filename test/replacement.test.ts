import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { noticeText } from '../src/core/messages.js';
import { harness, HOUR, INTERNAL, STAFF } from './helpers.js';
import { PasskeyDevice } from './passkey-device.js';

type H = ReturnType<typeof harness>;

/** Request a replacement and pay for it as the payment provider would report. */
async function requestAndPay(h: H, auth: Record<string, string>, eventId = 'rp-1') {
  const res = await h.app.inject({ method: 'POST', url: '/v1/me/esim-replacement', headers: auth });
  assert.equal(res.statusCode, 201, res.body);
  const { orderId, amountCents } = res.json();
  assert.equal(amountCents, 500);
  await h.app.inject({ method: 'POST', url: '/internal/order-events', headers: INTERNAL, payload: { eventId, orderId, type: 'order.paid', paymentRef: 'tr_rep' } });
  return orderId as string;
}

describe('new eSIM after a lost phone', () => {
  it('warns the logged-in phone, waits 24 hours, then moves the line to a new eSIM', async () => {
    const h = harness();
    const m = await h.join(17);
    const oldSim = m.esim.simId;
    await requestAndPay(h, m.auth);

    const me = (await h.app.inject({ method: 'GET', url: '/v1/me', headers: m.auth })).json();
    assert.deepEqual(me.replacement, { state: 'waiting', effectiveAt: '2026-11-12T09:00:00.000Z' });
    assert.deepEqual(h.push.sent.at(-1), { token: m.pushToken, ...noticeText({ kind: 'replacementRequested', when: '12 Nov, 10:00' }, 'en') });

    h.clock.advance(23 * HOUR);
    assert.equal((await h.bolt.tick()).replacements, 0, 'still waiting');

    h.clock.advance(2 * HOUR);
    assert.equal((await h.bolt.tick()).replacements, 1);
    const after = (await h.app.inject({ method: 'GET', url: '/v1/me', headers: m.auth })).json();
    assert.equal(after.replacement, null);
    const row = h.db.prepare('SELECT msisdn_idx FROM members WHERE id = ?').get(m.memberId) as { msisdn_idx: string };
    assert.equal(row.msisdn_idx, h.vault.index('msisdn', m.esim.msisdn), 'same line');
    assert.match(after.esim.activationCode, /NEW-/);
    assert.ok(h.network.terminated.has(oldSim));
    const newSim = h.network.replaced.get(oldSim)!.simId;
    assert.equal(h.network.profiles.get(newSim), 'FREE_1M');
    assert.equal(h.network.buckets.get(newSim), 50 + 5, 'data balance, reserve included, moves with the line');
  });

  it('can be stopped by the real owner with their passkey, and the payment is marked for a refund', async () => {
    const h = harness();
    const m = await h.join(20);
    const phone = new PasskeyDevice();
    const { challengeId, options } = (await h.app.inject({ method: 'POST', url: '/v1/me/passkeys/options', headers: m.auth })).json();
    await h.app.inject({ method: 'POST', url: '/v1/me/passkeys', headers: m.auth, payload: { challengeId, response: phone.create(options) } });

    // Someone who found the recovery code logs in and asks for a new eSIM...
    const attacker = (await h.app.inject({ method: 'POST', url: '/v1/login/recovery-code', payload: { code: m.recoveryCode } })).json();
    const orderId = await requestAndPay(h, { authorization: `Bearer ${attacker.token}` });

    // ...the owner's phone was told straight away that the account was opened elsewhere...
    assert.deepEqual(h.push.sent.find((n) => n.token === m.pushToken), { token: m.pushToken, ...noticeText({ kind: 'loggedInElsewhere' }, 'en') });

    // ...so they log in with their passkey, which logs the other phone out, and stop it within the 24 hours.
    const login = (await h.app.inject({ method: 'POST', url: '/v1/login/passkey/options' })).json();
    const owner = (await h.app.inject({ method: 'POST', url: '/v1/login/passkey', payload: { challengeId: login.challengeId, response: phone.get(login.options) } })).json();
    const stopped = await h.app.inject({ method: 'POST', url: '/v1/me/esim-replacement/cancel', headers: { authorization: `Bearer ${owner.token}` } });
    assert.equal(stopped.json().replacement, null);
    assert.equal((await h.app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${attacker.token}` } })).statusCode, 401);

    h.clock.advance(25 * HOUR);
    assert.equal((await h.bolt.tick()).replacements, 0);
    assert.equal(h.network.replaced.size, 0);
    const refunds = (await h.app.inject({ method: 'GET', url: '/admin/api/refunds', headers: STAFF })).json();
    assert.deepEqual(refunds.map((r: { id: string }) => r.id), [orderId]);
  });

  it('allows one waiting replacement at a time, and none without an eSIM', async () => {
    const h = harness();
    const m = await h.join(20);
    await requestAndPay(h, m.auth);
    assert.equal((await h.app.inject({ method: 'POST', url: '/v1/me/esim-replacement', headers: m.auth })).json().error, 'replacement_pending');

    const unpaid = await h.signup(20);
    assert.equal((await h.app.inject({ method: 'POST', url: '/v1/me/esim-replacement', headers: unpaid.auth })).json().error, 'no_esim');
  });

  it('is retried on the next tick if the network is down when it is due', async () => {
    const h = harness({ replacementPriceCents: 0 });
    const m = await h.join(20);
    const res = (await h.app.inject({ method: 'POST', url: '/v1/me/esim-replacement', headers: m.auth })).json();
    assert.equal(res.checkoutUrl, null, 'free replacements skip the payment');
    h.clock.advance(25 * HOUR);
    h.network.down = true;
    assert.equal((await h.bolt.tick()).replacements, 0);
    h.network.down = false;
    assert.equal((await h.bolt.tick()).replacements, 1);
  });

  it('does not count as the first eSIM order', async () => {
    const h = harness();
    const m = await h.join(20);
    await requestAndPay(h, m.auth);
    const me = (await h.app.inject({ method: 'GET', url: '/v1/me', headers: m.auth })).json();
    assert.equal(me.esim.state, 'ready');
    assert.equal((await h.app.inject({ method: 'POST', url: '/v1/me/esim-order', headers: m.auth })).json().error, 'already_ordered');
  });
});
