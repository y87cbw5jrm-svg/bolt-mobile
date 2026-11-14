import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadConfig } from '../src/config.js';
import { signBitlabsUrl, verifyBitlabsUrl } from '../src/verify/bitlabs.js';
import { ADMOB_UNIT, harness, HOUR, signAdmobQuery } from './helpers.js';

const BITLABS = { appToken: 'app-token-test', appSecret: 'app-secret-test', s2sToken: 's2s-token-test' };
const withSurveys = (overrides: Parameters<typeof harness>[0] = {}) => harness({ bitlabs: BITLABS, ...overrides });
type H = ReturnType<typeof harness>;

/** BitLabs calling BOLT: the whole URL, signed with the app secret. */
function bitlabs(h: H, path: string, params: Record<string, string>, secret = BITLABS.appSecret) {
  const signed = signBitlabsUrl(`${h.config.publicBaseUrl}${path}?${new URLSearchParams(params)}`, secret);
  return h.app.inject({ method: 'GET', url: signed.slice(h.config.publicBaseUrl.length) });
}
const paid = (h: H, uid: string, tx: string, usd: string, more: Record<string, string> = {}) =>
  bitlabs(h, '/v1/rewards/bitlabs', { uid, tx, usd, type: 'COMPLETE', ...more });
const takenBack = (h: H, uid: string, tx: string, usd: string, ref: string) => bitlabs(h, '/v1/rewards/bitlabs', { uid, tx, usd, type: 'RECONCILIATION', ref });

async function openSurveys(h: H, auth: Record<string, string>) {
  const res = await h.app.inject({ method: 'POST', url: '/v1/me/surveys', headers: auth });
  assert.equal(res.statusCode, 200, res.body);
  const url = new URL(res.json().url as string);
  return { url, uid: url.searchParams.get('uid')! };
}
const me = async (h: H, auth: Record<string, string>) => (await h.app.inject({ method: 'GET', url: '/v1/me', headers: auth })).json();

