import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { groupsToShow } from '../src/core/campaigns.js';
import { harness, HOUR, STAFF, withCheck } from './helpers.js';

type H = ReturnType<typeof harness>;
type Member = Awaited<ReturnType<H['join']>>;

const QUESTIONS = [
  { text: 'How do you get to school or work?', options: ['Bike', 'Bus or train', 'Walk', 'Other'] },
  { text: 'Which snack do you like most?', options: ['Fruit', 'Crisps', 'Chocolate'] },
];

/** A two-question poll at €0.50 per answer: 233 MB per answer at €1.50/GB and a 30% margin. */
async function createPoll(h: H, extra: Record<string, unknown> = {}) {
  const res = await h.app.inject({
    method: 'POST',
    url: '/admin/api/campaigns',
    headers: STAFF,
    payload: { sponsor: 'Snack brand (example)', category: 'food', kind: 'poll', pollPriceCents: 50, pollQuestions: QUESTIONS, ...extra },
  });
  assert.equal(res.statusCode, 201, res.body);
  return res.json().id as string;
}

const listPolls = async (h: H, m: Member) => (await h.app.inject({ method: 'GET', url: '/v1/me/polls', headers: m.auth })).json();

async function start(h: H, m: Member, id: string) {
  const res = await h.app.inject({ method: 'POST', url: `/v1/me/polls/${id}/start`, headers: m.auth });
  return res;
}

/** Answer a poll: `answers` for the brand's questions, and BOLT's check question right (or wrong). */
async function answer(h: H, m: Member, id: string, answers: number[], checkRight = true) {
  const s = await start(h, m, id);
  assert.equal(s.statusCode, 201, s.body);
  const poll = s.json();
  h.clock.advance(poll.minSeconds * 1000);
  return h.app.inject({
    method: 'POST',
    url: `/v1/me/views/${poll.viewId}/answers`,
    headers: m.auth,
    payload: { viewToken: poll.viewToken, answers: withCheck(h.db, poll.viewId, answers, checkRight) },
  });
}

/** Where BOLT put its check question in a started poll. */
const checkPos = (h: H, viewId: string) => (h.db.prepare('SELECT check_pos FROM views WHERE id = ?').get(viewId) as { check_pos: number }).check_pos;

const report = async (h: H, id: string) => (await h.app.inject({ method: 'GET', url: `/admin/api/campaigns/${id}/report`, headers: STAFF })).json();
const close = (h: H, id: string) =>
  h.app.inject({ method: 'PATCH', url: `/admin/api/campaigns/${id}`, headers: STAFF, payload: { endsAt: h.clock.now().toISOString() } });

