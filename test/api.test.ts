import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { noticeText } from '../src/core/messages.js';
import { PROFILES } from '../src/core/policy.js';
import { ADMOB_UNIT, bornYearsAgo, harness, HOUR, INTERNAL, signAdmobQuery, STAFF } from './helpers.js';

const DAY = 24 * HOUR;

describe('joining', () => {
  it('a new member gets an eSIM and is online at 1 Mbit/s with a welcome bucket', async () => {
    const h = harness();
    const m = await h.join(20);
    assert.match(m.esim.activationCode, /^LPA:1\$/);

    const me = (await h.app.inject({ method: 'GET', url: '/v1/me', headers: m.auth })).json();
    assert.equal(me.plan, 'free');
    assert.equal(me.profile, 'FREE_1M');
    assert.equal(me.bucketMb, 50);
    assert.equal(me.rewardMbPerMessage, 50);
    assert.equal(me.networkSynced, true);
    assert.equal(h.network.profiles.get(m.esim.simId), 'FREE_1M');
    assert.equal(h.network.buckets.get(m.esim.simId), 50 + 5, 'plus the hidden 32 kbit/s reserve');
  });

  it('refuses members under the minimum age (13)', async () => {
    const h = harness();
    const res = await h.app.inject({ method: 'POST', url: '/v1/members', payload: { birthDate: '2014-06-01' } });
    assert.equal(res.statusCode, 403);
    assert.equal(res.json().error, 'below_min_age');
  });

  it('lets a 14-year-old join once a parent agrees', async () => {
    const h = harness({ minAge: 13 });
    const m = await h.join(14);
    const me = (await h.app.inject({ method: 'GET', url: '/v1/me', headers: m.auth })).json();
    assert.equal(me.isMinor, true);
    // Under the Dutch age of consent, ad networks treat the member as a child.
    assert.equal(me.adAge, 'child');
  });

  it('tells the app how ad networks treat the member: 16 and 17 as teens', async () => {
    const h = harness();
    const adAge = async (age: number) => {
      const m = await h.join(age);
      return (await h.app.inject({ method: 'GET', url: '/v1/me', headers: m.auth })).json().adAge;
    };
    assert.deepEqual([await adAge(16), await adAge(17), await adAge(18), await adAge(30)], ['teen', 'teen', 'adult', 'adult']);
  });

  it('rejects impossible birth dates', async () => {
    const h = harness();
    const res = await h.app.inject({ method: 'POST', url: '/v1/members', payload: { birthDate: '2001-02-30' } });
    assert.equal(res.statusCode, 400);
  });
});

