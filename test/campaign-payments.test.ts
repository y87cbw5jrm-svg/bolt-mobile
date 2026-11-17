import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { harness, STAFF } from './helpers.js';

type H = ReturnType<typeof harness>;

/** Watch one sponsored message to the end. */
async function watch(h: H, auth: Record<string, string>) {
  const start = await h.app.inject({ method: 'POST', url: '/v1/me/views', headers: auth });
  if (start.statusCode !== 201) return start;
  const v = start.json();
  h.clock.advance(v.campaign.durationSec * 1000);
  return h.app.inject({ method: 'POST', url: `/v1/me/views/${v.viewId}/complete`, headers: auth, payload: { viewToken: v.viewToken } });
}

describe('money sponsors owe BOLT', () => {
  it("pauses a campaign whose sponsor owes the limit, and runs it again once they've paid", async () => {
    // The most a sponsor may owe: €3. The test campaign pays €2 per finished message (€2,000 per 1,000).
    const h = harness({ unpaidCampaignLimitCents: 300 });
    h.db.exec("DELETE FROM campaign_videos WHERE campaign_id = 'cmp_beer'; DELETE FROM campaigns WHERE id = 'cmp_beer'");
    const m = await h.join(20);
    const bikes = () => h.campaigns.get('cmp_bikes');

    assert.equal((await watch(h, m.auth)).statusCode, 200);
    assert.deepEqual([bikes().state, bikes().owedCents], ['running', 200]);
    assert.equal((await watch(h, m.auth)).statusCode, 200);
    assert.deepEqual([bikes().state, bikes().owedCents], ['awaiting_payment', 400]);

    // Waiting: not shown to members.
    const me = async () => (await h.app.inject({ method: 'GET', url: '/v1/me', headers: m.auth })).json();
    assert.equal((await me()).rewardMbPerMessage, 0);
    assert.notEqual((await h.app.inject({ method: 'POST', url: '/v1/me/views', headers: m.auth })).statusCode, 201);

    // The sponsor paid €4: it runs again.
    const pay = (id: string, body: Record<string, unknown>) =>
      h.app.inject({ method: 'POST', url: `/admin/api/campaigns/${id}/payments`, headers: STAFF, payload: body });
    const paid = await pay('cmp_bikes', { amountCents: 400, receivedOn: '2026-11-11' });
    assert.equal(paid.statusCode, 200, paid.body);
    assert.deepEqual([paid.json().state, paid.json().paidCents, paid.json().owedCents, paid.json().revenueCents], ['running', 400, 0, 400]);
    assert.ok((await me()).rewardMbPerMessage > 0);
    const audit = (await h.app.inject({ method: 'GET', url: '/admin/api/audit', headers: STAFF })).json() as { action: string }[];
    assert.ok(audit.some((a) => a.action === 'campaign.payment_recorded'));

    // Mistakes are refused.
    assert.equal((await pay('cmp_nope', { amountCents: 100, receivedOn: '2026-11-11' })).statusCode, 404);
    assert.equal((await pay('cmp_bikes', { amountCents: 0, receivedOn: '2026-11-11' })).statusCode, 400);
    assert.equal((await pay('cmp_bikes', { amountCents: 100, receivedOn: '2027-01-01' })).statusCode, 400);
    assert.equal((await h.app.inject({ method: 'POST', url: '/admin/api/campaigns/cmp_bikes/payments', payload: { amountCents: 1, receivedOn: '2026-11-11' } })).statusCode, 401);
  });

  it('shows the sponsor what they still owe, and why their campaign waits', async () => {
    const h = harness({ unpaidCampaignLimitCents: 300 });
    h.db.exec("DELETE FROM campaign_videos WHERE campaign_id = 'cmp_beer'; DELETE FROM campaigns WHERE id = 'cmp_beer'");
    const acme = (await h.app.inject({ method: 'POST', url: '/admin/api/sponsors', headers: STAFF, payload: { name: 'Bike repair' } })).json();
    h.db.prepare("UPDATE campaigns SET sponsor_account_id = ? WHERE id = 'cmp_bikes'").run(acme.id);
    const m = await h.join(20);
    await watch(h, m.auth);
    await watch(h, m.auth);
    await h.app.inject({ method: 'POST', url: '/admin/api/campaigns/cmp_bikes/payments', headers: STAFF, payload: { amountCents: 50, receivedOn: '2026-11-11' } });

    const mine = (await h.app.inject({ method: 'GET', url: '/sponsor/api/campaigns', headers: { authorization: `Bearer ${acme.token}` } })).json();
    assert.deepEqual([mine[0].state, mine[0].owedCents], ['awaiting_payment', 350]);
    assert.equal(mine[0].paidCents, undefined, 'only what is owed');
  });
});
