import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { harness, HOUR, STAFF } from './helpers.js';

const DAY = 24 * HOUR;
type H = ReturnType<typeof harness>;

async function watchOne(h: H, auth: Record<string, string>) {
  const v = (await h.app.inject({ method: 'POST', url: '/v1/me/views', headers: auth })).json();
  h.clock.advance(15_000);
  await h.app.inject({ method: 'POST', url: `/v1/me/views/${v.viewId}/complete`, headers: auth, payload: { viewToken: v.viewToken } });
}

describe('download my data', () => {
  it('gives the member everything BOLT holds about them', async () => {
    const h = harness();
    const m = await h.join(17);
    await watchOne(h, m.auth);
    const res = await h.app.inject({ method: 'GET', url: '/v1/me/export', headers: m.auth });
    assert.equal(res.statusCode, 200);
    assert.match(String(res.headers['content-disposition']), /bolt-my-data\.json/);
    const data = res.json();
    assert.equal(data.member.id, m.memberId);
    assert.equal(data.member.boltNumber, undefined, 'BOLT keeps no phone number');
    assert.match(data.member.birthDate, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(data.esimOrders[0].status, 'paid');
    assert.equal(data.sponsoredMessages.length, 1);
    assert.ok(data.dataEarned.some((c: { source: string }) => c.source === 'welcome'));
    assert.equal((await h.app.inject({ method: 'GET', url: '/v1/me/export' })).statusCode, 401);
  });
});

describe('delete my account', () => {
  it('stops premium, ends the line, erases personal data and keeps the payment records', async () => {
    const h = harness();
    const m = await h.join(25);
    await watchOne(h, m.auth);
    await h.payment(m.memberId, 'pay-1', 'payment.succeeded', '2026-12-11T09:00:00Z');

    assert.equal((await h.app.inject({ method: 'DELETE', url: '/v1/me', headers: m.auth, payload: { confirm: 'yes' } })).statusCode, 400);
    const res = await h.app.inject({ method: 'DELETE', url: '/v1/me', headers: m.auth, payload: { confirm: 'DELETE' } });
    assert.deepEqual(res.json(), { deleted: true });

    assert.deepEqual(h.payments.cancellations, [m.memberId]);
    assert.ok(h.network.terminated.has(m.esim.simId));
    assert.equal((await h.app.inject({ method: 'GET', url: '/v1/me', headers: m.auth })).statusCode, 401);

    const row = h.db
      .prepare('SELECT birth_date_enc, sim_id, recovery_code_hash, push_token_enc, deleted_at FROM members WHERE id = ?')
      .get(m.memberId) as Record<string, unknown>;
    assert.equal(row.birth_date_enc, null);
    assert.equal(row.sim_id, null);
    assert.equal(row.recovery_code_hash, null, 'the recovery code no longer logs in');
    assert.equal(row.push_token_enc, null);
    assert.ok(row.deleted_at);

    // Kept for the tax rules, under the anonymous id.
    assert.equal((h.db.prepare('SELECT COUNT(*) AS n FROM esim_orders WHERE member_id = ?').get(m.memberId) as { n: number }).n, 1);
    const kept = h.db.prepare('SELECT type FROM payment_events WHERE member_id = ? ORDER BY received_at, type').all(m.memberId) as { type: string }[];
    assert.deepEqual(kept.map((e) => e.type).sort(), ['order.paid', 'payment.succeeded']);
    // Which messages they watched is gone; the sponsor's counts, which never named them, stay.
    assert.equal((h.db.prepare('SELECT COUNT(*) AS n FROM views').get() as { n: number }).n, 0);
    assert.equal((h.db.prepare('SELECT SUM(finished) AS n FROM campaign_stats').get() as { n: number }).n, 1);
    const events = h.db.prepare('SELECT type FROM events WHERE member_id = ?').all(m.memberId) as { type: string }[];
    assert.deepEqual(events.map((e) => e.type), ['member.deleted']);

    const search = (await h.app.inject({ method: 'GET', url: `/admin/api/members?q=${encodeURIComponent(m.memberId)}`, headers: STAFF })).json();
    assert.deepEqual(search, []);
    const dash = (await h.app.inject({ method: 'GET', url: '/admin/api/dashboard', headers: STAFF })).json();
    assert.equal(dash.members.total, 0);
  });

  it('deletes nothing if the line cannot be ended', async () => {
    const h = harness();
    const m = await h.join(20);
    h.network.down = true;
    const res = await h.app.inject({ method: 'DELETE', url: '/v1/me', headers: m.auth, payload: { confirm: 'DELETE' } });
    assert.equal(res.json().error, 'network_unavailable');
    h.network.down = false;
    assert.equal((await h.app.inject({ method: 'GET', url: '/v1/me', headers: m.auth })).statusCode, 200);
  });
});

describe('retention', () => {
  it('removes old passkey challenges, unpaid sign-ups, old view links and old history, and leaves the rest', async () => {
    const h = harness();
    const paid = await h.join(20);
    await watchOne(h, paid.auth);
    const unpaid = await h.signup(20);
    await h.app.inject({ method: 'POST', url: '/v1/me/esim-order', headers: unpaid.auth }); // started, never paid
    await h.app.inject({ method: 'POST', url: '/v1/login/passkey/options' }); // a login started and never finished

    assert.deepEqual(h.privacy.runRetention(), { challenges: 0, views: 0, sponsoredWeeks: 0, events: 0, abandonedSignups: 0 });

    h.clock.advance(31 * DAY);
    const removed = h.privacy.runRetention();
    assert.equal(removed.challenges, 1);
    assert.equal(removed.abandonedSignups, 1);
    assert.equal((await h.app.inject({ method: 'GET', url: '/v1/me', headers: unpaid.auth })).statusCode, 401);
    assert.equal((await h.app.inject({ method: 'GET', url: '/v1/me', headers: paid.auth })).statusCode, 200);

    h.clock.advance(60 * DAY);
    const later = h.privacy.runRetention();
    assert.equal(later.views, 1);
    assert.ok(later.events > 0, 'the member history goes after 90 days too');
    // So does what they earned, and from what, by day.
    assert.equal((h.db.prepare('SELECT COUNT(*) AS n FROM credits WHERE member_id = ?').get(paid.memberId) as { n: number }).n, 0);
    const [campaign] = (await h.app.inject({ method: 'GET', url: '/admin/api/campaigns', headers: STAFF })).json();
    assert.equal(campaign.finished, 1, 'sponsor counts survive');
    assert.equal((await h.app.inject({ method: 'GET', url: '/v1/me', headers: paid.auth })).json().esim.state, 'ready', 'the member keeps their data and line');
  });
});