describe('direct-sold sponsored messages', () => {
  it('credits data only after the full message has played, and only once', async () => {
    const h = harness();
    const m = await h.join(20);
    const start = await h.app.inject({ method: 'POST', url: '/v1/me/views', headers: m.auth });
    assert.equal(start.statusCode, 201);
    const view = start.json();
    const complete = (viewToken: string) =>
      h.app.inject({ method: 'POST', url: `/v1/me/views/${view.viewId}/complete`, headers: m.auth, payload: { viewToken } });

    assert.equal((await complete(view.viewToken)).json().error, 'too_early');
    h.clock.advance(15_000);
    assert.equal((await complete('not-the-token')).statusCode, 403);

    const done = await complete(view.viewToken);
    assert.equal(done.statusCode, 200);
    assert.equal(done.json().outcome, 'credited');
    assert.equal(done.json().status.bucketMb, 100);
    assert.equal(h.network.buckets.get(m.esim.simId), 100 + 5);

    assert.equal((await complete(view.viewToken)).json().error, 'already_completed');
  });

  it('expires views that are completed too late', async () => {
    const h = harness();
    const m = await h.join(20);
    const view = (await h.app.inject({ method: 'POST', url: '/v1/me/views', headers: m.auth })).json();
    h.clock.advance(601_000);
    const res = await h.app.inject({
      method: 'POST',
      url: `/v1/me/views/${view.viewId}/complete`,
      headers: m.auth,
      payload: { viewToken: view.viewToken },
    });
    assert.equal(res.statusCode, 410);
  });

  it("never shows an alcohol campaign to a minor, and rotates campaigns for adults", async () => {
    const h = harness();
    const minor = await h.join(17);
    const adult = await h.join(25);
    const campaignFor = async (auth: Record<string, string>) =>
      (await h.app.inject({ method: 'POST', url: '/v1/me/views', headers: auth })).json().campaign.id;

    assert.deepEqual([await campaignFor(minor.auth), await campaignFor(minor.auth), await campaignFor(minor.auth)], [
      'cmp_bikes',
      'cmp_bikes',
      'cmp_bikes',
    ]);
    assert.deepEqual(new Set([await campaignFor(adult.auth), await campaignFor(adult.auth)]), new Set(['cmp_beer', 'cmp_bikes']));
  });

  it('caps messages per Amsterdam day', async () => {
    const h = harness({ dailyMessageCap: 2 });
    const m = await h.join(20);
    for (let i = 0; i < 2; i++) {
      const v = (await h.app.inject({ method: 'POST', url: '/v1/me/views', headers: m.auth })).json();
      h.clock.advance(15_000);
      await h.app.inject({ method: 'POST', url: `/v1/me/views/${v.viewId}/complete`, headers: m.auth, payload: { viewToken: v.viewToken } });
    }
    const capped = await h.app.inject({ method: 'POST', url: '/v1/me/views', headers: m.auth });
    assert.equal(capped.statusCode, 429);

    h.clock.advance(DAY);
    assert.equal((await h.app.inject({ method: 'POST', url: '/v1/me/views', headers: m.auth })).statusCode, 201);
  });
});

describe('AdMob rewarded ads', () => {
  const callback = (h: ReturnType<typeof harness>, params: Record<string, string>) =>
    h.app.inject({ method: 'GET', url: `/v1/rewards/admob?${signAdmobQuery(params, h.privateKey)}` });

  it('credits a verified callback once, and refuses replays, forgeries and other publishers', async () => {
    const h = harness();
    const m = await h.join(20);
    const params = { ad_network: '5450213213286189855', ad_unit: ADMOB_UNIT, transaction_id: 'tx-1', user_id: await h.adTicket(m.auth), reward_amount: '1', reward_item: 'message', timestamp: '1762851600000' };

    const first = await callback(h, params);
    assert.equal(first.statusCode, 200);
    assert.deepEqual(first.json(), { outcome: 'credited', mb: 50 });

    const replay = await callback(h, params);
    assert.deepEqual(replay.json(), { outcome: 'duplicate', mb: 0 });

    const otherApp = await callback(h, { ...params, ad_unit: '9999999999', transaction_id: 'tx-2', user_id: await h.adTicket(m.auth) });
    assert.equal(otherApp.statusCode, 403);
    assert.equal(otherApp.json().error, 'unknown_ad_unit');

    const forged = signAdmobQuery({ ...params, transaction_id: 'tx-3' }, h.privateKey).replace('tx-3', 'tx-4');
    const forgedRes = await h.app.inject({ method: 'GET', url: `/v1/rewards/admob?${forged}` });
    assert.equal(forgedRes.statusCode, 403);
    assert.equal(forgedRes.json().error, 'invalid_signature');

    const me = (await h.app.inject({ method: 'GET', url: '/v1/me', headers: m.auth })).json();
    assert.equal(me.bucketMb, 100);
  });

  it('gives Google a one-time ticket per ad, never the member id', async () => {
    const h = harness();
    const m = await h.join(20);
    const ad = (userId: string, tx: string) => callback(h, { ad_unit: ADMOB_UNIT, transaction_id: tx, user_id: userId });

    // The member id itself no longer works as the user id.
    const byId = await ad(m.memberId, 'tx-id');
    assert.equal(byId.statusCode, 403);
    assert.equal(byId.json().error, 'unknown_ticket');

    const ticket = await h.adTicket(m.auth);
    const second = await h.adTicket(m.auth);
    assert.notEqual(ticket, second, 'a new value for every ad');
    for (const t of [ticket, second]) assert.ok(!t.includes(m.memberId) && !t.includes(m.memberId.slice(4)), 'nothing in it points at the member');

    assert.equal((await ad(ticket, 'tx-a')).json().outcome, 'credited');
    assert.equal((await ad(ticket, 'tx-a')).json().outcome, 'duplicate', "Google's retry of the same ad");
    const reused = await ad(ticket, 'tx-b');
    assert.equal(reused.statusCode, 409, 'one ticket, one ad');
    assert.equal(reused.json().error, 'ticket_used');

    h.clock.advance(2 * HOUR);
    const late = await ad(second, 'tx-c');
    assert.equal(late.statusCode, 410);
    assert.equal(late.json().error, 'ticket_expired');

    // Nobody else's ticket store fills up: one account gets a limited number per hour.
    let refused = 0;
    for (let i = 0; i < 40; i++) {
      const res = await h.app.inject({ method: 'POST', url: '/v1/me/ad-ticket', headers: m.auth });
      if (res.statusCode === 429) refused++;
    }
    assert.equal(refused, 10);
    assert.equal((await h.app.inject({ method: 'POST', url: '/v1/me/ad-ticket' })).statusCode, 401);
  });
});