describe('sponsored polls', () => {
  it('pays a member far more than a message: 233 MB for two questions at €0.50 per answer', async () => {
    const h = harness();
    const id = await createPoll(h);
    const m = await h.join(20);
    assert.deepEqual(await listPolls(h, m), { leftToday: 5, blocked: false, blockedUntil: null, polls: [{ id, sponsor: 'Snack brand (example)', questions: 3, seconds: 9, rewardMb: 233 }] });

    const s = (await start(h, m, id)).json();
    // The brand's two questions, in order, and BOLT's check question somewhere among them.
    assert.equal(s.questions.length, 3);
    assert.deepEqual(s.questions.filter((_: unknown, i: number) => i !== checkPos(h, s.viewId)), QUESTIONS);
    assert.equal(s.rewardMb, 233);
    const answers = (body: unknown) => h.app.inject({ method: 'POST', url: `/v1/me/views/${s.viewId}/answers`, headers: m.auth, payload: body as object });
    const full = (own: number[]) => withCheck(h.db, s.viewId, own);

    // Read first, answer every question with a real choice.
    assert.equal((await answers({ viewToken: s.viewToken, answers: full([0, 1]) })).json().error, 'too_early');
    h.clock.advance(9000);
    assert.equal((await answers({ viewToken: s.viewToken, answers: [0, 1] })).json().error, 'invalid_answers', 'the check question needs an answer too');
    assert.equal((await answers({ viewToken: s.viewToken, answers: full([0, 3]) })).json().error, 'invalid_answers');
    assert.equal((await answers({ viewToken: 'nope', answers: full([0, 1]) })).statusCode, 403);
    // A poll can't be finished like a message, without answers.
    assert.equal(
      (await h.app.inject({ method: 'POST', url: `/v1/me/views/${s.viewId}/complete`, headers: m.auth, payload: { viewToken: s.viewToken } })).json().error,
      'answers_required',
    );

    const done = await answers({ viewToken: s.viewToken, answers: full([0, 1]) });
    assert.equal(done.json().outcome, 'credited');
    assert.equal(done.json().mb, 233);
    assert.equal(done.json().status.bucketMb, 50 + 233);
    assert.equal(h.network.buckets.get(m.esim.simId), 50 + 5 + 233);

    // Once per member.
    assert.equal((await answers({ viewToken: s.viewToken, answers: full([0, 1]) })).json().error, 'already_completed');
    assert.deepEqual((await listPolls(h, m)).polls, []);
    assert.equal((await start(h, m, id)).json().error, 'poll_unavailable');

    // The sponsor pays per answer, and the free plan counts it.
    assert.equal(h.campaigns.get(id).revenueCents, 50);
    const fp = h.bolt.freePlan.report();
    assert.equal(fp.revenueCents.polls, 50);
    assert.equal(fp.units.mbFromPolls, 233);
    assert.equal(fp.costCents.pollData, 35); // 233 MB at €1.50/GB
  });

  it('has a daily limit, and is not for premium members, before the eSIM, or outside the targeting', async () => {
    const h = harness({ dailyPollCap: 2 });
    const ids = [await createPoll(h), await createPoll(h), await createPoll(h)];
    await createPoll(h, { sponsor: 'Beer (example)', category: 'alcohol', minAge: 18 });
    await createPoll(h, { sponsor: 'Women only (example)', genders: ['female'] });

    const m = await h.join(20);
    for (const id of ids.slice(0, 2)) assert.equal((await answer(h, m, id, [1, 2])).statusCode, 200);
    const after = await listPolls(h, m);
    assert.equal(after.leftToday, 0);
    assert.equal((await start(h, m, ids[2]!)).json().error, 'daily_cap');

    const teen = await h.join(16, { gender: 'female' });
    assert.equal((await listPolls(h, teen)).polls.length, 3, 'no alcohol and no gender targeting for under-18s');

    const unpaid = await h.signup(20);
    assert.deepEqual((await h.app.inject({ method: 'GET', url: '/v1/me/polls', headers: unpaid.auth })).json(), { leftToday: 0, blocked: false, blockedUntil: null, polls: [] });
    const premium = await h.join(20);
    await h.payment(premium.memberId, 'pay-1', 'payment.succeeded', '2026-12-11T09:00:00Z');
    assert.deepEqual(await listPolls(h, premium), { leftToday: 0, blocked: false, blockedUntil: null, polls: [] });
  });

  it('keeps answers only as totals: never with a member, a time, or their other answers', async () => {
    const h = harness();
    const id = await createPoll(h);
    const m = await h.join(20, { gender: 'female' });
    await answer(h, m, id, [2, 0]);

    const columns = (h.db.prepare('PRAGMA table_info(poll_answers)').all() as { name: string }[]).map((c) => c.name);
    assert.deepEqual(columns, ['campaign_id', 'question', 'option', 'age_band', 'gender', 'country', 'count']);
    assert.deepEqual(h.db.prepare('SELECT question, option, age_band, gender, country, count FROM poll_answers ORDER BY question').all().map((r) => ({ ...r })), [
      { question: 0, option: 2, age_band: '18-24', gender: 'female', country: 'NL', count: 1 },
      { question: 1, option: 0, age_band: '18-24', gender: 'female', country: 'NL', count: 1 },
    ]);
    // What the member can download shows they took part, not what they answered.
    const exported = JSON.stringify((await h.app.inject({ method: 'GET', url: '/v1/me/export', headers: m.auth })).json());
    assert.ok(exported.includes('Snack brand (example)'));
    assert.ok(!exported.includes('Walk') && !exported.includes('Fruit'));
  });

  it('shows the sponsor answers only after the poll closes, with 10 or more answers, and never a small group', async () => {
    const h = harness({ dailyPollCap: 5 });
    const id = await createPoll(h);
    // 12 women of 18-24, 11 men over 25, and 3 women over 25.
    for (let i = 0; i < 12; i++) await answer(h, await h.join(20, { gender: 'female' }), id, [0, i % 3]);
    for (let i = 0; i < 11; i++) await answer(h, await h.join(30, { gender: 'male' }), id, [1, 2]);
    for (let i = 0; i < 3; i++) await answer(h, await h.join(30, { gender: 'female' }), id, [2, 0]);

    const open = (await report(h, id)).poll;
    assert.equal(open.available, false);
    assert.equal(open.reason, 'open');
    assert.equal(open.responses, 26);
    assert.equal(open.questions[0].totals, null);

    await close(h, id);
    const poll = (await report(h, id)).poll;
    assert.equal(poll.available, true);
    assert.deepEqual(poll.questions[0].totals, [12, 11, 3, 0]);
    // The 3 would be a group under 10 on its own, and so would a fold of just them: the 11 men are folded in too.
    assert.deepEqual(poll.questions[0].groups, [{ ageBand: '18-24', gender: 'female', country: 'NL', responses: 12, counts: [12, 0, 0, 0] }]);
    assert.deepEqual(poll.questions[0].otherGroups, { groups: 2, responses: 14, counts: [0, 11, 3, 0] });
    assert.deepEqual(poll.questions[1].totals, [7, 4, 15]);

    // The sponsor sees the same through their own login.
    const report2 = await h.campaigns.report(id);
    assert.deepEqual(report2.poll?.questions[1]?.totals, [7, 4, 15]);
    assert.equal(report2.totals.revenueCents, 26 * 50);
  });

  it('shows nothing when fewer than 10 people answered, even after it closed', async () => {
    const h = harness();
    const id = await createPoll(h);
    for (let i = 0; i < 9; i++) await answer(h, await h.join(20), id, [0, 0]);
    await close(h, id);
    const poll = (await report(h, id)).poll;
    assert.deepEqual([poll.available, poll.reason, poll.responses], [false, 'too_few', 9]);
  });

  it('checks the questions and the price, and locks the questions once people have answered', async () => {
    const h = harness();
    const post = (extra: Record<string, unknown>) =>
      h.app.inject({
        method: 'POST',
        url: '/admin/api/campaigns',
        headers: STAFF,
        payload: { sponsor: 'X', category: 'food', kind: 'poll', pollPriceCents: 50, pollQuestions: QUESTIONS, ...extra },
      });
    const six = Array.from({ length: 6 }, (_, i) => ({ text: `Q${i}?`, options: ['A', 'B'] }));
    assert.match((await post({ pollQuestions: six })).json().message, /1 to 5 questions/);
    assert.match((await post({ pollQuestions: [{ text: 'Q?', options: ['A'] }] })).json().message, /2 to 6 choices/);
    assert.match((await post({ pollQuestions: [{ text: 'Q?', options: ['Yes', 'yes'] }] })).json().message, /must differ/);
    assert.equal((await post({ pollPriceCents: null })).json().error, 'invalid_poll');
    const cheap = await post({ pollPriceCents: 10 });
    assert.equal(cheap.json().error, 'price_too_low');
    assert.match(cheap.json().message, /€0\.11 per answer/);
    // Messages still need a video.
    assert.equal(
      (await h.app.inject({ method: 'POST', url: '/admin/api/campaigns', headers: STAFF, payload: { sponsor: 'X', category: 'food', cpmCents: 2000 } })).json().error,
      'creative_required',
    );

    const id = await createPoll(h);
    const edit = (body: object) => h.app.inject({ method: 'PATCH', url: `/admin/api/campaigns/${id}`, headers: STAFF, payload: body });
    const three = [...QUESTIONS, { text: 'Do you play sports?', options: ['Yes', 'No'] }];
    assert.equal((await edit({ pollQuestions: three })).json().durationSec, 9, 'more questions take longer');
    await answer(h, await h.join(20), id, [0, 0, 1]);
    assert.equal((await edit({ pollQuestions: QUESTIONS })).json().error, 'poll_answered');
    assert.equal((await edit({ pollPriceCents: 60 })).statusCode, 200);
  });
});

