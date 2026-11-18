import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ageBand, campaignState, revenueCents } from '../src/core/campaigns.js';
import { harness, INTERNAL, STAFF } from './helpers.js';

type H = ReturnType<typeof harness>;

/** Watch one sponsored message to the end and return the campaign it showed. */
async function watch(h: H, auth: Record<string, string>) {
  const start = await h.app.inject({ method: 'POST', url: '/v1/me/views', headers: auth });
  if (start.statusCode !== 201) return { campaign: null, error: start.json().error as string };
  const v = start.json();
  h.clock.advance(v.campaign.durationSec * 1000);
  const done = await h.app.inject({ method: 'POST', url: `/v1/me/views/${v.viewId}/complete`, headers: auth, payload: { viewToken: v.viewToken } });
  assert.equal(done.json().outcome, 'credited');
  return { campaign: v.campaign.id as string, error: null };
}

/** A harness with one sponsor campaign set up through the staff console instead of the two test defaults. */
async function withCampaign(body: Record<string, unknown>) {
  const h = harness();
  h.db.exec('DELETE FROM campaign_videos; DELETE FROM campaigns');
  const res = await h.app.inject({ method: 'POST', url: '/admin/api/campaigns', headers: STAFF, payload: body });
  assert.equal(res.statusCode, 201, res.body);
  return { h, id: res.json().id as string };
}

describe('campaign rules', () => {
  const base = {
    id: 'c', sponsor: 's', sponsorAccountId: null, creativeUrl: 'u', durationSec: 15, category: 'retail', minAge: 0, maxAge: null,
    countries: null, genders: null, active: true, cpmCents: 1500, startsAt: null, endsAt: null, maxViews: null,
    kind: 'views' as const, weekMb: null, weekPriceCents: null, pollPriceCents: null, pollQuestions: null,
  };
  const now = new Date('2026-11-11T09:00:00Z');

  it('runs only between its dates, while active and within budget', () => {
    assert.equal(campaignState(base, 0, now), 'running');
    assert.equal(campaignState({ ...base, active: false }, 0, now), 'paused');
    assert.equal(campaignState({ ...base, startsAt: '2026-12-01T00:00:00Z' }, 0, now), 'scheduled');
    assert.equal(campaignState({ ...base, endsAt: '2026-11-01T00:00:00Z' }, 0, now), 'ended');
    assert.equal(campaignState({ ...base, maxViews: 10 }, 10, now), 'budget_used');
  });

  it('groups ages and prices views per thousand', () => {
    assert.deepEqual([13, 16, 17, 18, 24, 25].map(ageBand), ['13-15', '16-17', '16-17', '18-24', '18-24', '25+']);
    assert.equal(revenueCents(1000, 1500), 1500);
    assert.equal(revenueCents(3, 1500), 5); // 4.5 cents rounds up
  });
});

describe('staff console: campaigns', () => {
  it('stops showing a campaign once its budget of finished views is used', async () => {
    const { h, id } = await withCampaign({ sponsor: 'Bike shop', creativeUrl: 'https://cdn.example.invalid/a.mp4', durationSec: 15, category: 'retail', cpmCents: 1500, maxViews: 2 });
    const a = await h.join(17);
    const b = await h.join(30);
    assert.equal((await watch(h, a.auth)).campaign, id);
    assert.equal((await watch(h, b.auth)).campaign, id);
    assert.equal((await watch(h, a.auth)).error, 'no_campaign');

    const [c] = (await h.app.inject({ method: 'GET', url: '/admin/api/campaigns', headers: STAFF })).json();
    assert.equal(c.state, 'budget_used');
    assert.equal(c.finished, 2);
    assert.equal(c.revenueCents, 3);
  });

  it('pauses and resumes, and respects start dates', async () => {
    const { h, id } = await withCampaign({ sponsor: 'Study app', creativeUrl: 'https://cdn.example.invalid/b.mp4', durationSec: 10, category: 'education', cpmCents: 2000 });
    const m = await h.join(20);
    await h.app.inject({ method: 'PATCH', url: `/admin/api/campaigns/${id}`, headers: STAFF, payload: { active: false } });
    assert.equal((await watch(h, m.auth)).error, 'no_campaign');
    await h.app.inject({ method: 'PATCH', url: `/admin/api/campaigns/${id}`, headers: STAFF, payload: { active: true, startsAt: '2026-12-01T00:00:00.000Z' } });
    assert.equal((await watch(h, m.auth)).error, 'no_campaign');
    await h.app.inject({ method: 'PATCH', url: `/admin/api/campaigns/${id}`, headers: STAFF, payload: { startsAt: null } });
    assert.equal((await watch(h, m.auth)).campaign, id);
  });

  it('refuses an end date before the start date', async () => {
    const h = harness();
    const res = await h.app.inject({
      method: 'POST',
      url: '/admin/api/campaigns',
      headers: STAFF,
      payload: { sponsor: 'x', creativeUrl: 'u', durationSec: 10, category: 'retail', startsAt: '2026-12-10T00:00:00Z', endsAt: '2026-12-01T00:00:00Z' },
    });
    assert.equal(res.json().error, 'invalid_dates');
  });
});

