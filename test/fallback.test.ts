import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { noticeText } from '../src/core/messages.js';
import { harness, INTERNAL, STAFF } from './helpers.js';

type H = ReturnType<typeof harness>;
type Member = Awaited<ReturnType<H['join']>>;

/** Only one campaign runs: €30 per 1,000 views, so each message gives 14 MB and 4 MB of fallback. */
async function setup() {
  const h = harness();
  h.db.exec("UPDATE campaigns SET active = 0 WHERE id IN ('cmp_bikes', 'cmp_beer')");
  const res = await h.app.inject({
    method: 'POST',
    url: '/admin/api/campaigns',
    headers: STAFF,
    payload: { sponsor: 'Shop', creativeUrl: 'https://cdn.example.invalid/s.mp4', durationSec: 15, category: 'retail', cpmCents: 3000 },
  });
  assert.equal(res.statusCode, 201, res.body);
  return h;
}

const me = async (h: H, m: Member) => (await h.app.inject({ method: 'GET', url: '/v1/me', headers: m.auth })).json();
const fallbackKb = (h: H, m: Member) => (h.db.prepare('SELECT fallback_kb FROM members WHERE id = ?').get(m.memberId) as { fallback_kb: number }).fallback_kb;

async function watch(h: H, m: Member) {
  const v = (await h.app.inject({ method: 'POST', url: '/v1/me/views', headers: m.auth })).json();
  h.clock.advance(v.campaign.durationSec * 1000);
  return (await h.app.inject({ method: 'POST', url: `/v1/me/views/${v.viewId}/complete`, headers: m.auth, payload: { viewToken: v.viewToken } })).json();
}

/** The network reports the bucket and what was used at low speed since its last report. */
const report = (h: H, m: Member, remainingMb: number, lifelineMb: number) =>
  h.app.inject({
    method: 'POST',
    url: '/internal/network-events',
    headers: INTERNAL,
    payload: { simId: m.esim.simId, remainingMb, observedAt: h.clock.now().toISOString(), lifelineMb },
  });

describe('fallback data paid by ads', () => {
  it('starts with 100 MB from the eSIM fee, and every message adds the fallback share of what its sponsor paid', async () => {
    const h = await setup();
    const m = await h.join(20);
    assert.equal((await me(h, m)).fallbackMb, 100);
    assert.equal(fallbackKb(h, m), 100_000);

    const done = await watch(h, m);
    assert.equal(done.mb, 14);
    // 20% of 3 cents is 0.6 cents: 4 MB at €1.50/GB.
    assert.equal(fallbackKb(h, m), 104_000);
    assert.equal(done.status.fallbackMb, 104);

    const fp = h.bolt.freePlan.report();
    assert.equal(fp.units.mbFallback, 4);
    assert.equal(fp.fallbackPercent, 20);
  });

  it('runs at 128 kbit/s while the budget lasts, then at 32 kbit/s: slower, never off', async () => {
    const h = await setup();
    const m = await h.join(20);

    // Data used up, 40 MB of fallback used: still 60 MB left.
    assert.equal((await report(h, m, 0, 40)).json().status.profile, 'LIFELINE_128K');
    assert.deepEqual(h.push.sent.at(-1), { token: m.pushToken, ...noticeText({ kind: 'bucketEmpty' }, 'en') });

    // 70 MB more: the budget is gone and 10 MB was used at the floor.
    const floor = (await report(h, m, 0, 70)).json().status;
    assert.equal(floor.profile, 'FLOOR_32K');
    assert.equal(floor.fallbackMb, 0);
    assert.equal(h.network.profiles.get(m.esim.simId), 'FLOOR_32K');
    assert.deepEqual(h.push.sent.at(-1), { token: m.pushToken, ...noticeText({ kind: 'fallbackEmpty' }, 'en') });
    assert.equal(fallbackKb(h, m), -10_000);
    assert.equal(h.bolt.freePlan.report().units.mbFloor, 10);

    // More use at the floor: no repeated notice.
    const notices = h.push.sent.length;
    await report(h, m, 0, 5);
    assert.equal(h.push.sent.length, notices);
    assert.equal(h.bolt.freePlan.report().units.mbFloor, 15);
  });

  it("pays back floor data from the member's next earnings first", async () => {
    const h = await setup();
    const m = await h.join(20);
    await report(h, m, 0, 115); // 15 MB owed
    assert.equal(fallbackKb(h, m), -15_000);

    // A message: 14 MB of data at 1 Mbit/s right away, and its 4 MB fallback share pays back part of the debt.
    const done = await watch(h, m);
    assert.equal(done.status.profile, 'FREE_1M');
    assert.equal(fallbackKb(h, m), -11_000);
    assert.equal(h.bolt.freePlan.report().units.mbFloor, 11, 'the free plan is owed 4 MB less');

    // A poll at €0.50: its fallback share (20%, 66.7 MB) pays back the rest and leaves a budget again.
    const poll = (
      await h.app.inject({
        method: 'POST',
        url: '/admin/api/campaigns',
        headers: STAFF,
        payload: { sponsor: 'Snacks', category: 'food', kind: 'poll', pollPriceCents: 50, pollQuestions: [{ text: 'Fruit or crisps?', options: ['Fruit', 'Crisps'] }] },
      })
    ).json().id as string;
    const s = (await h.app.inject({ method: 'POST', url: `/v1/me/polls/${poll}/start`, headers: m.auth })).json();
    h.clock.advance(s.minSeconds * 1000);
    await h.app.inject({ method: 'POST', url: `/v1/me/views/${s.viewId}/answers`, headers: m.auth, payload: { viewToken: s.viewToken, answers: [0] } });
    assert.equal(fallbackKb(h, m), -11_000 + 66_666);
    assert.equal(h.bolt.freePlan.report().units.mbFloor, 0, 'all paid back');
  });

  it('only gives fallback for actions that earned data', async () => {
    const h = await setup();
    const m = await h.join(20);
    for (let i = 0; i < 6; i++) await watch(h, m);
    assert.equal(fallbackKb(h, m), 124_000);
    // Over the daily limit there's no message to earn from, so no fallback either.
    const res = await h.app.inject({ method: 'POST', url: '/v1/me/views', headers: m.auth });
    assert.equal(res.json().error, 'daily_cap');
    assert.equal(fallbackKb(h, m), 124_000);
  });
});