describe('honest answers', () => {
  const memberStatus = async (h: H, m: Member) => (await h.app.inject({ method: 'GET', url: '/v1/me', headers: m.auth })).json();

  it('puts a new check question into every poll, in the member\'s language, and the brand never sees it', async () => {
    const h = harness();
    const acme = (await h.app.inject({ method: 'POST', url: '/admin/api/sponsors', headers: STAFF, payload: { name: 'Snacks' } })).json();
    const id = await createPoll(h, { sponsorAccountId: acme.id });

    // Each member gets their own check, at a random place, and the phone never gets its right answer.
    const places = new Set<number>();
    const texts = new Set<string>();
    for (let i = 0; i < 12; i++) {
      const s = (await start(h, await h.join(20), id)).json();
      const pos = checkPos(h, s.viewId);
      places.add(pos);
      texts.add(s.questions[pos].text);
      assert.deepEqual(Object.keys(s.questions[pos]).sort(), ['options', 'text']);
      assert.ok(!/answer|check/.test(JSON.stringify(s)));
    }
    assert.ok(places.size > 1 && texts.size > 1, 'not the same check every time');
    const dutch = await h.join(20);
    const nl = (await h.app.inject({ method: 'POST', url: `/v1/me/polls/${id}/start?lang=nl`, headers: dutch.auth })).json();
    assert.match(nl.questions[checkPos(h, nl.viewId)].text, /^(Laat zien dat je de vragen leest|Hoeveel is|Welke dag|Welk getal|Welke hiervan)/);

    // Answered right: credited, and only the brand's two questions are counted.
    const m = await h.join(20);
    const done = (await answer(h, m, id, [0, 2])).json();
    assert.deepEqual([done.outcome, done.mb, done.strikesLeft], ['credited', 233, 3]);
    const rows = h.db.prepare('SELECT question, option FROM poll_answers WHERE campaign_id = ? ORDER BY question').all(id) as { question: number; option: number }[];
    assert.deepEqual(rows.map((r) => [r.question, r.option]), [[0, 0], [1, 2]]);

    // The brand sees only its own questions.
    const brand = { authorization: `Bearer ${acme.token}` };
    assert.deepEqual((await h.app.inject({ method: 'GET', url: '/sponsor/api/campaigns', headers: brand })).json()[0].questions, QUESTIONS);
    for (let i = 0; i < 10; i++) await answer(h, await h.join(20), id, [1, 1]);
    await close(h, id);
    const results = (await h.app.inject({ method: 'GET', url: `/sponsor/api/campaigns/${id}/report`, headers: brand })).json().poll;
    assert.deepEqual(results.questions.map((q: { text: string }) => q.text), QUESTIONS.map((q) => q.text));
    assert.deepEqual(results.questions[1].totals, [0, 10, 1]);
  });

  it('a wrong check gives no data and costs the brand nothing; after three, polls are off for a day', async () => {
    const h = harness();
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) ids.push(await createPoll(h));
    const m = await h.join(20);

    const first = (await answer(h, m, ids[0]!, [0, 1], false)).json();
    assert.deepEqual([first.outcome, first.mb, first.keptMb, first.strikesLeft, first.blockedUntil], ['failed_check', 0, 0, 2, null]);
    assert.equal(first.status.bucketMb, 50, 'no data');
    assert.equal(h.campaigns.get(ids[0]!).revenueCents, 0, 'the brand pays nothing for it');
    assert.equal(h.bolt.freePlan.report().revenueCents.polls, 0);
    assert.equal((h.db.prepare('SELECT COUNT(*) AS n FROM poll_answers WHERE campaign_id = ?').get(ids[0]!) as { n: number }).n, 0, 'not counted');
    assert.equal((await start(h, m, ids[0]!)).json().error, 'poll_unavailable', 'no second try at the same poll');

    assert.equal((await answer(h, m, ids[1]!, [2, 0], false)).json().strikesLeft, 1);
    const third = (await answer(h, m, ids[2]!, [1, 1], false)).json();
    const until = new Date(h.clock.now().getTime() + 24 * HOUR).toISOString();
    assert.deepEqual([third.outcome, third.mb, third.strikesLeft, third.blockedUntil], ['polls_blocked', 0, 0, until]);
    assert.deepEqual(await listPolls(h, m), { leftToday: 0, blocked: true, blockedUntil: until, polls: [] });
    const refused = await start(h, m, ids[3]!);
    assert.deepEqual([refused.statusCode, refused.json().error], [403, 'polls_blocked']);
    assert.deepEqual((await memberStatus(h, m)).polls, { strikesLeft: 0, blocked: true, blockedUntil: until });

    // Only the count is kept, never what was answered.
    assert.equal((h.db.prepare('SELECT poll_strikes FROM members WHERE id = ?').get(m.memberId) as { poll_strikes: number }).poll_strikes, 3);
    const history = JSON.stringify(h.db.prepare('SELECT type, detail FROM events WHERE member_id = ?').all(m.memberId));
    assert.ok(history.includes('polls.paused') && !history.includes('Crisps') && !history.includes('Bike'));

    // Still off just before the day is over; back by themselves after it, with the count started again.
    h.clock.advance(24 * HOUR - 60_000);
    assert.equal((await listPolls(h, m)).blocked, true);
    h.clock.advance(60_000);
    assert.deepEqual(await listPolls(h, m), { leftToday: 5, blocked: false, blockedUntil: null, polls: [{ id: ids[3], sponsor: 'Snack brand (example)', questions: 3, seconds: 9, rewardMb: 233 }] });
    assert.deepEqual((await memberStatus(h, m)).polls, { strikesLeft: 3, blocked: false, blockedUntil: null });
    assert.equal((await answer(h, m, ids[3]!, [0, 1], false)).json().strikesLeft, 2, 'a new count');
  });

  it('lets support switch polls back on before the day is over', async () => {
    const h = harness({ pollStrikeLimit: 1 });
    const ids = [await createPoll(h), await createPoll(h)];
    const m = await h.join(20);
    assert.equal((await answer(h, m, ids[0]!, [0, 0], false)).json().outcome, 'polls_blocked');

    const restored = await h.app.inject({ method: 'POST', url: `/admin/api/members/${m.memberId}/restore-polls`, headers: STAFF });
    assert.deepEqual(restored.json().polls, { strikesLeft: 1, blocked: false, blockedUntil: null });
    assert.deepEqual((await listPolls(h, m)).polls.map((p: { id: string }) => p.id), [ids[1]]);
    assert.ok(h.staffAccounts.recent().some((a) => a.action === 'member.polls_restored' && a.target === m.memberId));
  });
});

describe('small groups in reports', () => {
  it('folds groups under 10, and more if the fold itself would be under 10', () => {
    const g = (size: number) => ({ size });
    const sizes = (r: { shown: { size: number }[]; folded: { size: number }[] }) => [r.shown.map((x) => x.size), r.folded.map((x) => x.size)];
    assert.deepEqual(sizes(groupsToShow([g(12), g(30)])), [[12, 30], []]);
    assert.deepEqual(sizes(groupsToShow([g(12), g(11), g(3)])), [[12], [3, 11]]);
    assert.deepEqual(sizes(groupsToShow([g(12), g(4), g(7)])), [[12], [4, 7]]);
    assert.deepEqual(sizes(groupsToShow([g(12), g(3)])), [[], [3, 12]]);
    assert.deepEqual(sizes(groupsToShow([g(2)])), [[], [2]]);
  });
});
