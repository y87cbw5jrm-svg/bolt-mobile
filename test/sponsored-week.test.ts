import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { noticeText } from '../src/core/messages.js';
import { harness, HOUR, RICH_CPM, STAFF, withCheck } from './helpers.js';

type H = ReturnType<typeof harness>;
type Member = Awaited<ReturnType<H['join']>>;
const DAY = 24 * HOUR;

/** A sponsored week: 2 GB at 1 Mbit/s for €5 per member who joins (the data costs €3 at €1.50/GB). */
async function weekCampaign(h: H, extra: Record<string, unknown> = {}) {
  const res = await h.app.inject({
    method: 'POST',
    url: '/admin/api/campaigns',
    headers: STAFF,
    payload: {
      sponsor: 'Snack brand (example)',
      creativeUrl: 'https://cdn.example.invalid/week.mp4',
      durationSec: 20,
      category: 'food',
      kind: 'week',
      weekMb: 2000,
      weekPriceCents: 500,
      ...extra,
    },
  });
  assert.equal(res.statusCode, 201, res.body);
  return res.json().id as string;
}

const offers = async (h: H, m: Member) => (await h.app.inject({ method: 'GET', url: '/v1/me/offers', headers: m.auth })).json() as { id: string; mb: number; days: number }[];

/** Join a sponsored week: claim, watch the whole message, complete. */
async function joinWeek(h: H, m: Member, campaignId: string) {
  const claim = await h.app.inject({ method: 'POST', url: `/v1/me/offers/${campaignId}/claim`, headers: m.auth });
  assert.equal(claim.statusCode, 201, claim.body);
  const view = claim.json();
  h.clock.advance(view.campaign.durationSec * 1000);
  return h.app.inject({ method: 'POST', url: `/v1/me/views/${view.viewId}/complete`, headers: m.auth, payload: { viewToken: view.viewToken } });
}