describe('rewarded surveys (BitLabs)', () => {
  it('are offered from 16, only when BOLT has a survey network', async () => {
    const off = harness();
    const a = await off.join(17);
    assert.equal((await me(off, a.auth)).surveys, null);
    assert.equal((await off.app.inject({ method: 'POST', url: '/v1/me/surveys', headers: a.auth })).statusCode, 403);

    const h = withSurveys({ minAge: 13 });
    const young = await h.join(15, { parentalConsentRef: 'consent-ref-001' });
    assert.equal((await me(h, young.auth)).surveys, null);
    assert.equal((await h.app.inject({ method: 'POST', url: '/v1/me/surveys', headers: young.auth })).json().error, 'surveys_unavailable');
    const sixteen = await h.join(16);
    assert.deepEqual((await me(h, sixteen.auth)).surveys, { on: false, off: null, owedMb: 0, paused: false });

    assert.throws(() => loadConfig({ SURVEY_MIN_AGE: '15' }), /below 16/);
    assert.throws(() => loadConfig({ BITLABS_APP_TOKEN: 'x' }), /together/);
  });

  it('give BitLabs only a random id, and open the survey wall with it', async () => {
    const h = withSurveys();
    const m = await h.join(16);
    const { url, uid } = await openSurveys(h, m.auth);
    assert.equal(url.origin, 'https://web.bitlabs.ai');
    assert.deepEqual(
      Object.fromEntries(url.searchParams),
      { uid, token: BITLABS.appToken, display_mode: 'surveys', in_app: 'true' },
      'nothing else: no member id, age, advertising id or name',
    );
    assert.match(uid, /^[0-9a-f-]{36}$/);
    assert.ok(!uid.includes(m.memberId));
    assert.equal((await openSurveys(h, m.auth)).uid, uid, 'the same id every time');
    assert.equal((await me(h, m.auth)).surveys.on, true);
  });

  it('pay data for what BitLabs pays, once per survey, after the margin', async () => {
    const h = withSurveys();
    const m = await h.join(20);
    const { uid } = await openSurveys(h, m.auth);
    const before = (await me(h, m.auth)).bucketMb;

    // $1.00 counts as €0.80. 30% margin, €1.50 per GB: €0.56 of data is 373 MB.
    const res = await paid(h, uid, 'tx-1', '1.00');
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json(), { outcome: 'credited', mb: 373 });
    assert.equal((await me(h, m.auth)).bucketMb, before + 373);
    assert.equal(h.network.buckets.get(m.esim.simId)! >= before + 373, true, 'pushed to the network');

    assert.equal((await paid(h, uid, 'tx-1', '1.00')).json().outcome, 'duplicate');
    assert.equal((await me(h, m.auth)).bucketMb, before + 373);
    // A screen-out BitLabs pays nothing for gives nothing.
    assert.deepEqual((await paid(h, uid, 'tx-2', '0', { type: 'SCREENOUT' })).json(), { outcome: 'nothing_paid', mb: 0 });

    const plan = (await h.app.inject({ method: 'GET', url: '/admin/api/free-plan', headers: { authorization: 'Bearer admin-test-token' } })).json();
    assert.equal(plan.revenueCents.surveys, 80);
    assert.equal(plan.units.mbFromSurveys, 373);
  });

  it('refuse callbacks that BitLabs did not sign', async () => {
    const h = withSurveys();
    const m = await h.join(20);
    const { uid } = await openSurveys(h, m.auth);
    assert.equal((await paid(h, uid, 'tx-1', '1.00', {})).statusCode, 200);

    const forged = await bitlabs(h, '/v1/rewards/bitlabs', { uid, tx: 'tx-2', usd: '50' }, 'not-the-secret');
    assert.equal(forged.statusCode, 403);
    const signed = signBitlabsUrl(`${h.config.publicBaseUrl}/v1/rewards/bitlabs?${new URLSearchParams({ uid, tx: 'tx-3', usd: '1' })}`, BITLABS.appSecret);
    const tampered = signed.replace('usd=1', 'usd=9').slice(h.config.publicBaseUrl.length);
    assert.equal((await h.app.inject({ method: 'GET', url: tampered })).statusCode, 403);
    const unsigned = await h.app.inject({ method: 'GET', url: `/v1/rewards/bitlabs?uid=${uid}&tx=tx-4&usd=1` });
    assert.equal(unsigned.statusCode, 403);
    // Signed for another server: the host is part of what BitLabs signs.
    assert.equal(verifyBitlabsUrl(signBitlabsUrl('https://elsewhere.example/v1/rewards/bitlabs?uid=a&tx=b&usd=1', BITLABS.appSecret).replace('elsewhere.example', 'api.bolt.example'), BITLABS.appSecret), null);
    // App currency sent by mistake instead of dollars: refused, not hundreds of GB.
    assert.equal((await paid(h, uid, 'tx-6', '500')).statusCode, 422);
    // Not set up: the endpoint doesn't exist.
    assert.equal((await paid(harness(), uid, 'tx-5', '1.00')).statusCode, 404);
  });

  it('turn a taken-back survey into data owed, paid back from what the member earns next', async () => {
    const h = withSurveys();
    const m = await h.join(20);
    const { uid } = await openSurveys(h, m.auth);
    await paid(h, uid, 'tx-1', '1.00');
    const bucket = (await me(h, m.auth)).bucketMb;

    const back = await takenBack(h, uid, 'rtx-1', '-1.00', 'tx-1');
    assert.deepEqual(back.json(), { outcome: 'taken_back', mb: 373 });
    assert.equal((await takenBack(h, uid, 'rtx-1', '-1.00', 'tx-1')).json().outcome, 'duplicate');
    assert.equal((await takenBack(h, uid, 'rtx-1b', '-1.00', 'tx-1')).json().outcome, 'already_reversed');
    const owing = await me(h, m.auth);
    assert.equal(owing.surveys.owedMb, 373);
    assert.equal(owing.bucketMb, bucket, 'data already on the line stays: it is owed instead');

    // The next ad pays the debt first.
    const ad = await h.app.inject({
      method: 'GET',
      url: `/v1/rewards/admob?${signAdmobQuery({ ad_unit: ADMOB_UNIT, transaction_id: 'ad-1', user_id: await h.adTicket(m.auth) }, h.privateKey)}`,
    });
    assert.equal(ad.statusCode, 200, ad.body);
    const after = await me(h, m.auth);
    assert.equal(after.bucketMb, bucket, 'the ad went to the debt');
    assert.equal(after.surveys.owedMb, 373 - 50);

    const plan = (await h.app.inject({ method: 'GET', url: '/admin/api/free-plan', headers: { authorization: 'Bearer admin-test-token' } })).json();
    assert.equal(plan.revenueCents.surveys, 0, 'the money is gone');
    assert.equal(plan.units.mbTakenBack, 373 - 50, 'what is still owed is a cost the margin covers');
  });

  it('switch off for good after 3 taken-back surveys', async () => {
    const h = withSurveys();
    const m = await h.join(20);
    const { uid } = await openSurveys(h, m.auth);
    for (let i = 1; i <= 3; i++) {
      await paid(h, uid, `tx-${i}`, '0.50');
      await takenBack(h, uid, `rtx-${i}`, '-0.50', `tx-${i}`);
    }
    assert.equal((await me(h, m.auth)).surveys.off, 'reversals');
    const res = await h.app.inject({ method: 'POST', url: '/v1/me/surveys', headers: m.auth });
    assert.deepEqual([res.statusCode, res.json().error], [403, 'surveys_off']);
    // A payment that was still on its way is still credited: BitLabs paid for it.
    assert.equal((await paid(h, uid, 'tx-late', '0.50')).json().outcome, 'credited');
  });

  it("follow BitLabs' bans, and lift them when BitLabs does", async () => {
    const h = withSurveys();
    const m = await h.join(20);
    const { uid } = await openSurveys(h, m.auth);
    const ban = (status: string, type = 'surveys') => bitlabs(h, '/v1/rewards/bitlabs/ban', { uid, type, status });

    assert.equal((await ban('banned', 'offers')).json().outcome, 'ignored', 'BOLT only shows surveys');
    assert.equal((await me(h, m.auth)).surveys.off, null);
    assert.equal((await ban('review')).statusCode, 200);
    assert.equal((await me(h, m.auth)).surveys.off, 'network');
    assert.equal((await h.app.inject({ method: 'POST', url: '/v1/me/surveys', headers: m.auth })).statusCode, 403);
    await ban('active');
    assert.equal((await me(h, m.auth)).surveys.off, null);
    assert.equal((await bitlabs(h, '/v1/rewards/bitlabs/ban', { uid, type: 'surveys', status: 'banned' }, 'wrong')).statusCode, 403);
  });

  it('ask BitLabs to delete its profile when the member turns surveys off, and use a new id after', async () => {
    const h = withSurveys();
    const m = await h.join(20);
    const { uid } = await openSurveys(h, m.auth);
    h.surveys.down = true;
    const off = await h.app.inject({ method: 'DELETE', url: '/v1/me/surveys', headers: m.auth });
    assert.equal(off.statusCode, 200);
    assert.equal(off.json().surveys.on, false);
    assert.deepEqual(h.surveys.deleted, [], 'BitLabs was down');
    h.surveys.down = false;
    await h.bolt.tick();
    assert.deepEqual(h.surveys.deleted, [uid], 'retried on the next tick');
    await h.bolt.tick();
    assert.deepEqual(h.surveys.deleted, [uid], 'once');

    // A survey finished before turning off still pays: the old id still finds the member.
    assert.equal((await paid(h, uid, 'tx-1', '1.00')).json().outcome, 'credited');
    const again = await openSurveys(h, m.auth);
    assert.notEqual(again.uid, uid, 'a new id, not linked to the old profile');
  });

  it('are forgotten with the account', async () => {
    const h = withSurveys();
    const m = await h.join(20);
    const { uid } = await openSurveys(h, m.auth);
    await paid(h, uid, 'tx-1', '1.00');
    const exported = (await h.app.inject({ method: 'GET', url: '/v1/me/export', headers: m.auth })).json();
    assert.deepEqual(exported.surveys.ids.map((i: { uid: string }) => i.uid), [uid]);
    assert.deepEqual(exported.surveys.payments.map((p: { mb: number }) => p.mb), [373]);

    const del = await h.app.inject({ method: 'DELETE', url: '/v1/me', headers: m.auth, payload: { confirm: 'DELETE' } });
    assert.equal(del.statusCode, 200, del.body);
    assert.deepEqual(h.surveys.deleted, [uid]);
    const left = (sql: string) => (h.db.prepare(sql).get(m.memberId) as { n: number }).n;
    assert.equal(left('SELECT COUNT(*) AS n FROM survey_ids WHERE member_id = ?'), 0);
    assert.equal(left('SELECT COUNT(*) AS n FROM survey_payments WHERE member_id = ?'), 0);
    // BitLabs may still call: nothing to credit, and no retries asked for.
    assert.deepEqual((await paid(h, uid, 'tx-2', '1.00')).json(), { outcome: 'unknown_user', mb: 0 });
  });

  it('keep payments a year for late take-backs, then remove them', async () => {
    const h = withSurveys();
    const m = await h.join(20);
    const { uid } = await openSurveys(h, m.auth);
    await paid(h, uid, 'tx-1', '1.00');
    h.clock.advance(399 * 24 * HOUR);
    h.privacy.runRetention();
    assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM survey_payments').get()!.n, 1);
    h.clock.advance(2 * 24 * HOUR);
    h.privacy.runRetention();
    assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM survey_payments').get()!.n, 0);
  });
});

