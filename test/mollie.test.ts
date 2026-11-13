import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { noticeText } from '../src/core/messages.js';
import { addOneMonth, euros } from '../src/gateways/mollie.js';
import { harness, HOUR } from './helpers.js';

const DAY = 24 * HOUR;

describe('Mollie helpers', () => {
  it('formats amounts the way Mollie wants them', () => {
    assert.deepEqual(euros(2000), { currency: 'EUR', value: '20.00' });
    assert.deepEqual(euros(1999), { currency: 'EUR', value: '19.99' });
  });

  it('adds calendar months, clamping to shorter months', () => {
    assert.equal(addOneMonth('2026-11-11T09:00:00.000Z'), '2026-12-11T09:00:00.000Z');
    assert.equal(addOneMonth('2027-01-31T09:00:00.000Z'), '2027-02-28T09:00:00.000Z');
    assert.equal(addOneMonth('2026-12-15T23:00:00.000Z'), '2027-01-15T23:00:00.000Z');
  });
});

describe('premium through Mollie', () => {
  it('checkout, monthly debit, a failed debit, a retry, and cancelling', async () => {
    const h = harness({}, { mollie: true });
    const mock = h.mollieMock;
    const m = await h.join(25);
    const me = async () => (await h.app.inject({ method: 'GET', url: '/v1/me', headers: m.auth })).json();

    // 1. Checkout: a "first" payment for a new Mollie customer, webhook pointing back at BOLT.
    const start = (await h.app.inject({ method: 'POST', url: '/v1/me/premium', headers: m.auth })).json();
    assert.match(start.checkoutUrl, /^https:\/\/www\.mollie\.com\/checkout\//);
    const first = mock.lastPayment();
    assert.equal(first.sequenceType, 'first');
    assert.deepEqual(first.amount, { currency: 'EUR', value: '20.00' });
    assert.equal(first.webhookUrl, `${h.config.publicBaseUrl}/v1/webhooks/mollie`);
    assert.equal(mock.customers.size, 1);

    // Webhook while the checkout is still open: nothing changes.
    assert.equal((await h.mollieWebhook(first.id)).statusCode, 200);
    assert.equal((await me()).plan, 'free');

    // 2. Paid: premium starts and a monthly subscription is created from next month.
    mock.setStatus(first.id, 'paid');
    await h.mollieWebhook(first.id);
    assert.equal((await me()).plan, 'premium');
    assert.equal(h.network.profiles.get(m.esim.simId), 'PREMIUM_MAX');
    const [sub] = [...mock.subscriptions.values()];
    assert.ok(sub);
    assert.equal(sub.startDate, '2026-12-11');
    assert.equal(sub.interval, '1 month');

    // Mollie delivers the same webhook again: no second subscription.
    await h.mollieWebhook(first.id);
    assert.equal(mock.subscriptions.size, 1);

    // 3. A month later the debit is created but still settling: premium holds.
    h.clock.advance(30 * DAY);
    const renewal = mock.chargeSubscription(sub.id);
    await h.mollieWebhook(renewal);
    await h.bolt.tick();
    let status = await me();
    assert.equal(status.plan, 'premium');
    assert.equal(status.renewalPending, true);

    // 4. The bank refuses it: free right away, one text, retry tomorrow.
    h.clock.advance(3 * DAY);
    mock.setStatus(renewal, 'failed');
    await h.mollieWebhook(renewal);
    status = await me();
    assert.equal(status.plan, 'free');
    assert.equal(status.subscription, 'past_due');
    assert.deepEqual(h.push.sent.map((s) => s.title), [noticeText({ kind: 'paymentFailed' }, 'en').title]);

    // 5. BOLT retries on the mandate. The retry is idempotent and, once paid, premium is back.
    h.clock.advance(DAY);
    assert.equal((await h.bolt.tick()).retries, 1);
    const retry = mock.lastPayment();
    assert.equal(retry.sequenceType, 'recurring');
    assert.equal(mock.requests.at(-1)?.idempotencyKey, `retry:${m.memberId}:1`);
    mock.setStatus(retry.id, 'paid');
    await h.mollieWebhook(retry.id);
    status = await me();
    assert.equal(status.plan, 'premium');
    assert.equal(status.premiumUntil, addOneMonth(retry.createdAt));
    assert.equal(h.push.sent.at(-1)?.title, noticeText({ kind: 'paymentRecovered' }, 'en').title);

    // 6. Cancel: Mollie stops charging, premium runs to the end of the paid month.
    const cancelled = (await h.app.inject({ method: 'DELETE', url: '/v1/me/premium', headers: m.auth })).json();
    assert.equal(cancelled.subscription, 'cancelled');
    assert.equal(cancelled.plan, 'premium');
    assert.equal(mock.subscriptions.get(sub.id)?.status, 'canceled');
  });

  it('ignores forged, unknown and abandoned payments', async () => {
    const h = harness({}, { mollie: true });
    const m = await h.join(25);

    assert.equal((await h.mollieWebhook('tr_doesnotexist')).statusCode, 200);
    assert.equal((await h.mollieWebhook('../../customers')).statusCode, 200);

    await h.app.inject({ method: 'POST', url: '/v1/me/premium', headers: m.auth });
    const first = h.mollieMock.lastPayment();
    h.mollieMock.setStatus(first.id, 'expired');
    await h.mollieWebhook(first.id);

    const me = (await h.app.inject({ method: 'GET', url: '/v1/me', headers: m.auth })).json();
    assert.equal(me.plan, 'free');
    assert.equal(me.subscription, null, 'an abandoned checkout is not a failed payment');
    assert.equal(h.push.sent.length, 0);
  });

  it('a parent pays for an under-18, on the same Mollie customer if they try again', async () => {
    const h = harness({}, { mollie: true });
    const m = await h.join(17);
    const res = (await h.app.inject({ method: 'POST', url: '/v1/me/premium', headers: m.auth })).json();
    assert.equal(res.payer, 'parent');
    await h.app.inject({ method: 'POST', url: '/v1/me/premium', headers: m.auth });
    assert.equal(h.mollieMock.customers.size, 1);
    assert.deepEqual(h.mollieMock.lastPayment().metadata, { memberId: m.memberId, payer: 'parent' });
  });
});