describe('sponsored weeks', () => {
  it('a brand pays for the week: the member watches once and gets the data, at 1 Mbit/s like all free data, with the brand on it for 7 days', async () => {
    const h = harness();
    const id = await weekCampaign(h);
    const m = await h.join(20);
    const before = (await h.app.inject({ method: 'GET', url: '/v1/me', headers: m.auth })).json();
    assert.equal(before.sponsoredWeek, null);

    assert.deepEqual(await offers(h, m), [{ id, sponsor: 'Snack brand (example)', mb: 2000, days: 7, durationSec: 20 }]);

    // The message has to play to the end first.
    const claim = (await h.app.inject({ method: 'POST', url: `/v1/me/offers/${id}/claim`, headers: m.auth })).json();
    assert.equal(claim.rewardMb, 2000);
    h.clock.advance(5_000);
    const early = await h.app.inject({ method: 'POST', url: `/v1/me/views/${claim.viewId}/complete`, headers: m.auth, payload: { viewToken: claim.viewToken } });
    assert.equal(early.statusCode, 409);
    h.clock.advance(15_000);
    const done = (await h.app.inject({ method: 'POST', url: `/v1/me/views/${claim.viewId}/complete`, headers: m.auth, payload: { viewToken: claim.viewToken } })).json();

    assert.equal(done.outcome, 'credited');
    assert.equal(done.mb, 2000);
    assert.equal(done.status.profile, 'FREE_1M', 'not full speed: 2 GB would be gone in an evening');
    assert.equal(done.status.bucketMb, before.bucketMb + 2000);
    assert.deepEqual(done.status.sponsoredWeek, { sponsor: 'Snack brand (example)', endsAt: new Date(h.clock.now().getTime() + 7 * DAY).toISOString(), banner: null });
    assert.equal(h.network.profiles.get(m.esim.simId), 'FREE_1M');
    assert.equal(h.network.buckets.get(m.esim.simId), before.bucketMb + 5 + 2000); // what they saw, the hidden reserve, and the week

    // It doesn't use up the day's sponsored messages.
    assert.equal(done.status.messagesLeftToday, before.messagesLeftToday);

    // Still on after 6 days; after 7 the week is over, and the data that's left stays.
    h.clock.advance(6 * DAY);
    assert.ok((await h.app.inject({ method: 'GET', url: '/v1/me', headers: m.auth })).json().sponsoredWeek);
    h.clock.advance(DAY + HOUR);
    await h.bolt.tick();
    const after = (await h.app.inject({ method: 'GET', url: '/v1/me', headers: m.auth })).json();
    assert.equal(after.sponsoredWeek, null);
    assert.equal(after.profile, 'FREE_1M');
    assert.equal(h.network.profiles.get(m.esim.simId), 'FREE_1M');
    // The same campaign is offered once per member.
    assert.deepEqual(await offers(h, m), []);
  });

  it('is never a way to cut someone off: when the data runs out the line drops to 32 kbit/s', async () => {
    const h = harness();
    const id = await weekCampaign(h);
    const m = await h.join(20);
    await joinWeek(h, m, id);
    const res = await h.balance(m.esim.simId, 0);
    assert.equal(res.json().status.profile, 'FLOOR_32K');
    assert.deepEqual(h.push.sent, [{ token: m.pushToken, ...noticeText({ kind: 'bucketEmpty' }, 'en') }]);

    // Messages still earn data during the week.
    const v = (await h.app.inject({ method: 'POST', url: '/v1/me/views', headers: m.auth })).json();
    h.clock.advance(v.campaign.durationSec * 1000);
    const earned = (await h.app.inject({ method: 'POST', url: `/v1/me/views/${v.viewId}/complete`, headers: m.auth, payload: { viewToken: v.viewToken } })).json();
    assert.equal(earned.status.profile, 'FREE_1M');
  });

  it('keeps polls available during the week', async () => {
    const h = harness();
    const id = await weekCampaign(h);
    const poll = await h.app.inject({
      method: 'POST',
      url: '/admin/api/campaigns',
      headers: STAFF,
      payload: { sponsor: 'Other brand (example)', category: 'food', kind: 'poll', pollPriceCents: 50, pollQuestions: [{ text: 'Bike or bus?', options: ['Bike', 'Bus'] }] },
    });
    const m = await h.join(20);
    await joinWeek(h, m, id);
    assert.ok((await h.app.inject({ method: 'GET', url: '/v1/me', headers: m.auth })).json().sponsoredWeek);

    const polls = (await h.app.inject({ method: 'GET', url: '/v1/me/polls', headers: m.auth })).json();
    assert.deepEqual(polls.polls.map((p: { id: string }) => p.id), [poll.json().id]);
    const s = (await h.app.inject({ method: 'POST', url: `/v1/me/polls/${poll.json().id}/start`, headers: m.auth })).json();
    h.clock.advance(s.minSeconds * 1000);
    const done = await h.app.inject({ method: 'POST', url: `/v1/me/views/${s.viewId}/answers`, headers: m.auth, payload: { viewToken: s.viewToken, answers: withCheck(h.db, s.viewId, [0]) } });
    assert.deepEqual([done.json().outcome, done.json().mb], ['credited', 233]);
  });

  it('one sponsored week at a time, and only one of two quick claims counts', async () => {
    const h = harness();
    const first = await weekCampaign(h);
    const second = await weekCampaign(h, { sponsor: 'Phone case brand (example)' });
    const m = await h.join(20);
    assert.equal((await offers(h, m)).length, 2);

    // Two claims of the same offer before either finishes: only one week starts, and the sponsor pays once.
    const a = (await h.app.inject({ method: 'POST', url: `/v1/me/offers/${first}/claim`, headers: m.auth })).json();
    const b = (await h.app.inject({ method: 'POST', url: `/v1/me/offers/${first}/claim`, headers: m.auth })).json();
    h.clock.advance(20_000);
    // Only the claim started last can be finished: the earlier one was dropped when the second started.
    const ra = await h.app.inject({ method: 'POST', url: `/v1/me/views/${a.viewId}/complete`, headers: m.auth, payload: { viewToken: a.viewToken } });
    assert.deepEqual([ra.statusCode, ra.json().error], [409, 'view_superseded']);
    const rb = (await h.app.inject({ method: 'POST', url: `/v1/me/views/${b.viewId}/complete`, headers: m.auth, payload: { viewToken: b.viewToken } })).json();
    assert.equal(rb.outcome, 'credited');
    assert.equal((await h.app.inject({ method: 'POST', url: `/v1/me/views/${b.viewId}/complete`, headers: m.auth, payload: { viewToken: b.viewToken } })).statusCode, 409, 'once');
    assert.equal(h.campaigns.get(first).finished, 1);
    assert.equal(h.campaigns.get(first).revenueCents, 500);

    // While a month runs, no other month is offered or can be claimed.
    assert.deepEqual(await offers(h, m), []);
    const other = await h.app.inject({ method: 'POST', url: `/v1/me/offers/${second}/claim`, headers: m.auth });
    assert.equal(other.statusCode, 409);
    assert.equal(other.json().error, 'offer_unavailable');

    // Once it ends, the other brand's week is offered.
    h.clock.advance(31 * DAY);
    assert.deepEqual((await offers(h, m)).map((o) => o.id), [second]);
  });

  it('is not offered before the eSIM, to premium members, or outside the targeting', async () => {
    const h = harness();
    const id = await weekCampaign(h);
    await weekCampaign(h, { sponsor: 'Beer (example)', category: 'alcohol', minAge: 18 });
    await weekCampaign(h, { sponsor: 'Women only (example)', genders: ['female'] });
    await weekCampaign(h, { sponsor: 'Belgium only (example)', countries: ['BE'] });

    const unpaid = await h.signup(20);
    const noEsim = await h.app.inject({ method: 'GET', url: '/v1/me/offers', headers: unpaid.auth });
    assert.deepEqual(noEsim.json(), []);
    assert.equal((await h.app.inject({ method: 'POST', url: `/v1/me/offers/${id}/claim`, headers: unpaid.auth })).statusCode, 409);

    // A 16-year-old girl: no alcohol, and no gender targeting for minors.
    const teen = await h.join(16, { gender: 'female' });
    assert.deepEqual((await offers(h, teen)).map((o) => o.id), [id]);
    const woman = await h.join(25, { gender: 'female' });
    assert.equal((await offers(h, woman)).length, 3);

    const premium = await h.join(20);
    await h.payment(premium.memberId, 'pay-1', 'payment.succeeded', '2026-12-11T09:00:00Z');
    assert.deepEqual(await offers(h, premium), []);
    assert.equal((await h.app.inject({ method: 'POST', url: `/v1/me/offers/${id}/claim`, headers: premium.auth })).statusCode, 409);
  });

  it('premium starting during the claim means no month and no charge to the sponsor', async () => {
    const h = harness();
    const id = await weekCampaign(h);
    const m = await h.join(20);
    const claim = (await h.app.inject({ method: 'POST', url: `/v1/me/offers/${id}/claim`, headers: m.auth })).json();
    await h.payment(m.memberId, 'pay-1', 'payment.succeeded', '2026-12-11T09:00:00Z');
    h.clock.advance(20_000);
    const done = (await h.app.inject({ method: 'POST', url: `/v1/me/views/${claim.viewId}/complete`, headers: m.auth, payload: { viewToken: claim.viewToken } })).json();
    assert.equal(done.outcome, 'not_eligible');
    assert.equal(done.status.sponsoredWeek, null);
    assert.equal(h.campaigns.get(id).finished, 0);
  });

  it('the budget is a number of members', async () => {
    const h = harness();
    const id = await weekCampaign(h, { maxViews: 2 });
    for (let i = 0; i < 2; i++) await joinWeek(h, await h.join(20), id);
    assert.equal(h.campaigns.get(id).state, 'budget_used');
    assert.deepEqual(await offers(h, await h.join(20)), []);
  });

  it("is never served as an ordinary message, and the brand's own messages come first during the week", async () => {
    const h = harness();
    const acme = (await h.app.inject({ method: 'POST', url: '/admin/api/sponsors', headers: STAFF, payload: { name: 'Acme' } })).json();
    const week = await weekCampaign(h, { sponsorAccountId: acme.id });
    const acmeAd = (
      await h.app.inject({
        method: 'POST',
        url: '/admin/api/campaigns',
        headers: STAFF,
        payload: { sponsor: 'Acme message', sponsorAccountId: acme.id, creativeUrl: 'https://cdn.example.invalid/acme.mp4', durationSec: 15, category: 'food', cpmCents: RICH_CPM },
      })
    ).json().id as string;
    const m = await h.join(20);

    const shown = async () => {
      const v = (await h.app.inject({ method: 'POST', url: '/v1/me/views', headers: m.auth })).json();
      h.clock.advance(v.campaign.durationSec * 1000);
      await h.app.inject({ method: 'POST', url: `/v1/me/views/${v.viewId}/complete`, headers: m.auth, payload: { viewToken: v.viewToken } });
      return v.campaign.id as string;
    };
    const before = [await shown(), await shown(), await shown()];
    assert.ok(!before.includes(week));
    assert.equal(new Set(before).size, 3); // rotation as usual

    await joinWeek(h, m, week);
    assert.deepEqual([await shown(), await shown()], [acmeAd, acmeAd]);
  });

  it('bills the sponsor per member and shows only totals by age group, gender and country', async () => {
    const h = harness();
    const acme = (await h.app.inject({ method: 'POST', url: '/admin/api/sponsors', headers: STAFF, payload: { name: 'Acme' } })).json();
    const id = await weekCampaign(h, { sponsorAccountId: acme.id });
    for (let i = 0; i < 10; i++) await joinWeek(h, await h.join(20, { gender: 'female' }), id);
    for (let i = 0; i < 2; i++) await joinWeek(h, await h.join(30, { gender: 'male' }), id);

    const auth = { authorization: `Bearer ${acme.token}` };
    const report = (await h.app.inject({ method: 'GET', url: `/sponsor/api/campaigns/${id}/report`, headers: auth })).json();
    assert.equal(report.campaign.kind, 'week');
    assert.equal(report.campaign.weekMb, 2000);
    assert.equal(report.campaign.owedCents, 12 * 500);
    assert.deepEqual(report.groups, [{ ageBand: '18-24', gender: 'female', country: 'NL', finished: 10, mbGiven: 20_000, revenueCents: 5000 }]);
    assert.deepEqual(report.otherGroups, { groups: 1, finished: 2, mbGiven: 4000, revenueCents: 1000 });
    assert.equal(report.totals.revenueCents, 6000);

    const csv = (await h.app.inject({ method: 'GET', url: `/sponsor/api/campaigns/${id}/report.csv`, headers: auth })).body;
    assert.match(csv, /^age_band,gender,country,members_joined,mb_given,amount_eur\n/);
    assert.match(csv, /other groups \(fewer than 10 members each\),,,2,4000,10\.00/);

    const dash = (await h.app.inject({ method: 'GET', url: '/admin/api/dashboard', headers: STAFF })).json();
    assert.equal(dash.sponsors.sponsoredWeeksJoined, 12);
    assert.equal(dash.sponsors.sponsoredWeeksActive, 12);
    assert.equal(dash.sponsors.sponsoredWeekRevenueCents, 6000);
  });

  it('checks the week settings, and a campaign cannot switch kind', async () => {
    const h = harness();
    const bad = await h.app.inject({
      method: 'POST',
      url: '/admin/api/campaigns',
      headers: STAFF,
      payload: { sponsor: 'X', creativeUrl: 'https://cdn.example.invalid/x.mp4', durationSec: 20, category: 'food', kind: 'week', weekMb: 2000 },
    });
    assert.equal(bad.statusCode, 400);
    assert.equal(bad.json().error, 'invalid_week');

    const id = await weekCampaign(h);
    const sw = await h.app.inject({ method: 'PATCH', url: `/admin/api/campaigns/${id}`, headers: STAFF, payload: { kind: 'views' } });
    assert.equal(sw.statusCode, 400);
    const price = await h.app.inject({ method: 'PATCH', url: `/admin/api/campaigns/${id}`, headers: STAFF, payload: { weekPriceCents: 450 } });
    assert.equal(price.json().weekPriceCents, 450);
    // Ordinary message campaigns have no week settings.
    const ad = await h.app.inject({ method: 'PATCH', url: '/admin/api/campaigns/cmp_bikes', headers: STAFF, payload: { weekMb: 5000 } });
    assert.equal(ad.json().weekMb, null);
  });

  it('is in the data export, is deleted with the account, and the link is removed 90 days after the week', async () => {
    const h = harness();
    const id = await weekCampaign(h);
    const m = await h.join(20);
    await joinWeek(h, m, id);

    const exported = (await h.app.inject({ method: 'GET', url: '/v1/me/export', headers: m.auth })).json();
    assert.equal(exported.sponsoredWeeks.length, 1);
    assert.equal(exported.sponsoredWeeks[0].sponsor, 'Snack brand (example)');

    const other = await h.join(20);
    await joinWeek(h, other, id);
    assert.equal((await h.app.inject({ method: 'DELETE', url: '/v1/me', headers: m.auth, payload: { confirm: 'DELETE' } })).statusCode, 200);
    const left = () => (h.db.prepare('SELECT member_id FROM sponsored_weeks').all() as { member_id: string }[]).map((r) => r.member_id);
    assert.deepEqual(left(), [other.memberId]);

    h.clock.advance(7 * DAY + 89 * DAY);
    assert.equal(h.privacy.runRetention().sponsoredWeeks, 0);
    h.clock.advance(2 * DAY);
    assert.equal(h.privacy.runRetention().sponsoredWeeks, 1);
    assert.deepEqual(left(), []);
    // The sponsor's totals stay: they hold no member.
    assert.equal(h.campaigns.get(id).finished, 2);
  });
});