describe('staff console: campaign report', () => {
  it('gives totals per day, and per age group, gender and country with small groups folded together', async () => {
    const { h, id } = await withCampaign({ sponsor: 'Bike shop', creativeUrl: 'https://cdn.example.invalid/a.mp4', durationSec: 15, category: 'retail', cpmCents: 1500 });
    // Ten 17-year-old women in NL each watch once (a group big enough to show), and two men aged 30.
    for (let i = 0; i < 10; i++) await watch(h, (await h.join(17, { gender: 'female' })).auth);
    for (let i = 0; i < 2; i++) await watch(h, (await h.join(30, { gender: 'male' })).auth);

    const r = (await h.app.inject({ method: 'GET', url: `/admin/api/campaigns/${id}/report`, headers: STAFF })).json();
    assert.deepEqual(r.days, [{ day: '2026-11-11', started: 12, finished: 12, revenueCents: 18 }]);
    // €15 per 1,000 views pays for 7 MB per message (€1.50/GB, 30% margin): 1.5 cents earned, 1.05 cents of data.
    assert.deepEqual(r.groups, [{ ageBand: '16-17', gender: 'female', country: 'NL', finished: 10, mbGiven: 70, revenueCents: 15 }]);
    assert.deepEqual(r.otherGroups, { groups: 1, finished: 2, mbGiven: 14, revenueCents: 3 });
    assert.deepEqual(r.totals, { started: 12, finished: 12, mbGiven: 84, revenueCents: 18 });

    const csv = await h.app.inject({ method: 'GET', url: `/admin/api/campaigns/${id}/report.csv`, headers: STAFF });
    assert.match(String(csv.headers['content-type']), /text\/csv/);
    assert.equal(
      csv.body,
      'age_band,gender,country,finished_views,mb_given,amount_eur\n16-17,female,NL,10,70,0.15\nother groups (fewer than 10 views each),,,2,14,0.03\ntotal,,,12,84,0.18\n',
    );

    const empty = (await h.app.inject({ method: 'GET', url: `/admin/api/campaigns/${id}/report?from=2026-12-01&to=2026-12-31`, headers: STAFF })).json();
    assert.equal(empty.days.length, 0);
  });

  it('targets by gender and country, and never by gender for minors', async () => {
    const { h, id } = await withCampaign({
      sponsor: 'Sports brand', creativeUrl: 'https://cdn.example.invalid/s.mp4', durationSec: 10, category: 'sport', genders: ['female'], countries: ['NL'], cpmCents: 1500,
    });
    assert.equal((await watch(h, (await h.join(20, { gender: 'female' })).auth)).campaign, id);
    assert.equal((await watch(h, (await h.join(20, { gender: 'male' })).auth)).error, 'no_campaign');
    assert.equal((await watch(h, (await h.join(20)).auth)).error, 'no_campaign', 'undisclosed gender is never matched');
    assert.equal((await watch(h, (await h.join(17, { gender: 'female' })).auth)).error, 'no_campaign');
  });
});