describe('never cut off', () => {
  it('drops to 32 kbit/s when data runs out and sends a notification with no sponsor in it', async () => {
    const h = harness();
    const m = await h.join(20);
    const res = await h.balance(m.esim.simId, 0);
    assert.equal(res.json().status.profile, 'FLOOR_32K');
    assert.equal(h.network.profiles.get(m.esim.simId), 'FLOOR_32K');
    assert.deepEqual(h.push.sent, [{ token: m.pushToken, ...noticeText({ kind: 'bucketEmpty' }, 'en') }]);
  });

  it('ignores balance reports older than the latest credit', async () => {
    const h = harness();
    const m = await h.join(20);
    const reportedAt = new Date(h.clock.now().getTime() - 60_000).toISOString();
    const res = await h.balance(m.esim.simId, 0, reportedAt);
    assert.equal(res.json().applied, false);
    assert.equal(res.json().status.profile, 'FREE_1M');
  });

  it('a failed premium payment downgrades to free, retries without fees, and never bars the SIM', async () => {
    const h = harness();
    const m = await h.join(25);
    const sim = m.esim.simId;
    const status = async () => (await h.app.inject({ method: 'GET', url: '/v1/me', headers: m.auth })).json();
    const in30Days = () => new Date(h.clock.now().getTime() + 30 * DAY).toISOString();

    await h.payment(m.memberId, 'pay-1', 'payment.succeeded', in30Days());
    assert.equal(h.network.profiles.get(sim), 'PREMIUM_MAX');
    // All of the premium data used (and the rest): one notice that the premium data is used up, at 32 kbit/s now.
    await h.balance(sim, 0);
    assert.deepEqual(h.push.sent.map((s) => s.title), [noticeText({ kind: 'premiumDataUsed', gb: '10' }, 'en').title]);
    assert.equal((await status()).plan, 'premium', 'still premium: the next payment brings new premium data');
    h.push.sent.length = 0;

    // The paid month ends while the renewal debit is still settling: premium stays on.
    h.clock.advance(30 * DAY + HOUR);
    await h.bolt.tick();
    assert.equal((await status()).plan, 'premium');
    assert.equal((await status()).renewalPending, true);

    // Renewal fails: courtesy data, one service text, retry tomorrow.
    await h.payment(m.memberId, 'pay-2', 'payment.failed');
    let me = await status();
    assert.equal(me.profile, 'FREE_1M');
    assert.equal(me.bucketMb, 50);
    assert.equal(me.subscription, 'past_due');
    assert.deepEqual(h.push.sent.map((s) => s.title), [noticeText({ kind: 'paymentFailed' }, 'en').title]);

    // The same webhook delivered twice changes nothing.
    assert.equal((await h.payment(m.memberId, 'pay-2', 'payment.failed')).json().duplicate, true);

    assert.equal(await h.bolt.runDueRetries(), 0, 'not due yet');
    for (const [waitHours, eventId] of [[24, 'pay-3'], [72, 'pay-4'], [168, 'pay-5']] as const) {
      h.clock.advance(waitHours * HOUR);
      assert.equal((await h.bolt.tick()).retries, 1);
      await h.payment(m.memberId, eventId, 'payment.failed');
    }
    assert.deepEqual(h.payments.charges.map((c) => c.idempotencyKey), [
      `retry:${m.memberId}:1`,
      `retry:${m.memberId}:2`,
      `retry:${m.memberId}:3`,
    ]);
    me = await status();
    assert.equal(me.subscription, 'lapsed');
    assert.equal(me.plan, 'free');
    assert.equal(h.push.sent.length, 1, 'one notice per failure episode, not per retry');
    assert.deepEqual(h.payments.cancellations, [m.memberId], 'monthly charge stopped once retries ran out');

    // Paying later brings premium straight back.
    await h.payment(m.memberId, 'pay-6', 'payment.succeeded', in30Days());
    assert.equal((await status()).profile, 'PREMIUM_MAX');
    assert.equal(h.push.sent.at(-1)?.title, noticeText({ kind: 'paymentRecovered' }, 'en').title);

    // Through all of it, the SIM only ever moved between the three speed profiles.
    assert.ok(h.network.profileHistory.every((p) => PROFILES.includes(p.profile)));
  });

  it('ends premium after the grace period if no renewal result ever arrives', async () => {
    const h = harness();
    const m = await h.join(25);
    await h.payment(m.memberId, 'pay-1', 'payment.succeeded', new Date(h.clock.now().getTime() + 30 * DAY).toISOString());
    h.clock.advance(30 * DAY + 239 * HOUR);
    await h.bolt.tick();
    assert.equal(h.network.profiles.get(m.esim.simId), 'PREMIUM_MAX');
    h.clock.advance(2 * HOUR);
    await h.bolt.tick();
    assert.equal(h.network.profiles.get(m.esim.simId), 'FREE_1M');
  });

  it('keeps state during a network outage and catches up on the next tick', async () => {
    const h = harness();
    const m = await h.join(20);
    h.network.down = true;

    const v = (await h.app.inject({ method: 'POST', url: '/v1/me/views', headers: m.auth })).json();
    h.clock.advance(15_000);
    const done = await h.app.inject({ method: 'POST', url: `/v1/me/views/${v.viewId}/complete`, headers: m.auth, payload: { viewToken: v.viewToken } });
    assert.equal(done.json().outcome, 'credited');
    assert.equal(done.json().status.networkSynced, false);
    assert.equal(h.network.buckets.get(m.esim.simId), 50 + 5);

    // Someone pays for an eSIM and checks their age while the network is down: the payment is kept, the eSIM follows.
    const late = await h.signup(30);
    await h.payOrder(late.auth);
    await h.checkAge(late.auth, bornYearsAgo(30));
    assert.equal((await h.app.inject({ method: 'GET', url: '/v1/me', headers: late.auth })).json().esim.state, 'provisioning');

    h.network.down = false;
    assert.deepEqual(await h.bolt.tick(), { retries: 0, replacements: 0, checked: 2, failed: 0 });
    assert.equal(h.network.buckets.get(m.esim.simId), 100 + 5);
    assert.equal((await h.app.inject({ method: 'GET', url: '/v1/me', headers: m.auth })).json().networkSynced, true);
    const lateStatus = (await h.app.inject({ method: 'GET', url: '/v1/me', headers: late.auth })).json();
    assert.equal(lateStatus.esim.state, 'ready');
    assert.equal(lateStatus.profile, 'FREE_1M');
  });
});

