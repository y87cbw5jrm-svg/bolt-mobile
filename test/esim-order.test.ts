import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { openDatabase } from '../src/db.js';
import { ADMOB_UNIT, bornYearsAgo, harness, INTERNAL, signAdmobQuery, STAFF } from './helpers.js';

describe('buying the eSIM', () => {
  it('publishes the prices', async () => {
    const h = harness();
    assert.deepEqual((await h.app.inject({ method: 'GET', url: '/v1/pricing' })).json(), {
      currency: 'EUR',
      esimPriceCents: 500,
      premiumPriceCents: 2000,
      premiumDataMb: 10_000,
      physicalSimPriceCents: 750,
      replacementPriceCents: 500,
      replacementDelayHours: 24,
    });
  });

  it('a new member has no eSIM, no data and no network line until they pay', async () => {
    const h = harness();
    const m = await h.signup(17);
    assert.equal(m.esim, null);

    const me = (await h.app.inject({ method: 'GET', url: '/v1/me', headers: m.auth })).json();
    assert.deepEqual(me.esim, { state: 'unpaid', priceCents: 500, activationCode: null });
    assert.equal(me.bucketMb, 0);
    assert.equal(me.messagesLeftToday, 0);
    assert.equal(h.network.provisioned.size, 0);

    assert.equal((await h.app.inject({ method: 'POST', url: '/v1/me/views', headers: m.auth })).json().error, 'no_esim');
    assert.equal((await h.app.inject({ method: 'POST', url: '/v1/me/premium', headers: m.auth })).json().error, 'no_esim');
    // No ads either: without an eSIM the app can't even ask for one.
    assert.equal((await h.app.inject({ method: 'POST', url: '/v1/me/ad-ticket', headers: m.auth })).json().error, 'no_esim');
  });

  it('a failed payment changes nothing; a paid one creates the eSIM with welcome data', async () => {
    const h = harness();
    const m = await h.signup(17);

    const order = (await h.app.inject({ method: 'POST', url: '/v1/me/esim-order', headers: m.auth })).json();
    assert.equal(order.amountCents, 500);
    assert.match(order.checkoutUrl, /^https:\/\//);
    assert.deepEqual(h.payments.oneOffs.at(-1), { memberId: m.memberId, orderId: order.orderId, amountCents: 500, description: 'BOLT eSIM' });

    await h.app.inject({ method: 'POST', url: '/internal/order-events', headers: INTERNAL, payload: { eventId: 'e1', orderId: order.orderId, type: 'order.failed' } });
    assert.equal((await h.app.inject({ method: 'GET', url: '/v1/me', headers: m.auth })).json().esim.state, 'unpaid');

    await h.payOrder(m.auth);
    // Paid: now the bank check of age, and only then the eSIM.
    const paid = (await h.app.inject({ method: 'GET', url: '/v1/me', headers: m.auth })).json();
    assert.equal(paid.esim.state, 'age_check');
    assert.deepEqual(paid.ageCheck, { state: 'needed', triesLeft: 3 });
    assert.equal(h.network.provisioned.size, 0);
    await h.checkAge(m.auth, bornYearsAgo(17));
    const me = (await h.app.inject({ method: 'GET', url: '/v1/me', headers: m.auth })).json();
    assert.equal(me.esim.state, 'ready');
    assert.deepEqual(me.ageCheck, { state: 'done', triesLeft: 2 });
    assert.match(me.esim.activationCode, /^LPA:1\$/);
    assert.equal(me.bucketMb, 50);
    assert.equal(me.profile, 'FREE_1M');
    const sim = h.network.provisioned.get(m.memberId)!.simId;
    assert.equal(h.network.profiles.get(sim), 'FREE_1M');
    assert.equal(h.network.buckets.get(sim), 50 + 5, 'welcome data plus the hidden 32 kbit/s reserve');
  });

  it('a member who pays twice gets one eSIM, and the second payment is marked for a refund', async () => {
    const h = harness();
    const m = await h.signup(25);
    const a = (await h.app.inject({ method: 'POST', url: '/v1/me/esim-order', headers: m.auth })).json();
    const b = (await h.app.inject({ method: 'POST', url: '/v1/me/esim-order', headers: m.auth })).json();
    const paid = (orderId: string, eventId: string) =>
      h.app.inject({ method: 'POST', url: '/internal/order-events', headers: INTERNAL, payload: { eventId, orderId, type: 'order.paid' } });

    await paid(a.orderId, 'pa');
    assert.equal((await paid(a.orderId, 'pa')).json().duplicate, true);
    await paid(b.orderId, 'pb');
    await h.checkAge(m.auth, bornYearsAgo(25));

    assert.equal(h.network.provisioned.size, 1);
    const statuses = h.db.prepare('SELECT id, status FROM esim_orders ORDER BY created_at, id').all() as { id: string; status: string }[];
    assert.deepEqual(new Map(statuses.map((r) => [r.id, r.status])), new Map([[a.orderId, 'paid'], [b.orderId, 'refund_due']]));
    assert.equal((await h.app.inject({ method: 'POST', url: '/v1/me/esim-order', headers: m.auth })).json().error, 'already_ordered');
  });

  it('gives the eSIM away after the bank check when the price is set to 0 (development only)', async () => {
    const h = harness({ esimPriceCents: 0 });
    const m = await h.signup(20);
    assert.equal(m.esim, null, 'the age is checked first');
    assert.equal((await h.app.inject({ method: 'POST', url: '/v1/me/esim-order', headers: m.auth })).json().error, 'already_ordered');
    await h.checkAge(m.auth, bornYearsAgo(20));
    assert.ok(h.network.provisioned.get(m.memberId));
  });

  it('works end to end through Mollie, and an abandoned checkout leaves the order unpaid', async () => {
    const h = harness({}, { mollie: true });
    const m = await h.signup(16);
    const me = async () => (await h.app.inject({ method: 'GET', url: '/v1/me', headers: m.auth })).json();

    const abandoned = (await h.app.inject({ method: 'POST', url: '/v1/me/esim-order', headers: m.auth })).json();
    const first = h.mollieMock.lastPayment();
    assert.equal(abandoned.checkoutUrl, first._links?.checkout?.href);
    assert.equal(first.sequenceType, 'oneoff');
    assert.deepEqual(first.amount, { currency: 'EUR', value: '5.00' });
    assert.deepEqual(first.metadata, { memberId: m.memberId, orderId: abandoned.orderId, kind: 'esim_order' });
    h.mollieMock.setStatus(first.id, 'expired');
    await h.mollieWebhook(first.id);
    assert.equal((await me()).esim.state, 'unpaid');

    await h.app.inject({ method: 'POST', url: '/v1/me/esim-order', headers: m.auth });
    const second = h.mollieMock.lastPayment();
    await h.mollieWebhook(second.id); // still open
    assert.equal((await me()).esim.state, 'unpaid');
    h.mollieMock.setStatus(second.id, 'paid');
    await h.mollieWebhook(second.id);
    assert.equal((await me()).esim.state, 'age_check');
    await h.checkAge(m.auth, bornYearsAgo(16));
    assert.equal((await me()).esim.state, 'ready');
    assert.equal(h.mollieMock.customers.size, 1);
  });
});

describe('database file', () => {
  it('refuses a development database made by an older version instead of misreading it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bolt-db-'));
    const path = join(dir, 'old.db');
    const old = new DatabaseSync(path);
    old.exec('CREATE TABLE members (id TEXT PRIMARY KEY, sim_id TEXT NOT NULL)');
    old.close();
    try {
      assert.throws(() => openDatabase(path), /older version of BOLT/);
      const fresh = join(dir, 'new.db');
      openDatabase(fresh).close();
      openDatabase(fresh).close(); // reopening a current database is fine
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the eSIM\'s phone number', () => {
  it('is never stored, whether or not the network gives the eSIM one', async () => {
    const h = harness();
    const m = await h.join(20);
    assert.ok(m.esim.msisdn, 'this network gives eSIMs a number');
    const columns = (h.db.prepare("SELECT name FROM pragma_table_info('members')").all() as { name: string }[]).map((c) => c.name);
    assert.ok(!columns.some((c) => c.includes('msisdn')), 'no column for it');
    const tables = (h.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);
    const everything = tables.map((t) => JSON.stringify(h.db.prepare(`SELECT * FROM ${t}`).all())).join('\n');
    for (const form of [m.esim.msisdn!, m.esim.msisdn!.slice(3)]) assert.ok(!everything.includes(form), form);
    const data = (await h.app.inject({ method: 'GET', url: '/v1/me/export', headers: m.auth })).json();
    assert.ok(!JSON.stringify(data).includes(m.esim.msisdn!.slice(3)));
  });

  it('works the same for a data-only eSIM without one', async () => {
    const h = harness();
    h.network.numbers = false;
    const a = await h.join(17);
    const b = await h.join(30); // many members without a number: none clash
    assert.equal(a.esim.msisdn, null);

    const me = (await h.app.inject({ method: 'GET', url: '/v1/me', headers: a.auth })).json();
    assert.equal(me.esim.state, 'ready');
    assert.ok(me.bucketMb > 0);
    assert.equal((await h.app.inject({ method: 'GET', url: '/v1/me', headers: b.auth })).json().esim.state, 'ready');
    const detail = (await h.app.inject({ method: 'GET', url: `/admin/api/members/${a.memberId}`, headers: STAFF })).json();
    assert.equal(detail.status.memberId, a.memberId);
  });
});