describe('staff console: pilot dashboard', () => {
  it('shows revenue and data per free member, and the premium share', async () => {
    const { h } = await withCampaign({ sponsor: 'Bike shop', creativeUrl: 'https://cdn.example.invalid/a.mp4', durationSec: 15, category: 'retail', cpmCents: 30000 });
    const a = await h.join(17);
    const b = await h.join(20);
    await h.signup(25); // never paid
    await watch(h, a.auth);
    await watch(h, a.auth);
    await h.payment(b.memberId, 'pay-1', 'payment.succeeded', '2026-12-11T09:00:00Z');

    const d = (await h.app.inject({ method: 'GET', url: '/admin/api/dashboard?days=30', headers: STAFF })).json();
    assert.deepEqual(d.members, { total: 3, withEsim: 2, unpaid: 1, premium: 1, free: 1 });
    assert.equal(d.sponsors.directViews, 2);
    assert.equal(d.sponsors.directRevenueCents, 60);
    assert.equal(d.sponsors.revenuePerFreeMemberPerMonthCents, 60);
    assert.equal(d.data.mbGiven, 210); // two welcome buckets with their 5 MB reserves, and two messages
    assert.equal(d.premium.share, 0.5);
    assert.deepEqual(d.esim, { ordersPaid: 2, revenueCents: 1000, refundsDue: 0 });
  });
});

describe('staff console: support and refunds', () => {
  it('finds a member by the support code in their app (nothing else to search by) and shows their history', async () => {
    const h = harness();
    const m = await h.join(17);
    const found = (await h.app.inject({ method: 'GET', url: `/admin/api/members?q=${encodeURIComponent(m.memberId)}`, headers: STAFF })).json();
    assert.deepEqual(found.map((f: { memberId: string }) => f.memberId), [m.memberId]);
    assert.deepEqual(Object.keys(found[0]).sort(), ['createdAt', 'hasEsim', 'memberId']);
    // A phone number finds nothing: BOLT doesn't keep one.
    assert.deepEqual((await h.app.inject({ method: 'GET', url: `/admin/api/members?q=${encodeURIComponent(m.esim.msisdn!)}`, headers: STAFF })).json(), []);
    const detail = (await h.app.inject({ method: 'GET', url: `/admin/api/members/${m.memberId}`, headers: STAFF })).json();
    assert.equal(detail.esimNumber, undefined);
    assert.equal(detail.orders[0].status, 'paid');
    assert.ok(detail.events.some((e: { type: string }) => e.type === 'esim.provisioned'));
  });

  it('refunds a duplicate eSIM payment once', async () => {
    const h = harness();
    const m = await h.signup(20);
    const a = (await h.app.inject({ method: 'POST', url: '/v1/me/esim-order', headers: m.auth })).json();
    const b = (await h.app.inject({ method: 'POST', url: '/v1/me/esim-order', headers: m.auth })).json();
    for (const [orderId, ref] of [[a.orderId, 'tr_a'], [b.orderId, 'tr_b']]) {
      await h.app.inject({ method: 'POST', url: '/internal/order-events', headers: INTERNAL, payload: { eventId: `e-${orderId}`, orderId, type: 'order.paid', paymentRef: ref } });
    }
    const due = (await h.app.inject({ method: 'GET', url: '/admin/api/refunds', headers: STAFF })).json();
    assert.deepEqual(due.map((o: { id: string }) => o.id), [b.orderId]);

    const res = await h.app.inject({ method: 'POST', url: `/admin/api/orders/${b.orderId}/refund`, headers: STAFF });
    assert.deepEqual(res.json(), { orderId: b.orderId, status: 'refunded' });
    assert.deepEqual(h.payments.refunds, [{ orderId: b.orderId, paymentRef: 'tr_b', amountCents: 500 }]);
    assert.equal((await h.app.inject({ method: 'POST', url: `/admin/api/orders/${b.orderId}/refund`, headers: STAFF })).json().error, 'not_refundable');
    assert.equal((await h.app.inject({ method: 'POST', url: `/admin/api/orders/${a.orderId}/refund`, headers: STAFF })).json().error, 'not_refundable');
  });

  it('refunds through Mollie with the stored payment id', async () => {
    const h = harness({}, { mollie: true });
    const m = await h.signup(20);
    await h.app.inject({ method: 'POST', url: '/v1/me/esim-order', headers: m.auth });
    const first = h.mollieMock.lastPayment();
    await h.app.inject({ method: 'POST', url: '/v1/me/esim-order', headers: m.auth });
    const second = h.mollieMock.lastPayment();
    for (const p of [first, second]) {
      h.mollieMock.setStatus(p.id, 'paid');
      await h.mollieWebhook(p.id);
    }
    const [due] = (await h.app.inject({ method: 'GET', url: '/admin/api/refunds', headers: STAFF })).json();
    await h.app.inject({ method: 'POST', url: `/admin/api/orders/${due.id}/refund`, headers: STAFF });
    assert.deepEqual(h.mollieMock.refunds.map((r) => [r.paymentId, r.amount]), [[second.id, { currency: 'EUR', value: '5.00' }]]);
  });
});