describe('premium', () => {
  it('sends the checkout to a parent for under-18s', async () => {
    const h = harness();
    const minor = await h.join(17);
    const adult = await h.join(30);
    const minorRes = (await h.app.inject({ method: 'POST', url: '/v1/me/premium', headers: minor.auth })).json();
    const adultRes = (await h.app.inject({ method: 'POST', url: '/v1/me/premium', headers: adult.auth })).json();
    assert.equal(minorRes.payer, 'parent');
    assert.equal(adultRes.payer, 'member');
    assert.equal(adultRes.amountCents, 2000);
  });

  it('a cancelled premium runs to the end of the paid month, with no grace, then drops to free', async () => {
    const h = harness();
    const m = await h.join(30);
    const paidThrough = new Date(h.clock.now().getTime() + 30 * DAY).toISOString();
    await h.payment(m.memberId, 'pay-1', 'payment.succeeded', paidThrough);

    const res = await h.app.inject({ method: 'DELETE', url: '/v1/me/premium', headers: m.auth });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().subscription, 'cancelled');
    assert.equal(res.json().plan, 'premium');
    assert.deepEqual(h.payments.cancellations, [m.memberId]);
    assert.equal((await h.app.inject({ method: 'DELETE', url: '/v1/me/premium', headers: m.auth })).statusCode, 409);

    h.clock.advance(30 * DAY + HOUR);
    await h.bolt.tick();
    assert.equal(h.network.profiles.get(m.esim.simId), 'FREE_1M');
  });

  it('premium gives 10 GB at full speed a paid month; once it is used, the free rules apply until the next payment', async () => {
    const h = harness();
    const m = await h.join(20);
    const sim = m.esim.simId;
    const me = async () => (await h.app.inject({ method: 'GET', url: '/v1/me', headers: m.auth })).json();
    await h.payment(m.memberId, 'pay-1', 'payment.succeeded', '2026-12-11T09:00:00Z');
    let s = await me();
    assert.deepEqual([s.plan, s.profile, s.premiumDataMb, s.bucketMb], ['premium', 'PREMIUM_MAX', 10_000, 50 + 10_000]);
    assert.equal(h.network.buckets.get(sim), 55 + 10_000);

    // Use counts against the premium data first.
    await h.balance(sim, 3055);
    s = await me();
    assert.deepEqual([s.profile, s.premiumDataMb], ['PREMIUM_MAX', 3000]);
    await h.balance(sim, 45); // 3,010 MB more: the premium data is used, 40 MB of free data is left
    s = await me();
    assert.deepEqual([s.plan, s.profile, s.premiumDataMb, s.bucketMb], ['premium', 'FREE_1M', 0, 40]);
    assert.equal(h.network.profiles.get(sim), 'FREE_1M');
    assert.equal(h.push.sent.at(-1)?.title, noticeText({ kind: 'premiumDataUsed', gb: '10' }, 'en').title);
    // Free rules: messages and polls can bring more data, if the member wants.
    assert.ok(s.messagesLeftToday > 0);
    assert.equal((await h.app.inject({ method: 'POST', url: '/v1/me/views', headers: m.auth })).statusCode, 201);
    assert.equal((await h.app.inject({ method: 'POST', url: '/v1/me/premium', headers: m.auth })).statusCode, 409, 'still subscribed');

    // The next payment: a fresh 10 GB at full speed.
    await h.payment(m.memberId, 'pay-2', 'payment.succeeded', '2027-01-11T09:00:00Z');
    s = await me();
    assert.deepEqual([s.profile, s.premiumDataMb], ['PREMIUM_MAX', 10_000]);
  });

  it('premium members get no sponsored messages and earn no data from ads while they have premium data', async () => {
    const h = harness();
    const m = await h.join(20);
    await h.payment(m.memberId, 'pay-1', 'payment.succeeded', '2026-12-11T09:00:00Z');
    assert.equal((await h.app.inject({ method: 'POST', url: '/v1/me/views', headers: m.auth })).statusCode, 409);
    assert.equal((await h.app.inject({ method: 'POST', url: '/v1/me/premium', headers: m.auth })).statusCode, 409);

    const res = await h.app.inject({
      method: 'GET',
      url: `/v1/rewards/admob?${signAdmobQuery({ ad_unit: ADMOB_UNIT, transaction_id: 'tx-p', user_id: await h.adTicket(m.auth) }, h.privateKey)}`,
    });
    assert.deepEqual(res.json(), { outcome: 'not_eligible', mb: 0 });
  });
});

