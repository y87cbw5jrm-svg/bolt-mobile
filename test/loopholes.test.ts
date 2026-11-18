import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadConfig } from '../src/config.js';
import { signTapResearchQuery } from '../src/verify/surveys.js';
import { bornYearsAgo, harness, HOUR, INTERNAL, STAFF, withCheck } from './helpers.js';

type H = ReturnType<typeof harness>;
type Auth = Record<string, string>;
const me = async (h: H, auth: Auth) => (await h.app.inject({ method: 'GET', url: '/v1/me', headers: auth })).json();

describe('one thing at a time: videos and polls cannot run side by side', () => {
  it('counts one answer per member per poll, however often they start it', async () => {
    const h = harness();
    const created = await h.app.inject({
      method: 'POST',
      url: '/admin/api/campaigns',
      headers: STAFF,
      payload: { sponsor: 'Snack brand (example)', category: 'food', kind: 'poll', pollPriceCents: 50, pollQuestions: [{ text: 'Bike or bus?', options: ['Bike', 'Bus'] }] },
    });
    const id = created.json().id as string;
    const m = await h.join(20);
    const started = [];
    for (let i = 0; i < 5; i++) started.push((await h.app.inject({ method: 'POST', url: `/v1/me/polls/${id}/start`, headers: m.auth })).json());
    h.clock.advance(30_000);
    const results = [];
    for (const v of started) {
      const r = await h.app.inject({ method: 'POST', url: `/v1/me/views/${v.viewId}/answers`, headers: m.auth, payload: { viewToken: v.viewToken, answers: withCheck(h.db, v.viewId, [0], true) } });
      results.push(r.json().outcome ?? r.json().error);
    }
    assert.deepEqual(results, ['view_superseded', 'view_superseded', 'view_superseded', 'view_superseded', 'credited']);
    assert.equal(h.campaigns.get(id).finished, 1, 'the brand pays for one answer');
    assert.equal((await h.app.inject({ method: 'POST', url: `/v1/me/polls/${id}/start`, headers: m.auth })).statusCode, 409, 'and it is not offered again');
  });

  it('pays for videos only one after the other', async () => {
    const h = harness();
    const m = await h.join(20);
    const before = (await me(h, m.auth)).bucketMb;
    const start = async () => (await h.app.inject({ method: 'POST', url: '/v1/me/views', headers: m.auth })).json();
    const finish = (v: { viewId: string; viewToken: string }) =>
      h.app.inject({ method: 'POST', url: `/v1/me/views/${v.viewId}/complete`, headers: m.auth, payload: { viewToken: v.viewToken } });

    // Six started at once, finished after the length of one: only the last one counts.
    const views = [];
    for (let i = 0; i < 6; i++) views.push(await start());
    h.clock.advance(15_000);
    const outcomes = [];
    for (const v of views) outcomes.push((await finish(v)).json().outcome ?? (await finish(v)).json().error);
    assert.deepEqual(outcomes, ['view_superseded', 'view_superseded', 'view_superseded', 'view_superseded', 'view_superseded', 'credited']);
    assert.equal((await me(h, m.auth)).bucketMb, before + 50);

    // Watching one after the other still works as before.
    const next = await start();
    h.clock.advance(15_000);
    assert.equal((await finish(next)).json().outcome, 'credited');
    assert.equal((await me(h, m.auth)).bucketMb, before + 100);
  });
});