describe('money the ad and survey networks owe BOLT', () => {
  const STAFF = { authorization: 'Bearer admin-test-token' };

  it('pauses their ads and surveys at the limit, and brings them back when staff record a payout', async () => {
    // The most BOLT fronts: €3. One AdMob ad counts €2 here (the floor in the tests), one $1 survey €0.80.
    const h = withSurveys({ unpaidNetworkLimitCents: 300 });
    const m = await h.join(20);
    const { uid } = await openSurveys(h, m.auth);
    const ad = await h.app.inject({
      method: 'GET',
      url: `/v1/rewards/admob?${signAdmobQuery({ ad_unit: ADMOB_UNIT, transaction_id: 'ad-1', user_id: await h.adTicket(m.auth) }, h.privateKey)}`,
    });
    assert.equal(ad.statusCode, 200, ad.body);
    await paid(h, uid, 'tx-1', '1.00');
    let now = await me(h, m.auth);
    assert.equal(now.surveys.paused, false);
    assert.ok(now.adRewardMb > 0);

    // €3.60 owed: over the limit. No new surveys or network ads; BOLT's own messages and polls carry on.
    await paid(h, uid, 'tx-2', '1.00');
    now = await me(h, m.auth);
    assert.deepEqual([now.surveys.paused, now.adRewardMb], [true, 0]);
    assert.equal((await h.app.inject({ method: 'POST', url: '/v1/me/surveys', headers: m.auth })).json().error, 'networks_paused');
    assert.equal((await h.app.inject({ method: 'POST', url: '/v1/me/ad-ticket', headers: m.auth })).json().error, 'networks_paused');
    assert.equal((await h.app.inject({ method: 'POST', url: '/v1/me/views', headers: m.auth })).statusCode, 201);
    // A survey already started still pays: BitLabs pays for it.
    assert.equal((await paid(h, uid, 'tx-3', '1.00')).json().outcome, 'credited');

    const owed = (await h.app.inject({ method: 'GET', url: '/admin/api/networks', headers: STAFF })).json();
    assert.deepEqual(
      owed.networks.map((n: { network: string; owedCents: number }) => [n.network, n.owedCents]),
      [['admob', 200], ['bitlabs', 240]],
    );
    assert.deepEqual([owed.owedCents, owed.limitCents, owed.paused], [440, 300, true]);

    // Google pays: €2 in the bank.
    const pay = (body: Record<string, unknown>) => h.app.inject({ method: 'POST', url: '/admin/api/network-payouts', headers: STAFF, payload: body });
    assert.equal((await pay({ network: 'admob', amountCents: 200, receivedOn: '2026-11-11' })).statusCode, 200);
    now = await me(h, m.auth);
    assert.deepEqual([now.surveys.paused, now.adRewardMb > 0], [false, true]);
    const audit = (await h.app.inject({ method: 'GET', url: '/admin/api/audit', headers: STAFF })).json() as { action: string }[];
    assert.ok(audit.some((a) => a.action === 'network.payout_recorded'));

    // More than was counted (BitLabs' dollars were worth more): nothing owed, and no room made for the other network.
    await pay({ network: 'bitlabs', amountCents: 500, receivedOn: '2026-11-11' });
    const after = (await h.app.inject({ method: 'GET', url: '/admin/api/networks', headers: STAFF })).json();
    assert.deepEqual(after.networks.map((n: { owedCents: number }) => n.owedCents), [0, 0]);

    // Mistakes are refused.
    assert.equal((await pay({ network: 'facebook', amountCents: 100, receivedOn: '2026-11-11' })).statusCode, 400);
    assert.equal((await pay({ network: 'admob', amountCents: 0, receivedOn: '2026-11-11' })).statusCode, 400);
    assert.equal((await pay({ network: 'admob', amountCents: 100, receivedOn: '2027-01-01' })).statusCode, 400);
    assert.equal((await h.app.inject({ method: 'GET', url: '/admin/api/networks' })).statusCode, 401);
  });

  it('counts a taken-back survey off what BitLabs owes', async () => {
    const h = withSurveys();
    const m = await h.join(20);
    const { uid } = await openSurveys(h, m.auth);
    await paid(h, uid, 'tx-1', '1.00');
    await paid(h, uid, 'tx-2', '0.50');
    await takenBack(h, uid, 'rtx-1', '-1.00', 'tx-1');
    const owed = (await h.app.inject({ method: 'GET', url: '/admin/api/networks', headers: STAFF })).json();
    assert.equal(owed.networks.find((n: { network: string }) => n.network === 'bitlabs').earnedCents, 40);
  });
});
