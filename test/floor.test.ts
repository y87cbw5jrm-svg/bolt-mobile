import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { noticeText } from '../src/core/messages.js';
import { harness, INTERNAL, STAFF } from './helpers.js';

type H = ReturnType<typeof harness>;
type Member = Awaited<ReturnType<H['join']>>;

/** Only BOLT's own campaigns: a €30 message (14 MB) and a two-question poll at €0.50 (233 MB). */
async function setup() {
  const h = harness();
  h.db.exec("UPDATE campaigns SET active = 0 WHERE id IN ('cmp_bikes', 'cmp_beer')");
  const post = (payload: object) => h.app.inject({ method: 'POST', url: '/admin/api/campaigns', headers: STAFF, payload });
  assert.equal((await post({ sponsor: 'Shop', creativeUrl: 'https://cdn.example.invalid/s.mp4', durationSec: 15, category: 'retail', cpmCents: 3000 })).statusCode, 201);
  const poll = await post({
    sponsor: 'Snacks',
    category: 'food',
    kind: 'poll',
    pollPriceCents: 50,
    pollQuestions: [
      { text: 'Fruit or crisps?', options: ['Fruit', 'Crisps'] },
      { text: 'Bike or bus?', options: ['Bike', 'Bus'] },
    ],
  });
  return { h, pollId: poll.json().id as string };
}

const owedKb = (h: H, m: Member) => (h.db.prepare('SELECT floor_owed_kb FROM members WHERE id = ?').get(m.memberId) as { floor_owed_kb: number }).floor_owed_kb;

/** The network reports the bucket, and what was used at 32 kbit/s since its last report. */
const report = (h: H, m: Member, remainingMb: number, floorKb: number) =>
  h.app.inject({
    method: 'POST',
    url: '/internal/network-events',
    headers: INTERNAL,
    payload: { simId: m.esim.simId, remainingMb, observedAt: h.clock.now().toISOString(), floorKb },
  });

async function answerPoll(h: H, m: Member, pollId: string, brief = false) {
  const start = await h.app.inject({ method: 'POST', url: `/v1/me/polls/${pollId}/start`, headers: m.auth });
  const s = start.json();
  h.clock.advance(s.minSeconds * 1000);
  const done = await h.app.inject({
    method: 'POST',
    url: `/v1/me/views/${s.viewId}/answers${brief ? '?brief=true' : ''}`,
    headers: m.auth,
    payload: { viewToken: s.viewToken, answers: [0, 1] },
  });
  return { start, done };
}

describe('the 32 kbit/s floor', () => {
  it('runs at 32 kbit/s when the data is used up: slower, never off, and tells the member a poll gets them back', async () => {
    const { h } = await setup();
    const m = await h.join(20);
    const res = (await report(h, m, 0, 0)).json().status;
    assert.equal(res.profile, 'FLOOR_32K');
    assert.equal(h.network.profiles.get(m.esim.simId), 'FLOOR_32K');
    assert.deepEqual(h.push.sent.at(-1), { token: m.pushToken, ...noticeText({ kind: 'bucketEmpty' }, 'en') });
    assert.match(noticeText({ kind: 'bucketEmpty' }, 'en').body, /32 kbit\/s.*poll/);

    // More use at the floor: no repeated notice.
    const notices = h.push.sent.length;
    await report(h, m, 0, 3000);
    assert.equal(h.push.sent.length, notices);
  });

  it('counts data used at the floor as owed, and pays it back first from the next data the member earns', async () => {
    const { h, pollId } = await setup();
    const m = await h.join(20);
    await report(h, m, 0, 12_500); // 12.5 MB used at 32 kbit/s
    assert.equal(owedKb(h, m), 12_500);
    assert.equal((await h.app.inject({ method: 'GET', url: '/v1/me', headers: m.auth })).json().floorOwedMb, 13);
    assert.equal(h.bolt.freePlan.report().units.mbFloor, 13);

    // A €0.50 poll pays for 233 MB: 13 of it pays back the floor data, the member gets 220.
    const done = (await answerPoll(h, m, pollId)).done.json();
    assert.equal(done.mb, 220);
    assert.equal(done.paidBackMb, 13);
    assert.equal(done.status.profile, 'FREE_1M');
    assert.equal(done.status.floorOwedMb, 0);
    assert.equal(owedKb(h, m), 0);
    assert.equal(h.network.buckets.get(m.esim.simId), 50 + 220);
    const fp = h.bolt.freePlan.report();
    assert.equal(fp.units.mbFloor, 0, 'nothing left owed');
    assert.equal(fp.units.mbFromPolls, 233, 'the sponsor paid for all of it');
  });

  it('pays back from messages too, a bit at a time if the debt is bigger than what one earns', async () => {
    const { h } = await setup();
    const m = await h.join(20);
    await report(h, m, 0, 20_000);
    const v = (await h.app.inject({ method: 'POST', url: '/v1/me/views', headers: m.auth })).json();
    h.clock.advance(15_000);
    const done = (await h.app.inject({ method: 'POST', url: `/v1/me/views/${v.viewId}/complete`, headers: m.auth, payload: { viewToken: v.viewToken } })).json();
    assert.deepEqual([done.mb, done.paidBackMb], [0, 14], 'all 14 MB pays back floor data');
    assert.equal(owedKb(h, m), 6000);
    assert.equal(done.status.profile, 'FLOOR_32K', 'still at the floor: nothing added yet');
  });

  it('keeps a whole poll round trip at the floor to a few kilobytes', async () => {
    const { h, pollId } = await setup();
    const m = await h.join(20);
    await report(h, m, 0, 0);

    const list = await h.app.inject({ method: 'GET', url: '/v1/me/polls', headers: m.auth });
    const { start, done } = await answerPoll(h, m, pollId, true);
    assert.deepEqual(Object.keys(done.json()).sort(), ['bucketMb', 'floorOwedMb', 'mb', 'outcome', 'paidBackMb', 'profile']);
    assert.equal(done.json().profile, 'FREE_1M');

    // What comes back over the air: bodies plus headers, for all three calls. The requests the phone sends are
    // a few hundred bytes more (a token, a view id and two numbers).
    const bytes = (r: Awaited<ReturnType<typeof h.app.inject>>) =>
      r.rawPayload.length + Object.entries(r.headers).reduce((n, [k, v]) => n + k.length + String(v).length + 4, 0);
    const total = [list, start, done].map(bytes).reduce((a, b) => a + b, 0);
    assert.ok(total < 4000, `poll round trip: ${total} bytes`);
    // At 32 kbit/s (4 kB a second) that's about a second of transfer.
  });
});