describe('staff console: access', () => {
  it('needs the staff token; the adapters token does not open it', async () => {
    const h = harness();
    assert.equal((await h.app.inject({ method: 'GET', url: '/admin/api/dashboard' })).statusCode, 401);
    assert.equal((await h.app.inject({ method: 'GET', url: '/admin/api/dashboard', headers: INTERNAL })).statusCode, 401);
    assert.equal((await h.app.inject({ method: 'GET', url: '/admin/api/dashboard', headers: STAFF })).statusCode, 200);
    const page = await h.app.inject({ method: 'GET', url: '/admin' });
    assert.equal(page.statusCode, 200);
    assert.match(page.body, /<title>BOLT staff<\/title>/);
  });

  it('gives each staff member their own login, and a disabled login stops working', async () => {
    const h = harness();
    const alice = h.staffAccounts.create('Alice');
    const auth = { authorization: `Bearer ${alice.token}` };
    assert.match(alice.token, /^stk_/);
    assert.deepEqual((await h.app.inject({ method: 'GET', url: '/admin/api/me', headers: auth })).json(), { name: 'Alice' });
    assert.ok(!JSON.stringify(h.staffAccounts.list()).includes(alice.token), 'tokens are never listed');
    h.staffAccounts.disable(alice.id);
    assert.equal((await h.app.inject({ method: 'GET', url: '/admin/api/me', headers: auth })).statusCode, 401);
    assert.equal((await h.app.inject({ method: 'GET', url: '/admin/api/campaigns', headers: { authorization: 'Bearer ' } })).statusCode, 401);
  });

  it('records who looked at which member, and who refunded or changed what, without phone numbers', async () => {
    const h = harness();
    const m = await h.join(20);
    const alice = h.staffAccounts.create('Alice');
    const auth = { authorization: `Bearer ${alice.token}` };
    await h.app.inject({ method: 'GET', url: `/admin/api/members?q=${encodeURIComponent(m.memberId)}`, headers: auth });
    await h.app.inject({ method: 'GET', url: `/admin/api/members/${m.memberId}`, headers: auth });
    await h.app.inject({ method: 'PATCH', url: '/admin/api/campaigns/cmp_bikes', headers: STAFF, payload: { active: false } });

    const log = (await h.app.inject({ method: 'GET', url: '/admin/api/audit', headers: auth })).json();
    assert.deepEqual(
      log.map((e: { staff: string; action: string; target: string }) => [e.staff, e.action, e.target]),
      [
        ['Test Staff', 'campaign.updated', 'cmp_bikes'],
        ['Alice', 'member.viewed', m.memberId],
        ['Alice', 'members.searched', m.memberId],
      ],
    );
    assert.ok(!JSON.stringify(log).includes(m.esim.msisdn!.slice(3)), 'no phone number anywhere');
  });
});
