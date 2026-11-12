import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { harness, HOUR, INTERNAL, STAFF } from './helpers.js';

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
  it('warns the current eSIM, waits 24 hours, then moves the line to a new eSIM', async () => {
    const h = harness();
    const m = await h.join(17);
    const oldSim = m.esim.simId;
    await requestAndPay(h, m.auth);

    const me = (await h.app.inject({ method: 'GET', url: '/v1/me', headers: m.auth })).json();
    assert.deepEqual(me.replacement, { state: 'waiting', effectiveAt: '2026-11-12T09:00:00.000Z' });
    const warning = h.network.sms.at(-1);
    assert.equal(warning?.simId, oldSim);
    assert.match(warning?.text ?? '', /A new eSIM was requested for your number\. This eSIM stops working on 12 Nov, 10:00/);

    h.clock.advance(23 * HOUR);
    assert.equal((await h.bolt.tick()).replacements, 0, 'still waiting');

    h.clock.advance(2 * HOUR);
    assert.equal((await h.bolt.tick()).replacements, 1);
    const after = (await h.app.inject({ method: 'GET', url: '/v1/me', headers: m.auth })).json();
    assert.equal(after.replacement, null);
    assert.equal(after.boltNumber, m.esim.msisdn, 'same number');
    assert.match(after.esim.activationCode, /NEW-/);
    assert.ok(h.network.terminated.has(oldSim));
    const newSim = h.network.replaced.get(oldSim)!.simId;
    assert.equal(h.network.profiles.get(newSim), 'FREE_1M');
    assert.equal(h.network.buckets.get(newSim), 50, 'data balance moves with the line');
  });

  it('can be stopped by whoever holds the current eSIM, and the payment is marked for a refund', async () => {
    const h = harness();
    const m = await h.join(20);
    await h.app.inject({ method: 'POST', url: '/v1/me/recovery-phone', headers: m.auth, payload: { phoneNumber: '06 55555555' } });
    const code = /(\d{6})/.exec(h.sms.sent.at(-1)!.text)![1]!;
    const challengeId = (h.db.prepare("SELECT id FROM challenges WHERE purpose = 'recovery_phone'").get() as { id: string }).id;
    await h.app.inject({ method: 'POST', url: '/v1/me/recovery-phone/verify', headers: m.auth, payload: { challengeId, code } });

    // Someone with the recovery number logs in and asks for a new eSIM...
    const start = await h.app.inject({ method: 'POST', url: '/v1/login/start', payload: { boltNumber: m.esim.msisdn, via: 'recovery' } });
    const attackerCode = /(\d{6})/.exec(h.sms.sent.at(-1)!.text)![1]!;
    const attacker = (await h.app.inject({ method: 'POST', url: '/v1/login/verify', payload: { challengeId: start.json().challengeId, code: attackerCode } })).json();
    const orderId = await requestAndPay(h, { authorization: `Bearer ${attacker.token}` });

    // ...but the real owner still has the phone: they get the warning, log in with a code on the eSIM and stop it.
    const own = await h.app.inject({ method: 'POST', url: '/v1/login/start', payload: { boltNumber: m.esim.msisdn, via: 'bolt' } });
    const ownCode = /(\d{6})/.exec(h.network.sms.at(-1)!.text)![1]!;
    const owner = (await h.app.inject({ method: 'POST', url: '/v1/login/verify', payload: { challengeId: own.json().challengeId, code: ownCode } })).json();
    const stopped = await h.app.inject({ method: 'POST', url: '/v1/me/esim-replacement/cancel', headers: { authorization: `Bearer ${owner.token}` } });
    assert.equal(stopped.json().replacement, null);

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