describe('a stolen survey-company key', () => {
  const TAP = { entryUrl: 'https://www.tapresearch.com/supply_api/v4/app_titles/t/placements/s/redirect', apiSecret: 'stolen-secret' };
  const forged = (h: H, uid: string, cpid: string, revenue: string) =>
    h.app.inject({ method: 'GET', url: `/v1/rewards/tapresearch?${signTapResearchQuery(new URLSearchParams({ cpid, revenue, uid }).toString(), TAP.apiSecret)}` });

  it('cannot take more than the daily limit per member', async () => {
    const h = harness({ tapresearch: TAP });
    const m = await h.join(30);
    await h.app.inject({ method: 'POST', url: '/v1/me/surveys/tapresearch/opt-in', headers: m.auth });
    const uid = new URL((await h.app.inject({ method: 'POST', url: '/v1/me/surveys/tapresearch', headers: m.auth })).json().url).searchParams.get('uid')!;
    const before = (await me(h, m.auth)).bucketMb;

    const codes = [];
    for (let i = 0; i < 50; i++) codes.push((await forged(h, uid, `forged-${i}`, '20')).statusCode);
    assert.deepEqual([codes[0], codes[1], codes[49]], [200, 429, 429], '$20 fits under $30 a day; the second $20 does not');
    assert.equal((await forged(h, uid, 'small', '10')).json().outcome, 'credited', 'up to the limit');
    assert.equal((await forged(h, uid, 'one-more', '0.50')).statusCode, 429);
    // $30 at €0.80 with a 30% margin and €1.50 per GB: 11.2 GB, not the 370 GB the 50 callbacks asked for.
    assert.equal((await me(h, m.auth)).bucketMb, before + 7466 + 3733);
    assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM survey_payments').get()!.n, 2, 'refused callbacks leave nothing behind');

    // A refused callback that the company sends again a day later is credited then.
    h.clock.advance(25 * HOUR);
    assert.equal((await forged(h, uid, 'forged-1', '20')).json().outcome, 'credited');
  });

  it('has a limit the operator can set, never off', () => {
    assert.equal(loadConfig({}).surveyDailyCapUsd, 30);
    assert.equal(loadConfig({ SURVEY_DAILY_CAP_USD: '60' }).surveyDailyCapUsd, 60);
    assert.throws(() => loadConfig({ SURVEY_DAILY_CAP_USD: '0' }), /at least 1/);
  });
});

describe('the parent page under pressure', () => {
  const parentOf = async (h: H, auth: Auth) => ({
    authorization: `Bearer ${new URL((await h.app.inject({ method: 'POST', url: '/v1/me/parent-link', headers: auth })).json().url).hash.slice(1)}`,
  });

  it('keeps the link the parent paid with, even if the child made a new one meanwhile', async () => {
    const h = harness({ minAge: 13 });
    const child = await h.signup(14);
    const parent = await parentOf(h, child.auth);
    assert.equal((await h.app.inject({ method: 'POST', url: '/v1/parent/consent', headers: parent, payload: { childBirthDate: bornYearsAgo(14) } })).statusCode, 200);
    const orderId = h.payments.oneOffs.at(-1)!.orderId;

    // While the parent is on the payment page, the child makes a new link.
    const newer = await parentOf(h, child.auth);
    await h.app.inject({ method: 'POST', url: '/internal/order-events', headers: INTERNAL, payload: { eventId: 'paid-1', orderId, type: 'order.paid' } });
    // The parent's own link is the one that works again, to finish with their bank; the child can't make another.
    assert.equal((await h.app.inject({ method: 'GET', url: '/v1/parent', headers: newer })).statusCode, 404);
    assert.equal((await h.app.inject({ method: 'POST', url: '/v1/me/parent-link', headers: child.auth })).json().error, 'parent_paid');
    const step2 = (await h.app.inject({ method: 'POST', url: '/v1/parent/consent', headers: parent, payload: { childBirthDate: bornYearsAgo(14) } })).json();
    assert.equal((await h.bankCheck(step2.ageCheckUrl, { birthDate: bornYearsAgo(40) })).headers.location, '/parent?check=ok');

    const page = await h.app.inject({ method: 'GET', url: '/v1/parent', headers: parent });
    assert.deepEqual([page.statusCode, page.json().consentGiven], [200, true], "the parent's own link still works");
    assert.equal((await h.app.inject({ method: 'GET', url: '/v1/parent', headers: newer })).statusCode, 404, 'the newer link does not');
    // So the parent who agreed can still withdraw.
    const gone = await h.app.inject({ method: 'POST', url: '/v1/parent/withdraw', headers: parent, payload: { confirm: 'DELETE' } });
    assert.equal(gone.statusCode, 200, gone.body);
    assert.equal((await h.app.inject({ method: 'GET', url: '/v1/me', headers: child.auth })).statusCode, 401);
  });

  it('limits how often agreeing can start a payment', async () => {
    const h = harness({ minAge: 13 });
    const child = await h.signup(14);
    const parent = await parentOf(h, child.auth);
    const codes = [];
    for (let i = 0; i < 25; i++) codes.push((await h.app.inject({ method: 'POST', url: '/v1/parent/consent', headers: parent, payload: { childBirthDate: bornYearsAgo(14) } })).statusCode);
    assert.equal(codes.filter((c) => c === 200).length, 20);
    assert.equal(codes.at(-1), 429);
    assert.equal(h.payments.oneOffs.length, 20);
  });
});