describe('server logs', () => {
  it('log the path of each request, never its query string, tokens or the sender\'s IP address', async () => {
    const log: string[] = [];
    const h = harness({}, { log });
    const m = await h.join(20);
    await h.app.inject({ method: 'GET', url: '/v1/me', headers: m.auth, remoteAddress: '203.0.113.77' });
    await h.app.inject({ method: 'GET', url: '/admin/api/members?q=0612345678', headers: STAFF });
    const ticket = await h.adTicket(m.auth);
    await h.app.inject({ method: 'GET', url: `/v1/rewards/admob?${signAdmobQuery({ ad_unit: ADMOB_UNIT, transaction_id: 'tx-log', user_id: ticket }, h.privateKey)}` });

    const text = log.join('');
    assert.match(text, /"path":"\/admin\/api\/members"/);
    assert.match(text, /"path":"\/v1\/rewards\/admob"/);
    for (const secret of ['0612345678', ticket, m.token, 'admin-test-token', 'signature=', m.memberId, '203.0.113.77', 'remoteAddress']) {
      assert.ok(!text.includes(secret), `the log must not contain ${secret}`);
    }
  });
});

describe('browser access', () => {
  it('answers CORS preflights only for configured origins', async () => {
    const h = harness({ corsOrigins: ['http://localhost:8081'] });
    const ok = await h.app.inject({ method: 'OPTIONS', url: '/v1/me', headers: { origin: 'http://localhost:8081' } });
    assert.equal(ok.statusCode, 204);
    assert.equal(ok.headers['access-control-allow-origin'], 'http://localhost:8081');
    // Every method the app uses, including changing the gender (PATCH) and the push token (PUT).
    for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) assert.match(String(ok.headers['access-control-allow-methods']), new RegExp(`\\b${method}\\b`));
    const other = await h.app.inject({ method: 'GET', url: '/health', headers: { origin: 'https://evil.example' } });
    assert.equal(other.headers['access-control-allow-origin'], undefined);
  });
});

describe('access', () => {
  it('needs a member token for /v1/me and the internal token for /internal', async () => {
    const h = harness();
    assert.equal((await h.app.inject({ method: 'GET', url: '/v1/me' })).statusCode, 401);
    assert.equal((await h.app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: 'Bearer nope' } })).statusCode, 401);
    const noToken = await h.app.inject({ method: 'POST', url: '/internal/network-events', payload: { simId: 'x', remainingMb: 0, observedAt: '2026-11-11T09:00:00Z' } });
    assert.equal(noToken.statusCode, 401);
  });

  it('refuses every internal call when no internal token is configured', async () => {
    const h = harness({ internalToken: '' });
    const payload = { simId: 'x', remainingMb: 0, observedAt: '2026-11-11T09:00:00Z' };
    const res = await h.app.inject({ method: 'POST', url: '/internal/network-events', headers: { authorization: 'Bearer ' }, payload });
    assert.equal(res.statusCode, 401);
    assert.equal((await h.app.inject({ method: 'POST', url: '/internal/network-events', headers: INTERNAL, payload })).statusCode, 401);
  });
});