describe('before BOLT has started for a member', () => {
  it('asks for no ads, polls, surveys or payments for a child whose parent has not agreed', async () => {
    const h = harness({ minAge: 13, bitlabs: { appToken: 't', appSecret: 's', s2sToken: 'k' } });
    const child = await h.signup(14);
    const code = async (method: 'GET' | 'POST', url: string) => (await h.app.inject({ method, url, headers: child.auth })).statusCode;
    assert.deepEqual(
      [await code('POST', '/v1/me/ad-ticket'), await code('POST', '/v1/me/views'), await code('POST', '/v1/me/esim-order'), await code('POST', '/v1/me/surveys/bitlabs'), await code('POST', '/v1/me/premium')],
      [409, 409, 403, 403, 409],
    );
    assert.deepEqual((await h.app.inject({ method: 'GET', url: '/v1/me/polls', headers: child.auth })).json().polls, []);
    assert.deepEqual((await h.app.inject({ method: 'GET', url: '/v1/me/offers', headers: child.auth })).json(), []);
  });
});

describe('sponsor videos', () => {
  const create = (h: H, creativeUrl: string) =>
    h.app.inject({ method: 'POST', url: '/admin/api/campaigns', headers: STAFF, payload: { sponsor: 'Example', category: 'food', creativeUrl, durationSec: 15, cpmCents: 900 } });

  it('are only accepted over https', async () => {
    const h = harness();
    for (const url of ['http://cdn.example.invalid/a.mp4', 'javascript:alert(1)', 'file:///etc/passwd', 'not a link']) {
      const res = await create(h, url);
      assert.deepEqual([res.statusCode, res.json().error], [400, 'invalid_video_url'], url);
    }
    const ok = await create(h, 'https://cdn.example.invalid/a.mp4');
    assert.equal(ok.statusCode, 201, ok.body);
    const patch = await h.app.inject({ method: 'PATCH', url: `/admin/api/campaigns/${ok.json().id}`, headers: STAFF, payload: { creativeUrl: 'http://cdn.example.invalid/a.mp4' } });
    assert.equal(patch.statusCode, 400);
  });
});

describe('what a member earned today', () => {
  it('adds up messages, polls and surveys, not welcome data, and starts again the next day', async () => {
    const h = harness();
    const m = await h.join(20);
    assert.equal((await me(h, m.auth)).earnedTodayMb, 0, 'welcome data is not earned');
    const v = (await h.app.inject({ method: 'POST', url: '/v1/me/views', headers: m.auth })).json();
    h.clock.advance(15_000);
    await h.app.inject({ method: 'POST', url: `/v1/me/views/${v.viewId}/complete`, headers: m.auth, payload: { viewToken: v.viewToken } });
    assert.equal((await me(h, m.auth)).earnedTodayMb, 50);
    h.clock.advance(24 * HOUR);
    assert.equal((await me(h, m.auth)).earnedTodayMb, 0);
  });
});
