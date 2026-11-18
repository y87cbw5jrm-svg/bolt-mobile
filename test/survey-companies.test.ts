import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import { loadConfig } from '../src/config.js';
import { SURVEY_COMPANIES, SURVEY_LEGAL_MIN_AGE, SURVEY_PROVIDERS } from '../src/core/surveys.js';
import {
  ayetCallbackHash,
  inBrainCallbackSig,
  inBrainPanelistSig,
  signPrimeEarnUrl,
  signTapResearchQuery,
  signTheoremReachUrl,
  verifyAyetCallback,
  verifyPrimeEarnUrl,
  verifyTapResearchQuery,
  verifyTheoremReachUrl,
} from '../src/verify/surveys.js';
import { harness, STAFF } from './helpers.js';

const KEYS = {
  bitlabs: { appToken: 'app-token-test', appSecret: 'app-secret-test', s2sToken: 's2s-token-test' },
  tapresearch: { entryUrl: 'https://www.tapresearch.com/supply_api/v4/app_titles/bolt-test/placements/surveys/redirect', apiSecret: 'tap-secret-test' },
  theoremreach: { apiKey: 'tr-key-test', secretKey: 'tr-secret-test' },
  inbrain: { wallUrl: 'https://www.surveyb.in/configuration?params=test', callbackSecret: 'inbrain-callback-test', panelistSecret: 'inbrain-panelist-test' },
  ayet: { adSlotId: '12345', apiKey: 'ayet-api-key-test' },
  primeearn: { appId: 'boltTest1', salt: 'prime-salt-test' },
};
const all = (overrides: Parameters<typeof harness>[0] = {}) => harness({ ...KEYS, ...overrides });
type H = ReturnType<typeof harness>;
type Auth = Record<string, string>;

const me = async (h: H, auth: Auth) => (await h.app.inject({ method: 'GET', url: '/v1/me', headers: auth })).json();
/** Say yes to a company (after reading who it is), then open its surveys. */
const open = async (h: H, auth: Auth, company: string) => {
  await h.app.inject({ method: 'POST', url: `/v1/me/surveys/${company}/opt-in`, headers: auth });
  return h.app.inject({ method: 'POST', url: `/v1/me/surveys/${company}`, headers: auth });
};
async function wall(h: H, auth: Auth, company: string) {
  const res = await open(h, auth, company);
  assert.equal(res.statusCode, 200, res.body);
  return new URL(res.json().url as string);
}
const companies = async (h: H, auth: Auth) => ((await me(h, auth)).surveys?.companies ?? []).map((c: { id: string }) => c.id);

/** TapResearch calling BOLT: a GET whose query string is signed, `sig` last. */
const tap = (h: H, params: Record<string, string>, secret = KEYS.tapresearch.apiSecret) =>
  h.app.inject({ method: 'GET', url: `/v1/rewards/tapresearch?${signTapResearchQuery(new URLSearchParams(params).toString(), secret)}` });
const tapPaid = (h: H, uid: string, cpid: string, revenue: string, more: Record<string, string> = {}) =>
  tap(h, { api_token: 'tap-token', cpid, ip_address: '203.0.113.42', payout_type: '3', revenue, tid: 'tid-1', uid, ...more });

/** TheoremReach calling BOLT: the whole URL is signed, `hash` last. */
function theorem(h: H, params: Record<string, string>, secret = KEYS.theoremreach.secretKey) {
  const signed = signTheoremReachUrl(`${h.config.publicBaseUrl}/v1/rewards/theoremreach?${new URLSearchParams(params)}`, secret);
  return h.app.inject({ method: 'GET', url: signed.slice(h.config.publicBaseUrl.length) });
}

/** inBrain calling BOLT: a JSON POST, signed over the member's id and the reward id. */
const inbrain = (h: H, uid: string, rewardId: string, revenue: number, more: Record<string, unknown> = {}, secret = KEYS.inbrain.callbackSecret) =>
  h.app.inject({
    method: 'POST',
    url: '/v1/rewards/inbrain',
    payload: { Sig: inBrainCallbackSig(uid, rewardId, secret), PanelistId: uid, RewardType: 'survey_completed', RewardId: rewardId, Reward: 100, RevenueAmount: revenue, IsTest: false, ...more },
  });

describe('survey companies: who sees which', () => {
  it('shows each member only the companies whose age rule they meet', async () => {
    const h = all({ minAge: 13 });
    const fifteen = await h.join(15);
    const sixteen = await h.join(16);
    const seventeen = await h.join(17);
    const adult = await h.join(18);

    assert.equal((await me(h, fifteen.auth)).surveys, null, 'under 16: no surveys from anyone');
    assert.deepEqual(await companies(h, sixteen.auth), ['bitlabs', 'tapresearch', 'ayet']);
    assert.deepEqual(await companies(h, seventeen.auth), ['bitlabs', 'tapresearch', 'ayet'], 'TheoremReach, inBrain and Prime Surveys: adults only');
    assert.deepEqual(await companies(h, adult.auth), ['bitlabs', 'tapresearch', 'theoremreach', 'inbrain', 'ayet', 'primeearn']);
    assert.deepEqual((await me(h, adult.auth)).surveys.companies[3], { id: 'inbrain', name: 'inBrain', optedIn: false, seat: 'United States' });

    // The server enforces it, not only the app.
    for (const company of SURVEY_PROVIDERS) assert.equal((await open(h, fifteen.auth, company)).statusCode, 403, company);
    const refused = await open(h, seventeen.auth, 'inbrain');
    assert.deepEqual([refused.statusCode, refused.json().error], [403, 'surveys_unavailable']);
    assert.match(refused.json().message, /inBrain surveys are for members aged 18 and over/);
    assert.equal((await open(h, seventeen.auth, 'theoremreach')).statusCode, 403);
    assert.equal((await open(h, adult.auth, 'cint')).statusCode, 404);
  });

  it('shows only the companies BOLT has keys for', async () => {
    const h = harness({ tapresearch: KEYS.tapresearch });
    const m = await h.join(30);
    assert.deepEqual(await companies(h, m.auth), ['tapresearch']);
    assert.equal((await open(h, m.auth, 'bitlabs')).statusCode, 403);
    assert.equal((await harness().app.inject({ method: 'POST', url: '/v1/rewards/inbrain', payload: {} })).statusCode, 404);
  });

  it('never lets a setting put a company below 16, or below its own minimum by accident', () => {
    assert.equal(SURVEY_LEGAL_MIN_AGE, 16);
    for (const company of SURVEY_PROVIDERS) assert.ok(SURVEY_COMPANIES[company].minAge >= SURVEY_LEGAL_MIN_AGE, company);
    assert.deepEqual(loadConfig({}).surveyCompanyMinAge, { bitlabs: 16, tapresearch: 16, theoremreach: 18, inbrain: 18, ayet: 16, primeearn: 18 });
    assert.throws(() => loadConfig({ TAPRESEARCH_MIN_AGE: '15' }), /16/);
    // Once a company has confirmed a lower age in writing, the operator can set it; and anyone can be stricter.
    assert.equal(loadConfig({ INBRAIN_MIN_AGE: '16' }).surveyCompanyMinAge.inbrain, 16);
    assert.equal(loadConfig({ TAPRESEARCH_MIN_AGE: '18' }).surveyCompanyMinAge.tapresearch, 18);
    assert.equal(loadConfig({ SURVEY_MIN_AGE: '18' }).surveyCompanyMinAge.bitlabs, 18, 'a higher age for all surveys applies to every company');
    assert.throws(() => loadConfig({ TAPRESEARCH_ENTRY_URL: 'https://www.tapresearch.com/x' }), /together/);
    assert.throws(() => loadConfig({ TAPRESEARCH_ENTRY_URL: 'https://evil.example/redirect', TAPRESEARCH_API_SECRET: 's' }), /Hosted Link/);
    assert.throws(() => loadConfig({ AYET_ADSLOT_ID: 'https://surveys.ayet.io/x', AYET_API_KEY: 'k' }), /AdSlot/);
    assert.throws(() => loadConfig({ PRIMEEARN_APP_ID: 'a&b', PRIMEEARN_SALT: 's' }), /App ID/);
    assert.throws(() => loadConfig({ PRIMEEARN_APP_ID: 'abc' }), /together/);
  });

  it('gives each company a different random id and nothing else', async () => {
    const h = all();
    const m = await h.join(30);
    const tapUrl = await wall(h, m.auth, 'tapresearch');
    const trUrl = await wall(h, m.auth, 'theoremreach');
    const ibUrl = await wall(h, m.auth, 'inbrain');
    const blUrl = await wall(h, m.auth, 'bitlabs');
    const ayUrl = await wall(h, m.auth, 'ayet');
    const peUrl = await wall(h, m.auth, 'primeearn');

    assert.equal(`${tapUrl.origin}${tapUrl.pathname}`, KEYS.tapresearch.entryUrl);
    assert.deepEqual([...tapUrl.searchParams.keys()], ['uid']);
    assert.equal(`${trUrl.origin}${trUrl.pathname}`, 'https://theoremreach.com/respondent_entry/direct');
    assert.deepEqual([...trUrl.searchParams.keys()], ['api_key', 'user_id', 'transaction_id']);
    assert.equal(trUrl.searchParams.get('api_key'), KEYS.theoremreach.apiKey);
    assert.equal(ibUrl.origin, 'https://www.surveyb.in');
    assert.deepEqual([...ibUrl.searchParams.keys()], ['params', 'app_uid', 'sig']);

    assert.equal(`${ayUrl.origin}${ayUrl.pathname}`, 'https://surveys.ayet.io/surveys');
    assert.deepEqual([...ayUrl.searchParams.keys()], ['adSlot', 'external_identifier']);
    assert.equal(ayUrl.searchParams.get('adSlot'), KEYS.ayet.adSlotId);
    assert.equal(`${peUrl.origin}${peUrl.pathname}`, 'https://monetize.primeearn.com/');
    assert.deepEqual([...peUrl.searchParams.keys()], ['app', 'uuid'], 'no advertising id, age, gender or postcode');

    const ids = [
      tapUrl.searchParams.get('uid')!,
      trUrl.searchParams.get('user_id')!,
      ibUrl.searchParams.get('app_uid')!,
      blUrl.searchParams.get('uid')!,
      ayUrl.searchParams.get('external_identifier')!,
      peUrl.searchParams.get('uuid')!,
    ];
    assert.equal(new Set(ids).size, 6, 'the companies cannot link the member between them');
    for (const id of ids) {
      assert.match(id, /^[0-9a-f-]{36}$/);
      assert.ok(!id.includes(m.memberId));
    }
    assert.equal(ibUrl.searchParams.get('sig'), inBrainPanelistSig(ids[2]!, KEYS.inbrain.panelistSecret));
    assert.equal((await wall(h, m.auth, 'tapresearch')).searchParams.get('uid'), ids[0], 'the same id every time');
    // An id only works at the company it was given to.
    assert.deepEqual((await tapPaid(h, ids[1]!, 'tap_x', '1.00')).json(), { outcome: 'unknown_user', mb: 0 });
  });
});

describe('TapResearch', () => {
  it("checks signatures the way TapResearch's own example does", () => {
    // The worked example in TapResearch's documentation.
    const query =
      'api_token=your-api-token&cpid=tap_37939e4ede350f3a8d5149d2fcaa025e&ip_address=203.0.113.42&offer_identifier=8f14e45fceea167a5a36dedd4bea2543&payout_amount=191&payout_currency=gold&payout_type=3&revenue=0.5&tid=777ca23551a4a9173920c22e1ed7f4f3&uid=developers%40tapresearch.com';
    const secret = '26dcc0fc7b6208fdfeffaf19f627cb4a';
    const verified = verifyTapResearchQuery(`${query}&sig=435ad87fb971836540ebc3a320efe9f1`, secret);
    assert.equal(verified?.get('uid'), 'developers@tapresearch.com');
    assert.equal(verifyTapResearchQuery(`${query}&sig=435ad87fb971836540ebc3a320efe9f2`, secret), null);
    assert.equal(verifyTapResearchQuery(`${query.replace('revenue=0.5', 'revenue=5')}&sig=435ad87fb971836540ebc3a320efe9f1`, secret), null);
    assert.equal(verifyTapResearchQuery(query, secret), null, 'unsigned');
  });

  it('pays data for what TapResearch pays, once, and refuses unsigned or oversized postbacks', async () => {
    const h = all();
    const m = await h.join(16);
    const uid = (await wall(h, m.auth, 'tapresearch')).searchParams.get('uid')!;
    const before = (await me(h, m.auth)).bucketMb;

    const res = await tapPaid(h, uid, 'tap_1', '1.00', { status: 'Pending' });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json(), { outcome: 'credited', mb: 373 });
    assert.equal((await tapPaid(h, uid, 'tap_1', '1.00')).json().outcome, 'duplicate');
    assert.equal((await me(h, m.auth)).bucketMb, before + 373);
    // A profile question TapResearch pays BOLT nothing for.
    assert.deepEqual((await tapPaid(h, uid, 'tap_2', '0', { payout_type: '0' })).json(), { outcome: 'nothing_paid', mb: 0 });

    assert.equal((await tap(h, { cpid: 'tap_3', revenue: '1', uid }, 'not-the-secret')).statusCode, 403);
    assert.equal((await h.app.inject({ method: 'GET', url: `/v1/rewards/tapresearch?cpid=tap_4&revenue=1&uid=${uid}` })).statusCode, 403);
    assert.equal((await tapPaid(h, uid, 'tap_5', '500')).statusCode, 422, 'app currency sent instead of dollars');
    // TapResearch's dashboard test uses an id BOLT doesn't know: answered with 200, nothing credited.
    assert.deepEqual((await tapPaid(h, 'dashboard-test', 'tap_6', '1.00')).json(), { outcome: 'unknown_user', mb: 0 });
    assert.equal((await me(h, m.auth)).bucketMb, before + 373);
  });

  it('takes a rejected reward back, and never credits one whose rejection arrived first', async () => {
    const h = all();
    const m = await h.join(20);
    const uid = (await wall(h, m.auth, 'tapresearch')).searchParams.get('uid')!;
    await tapPaid(h, uid, 'tap_1', '1.00', { status: 'Pending' });
    const bucket = (await me(h, m.auth)).bucketMb;

    const rejected = await tapPaid(h, uid, 'tap_1', '1.00', { status: 'Rejected', rejection_reason: 'quality' });
    assert.deepEqual(rejected.json(), { outcome: 'taken_back', mb: 373 });
    assert.equal((await tapPaid(h, uid, 'tap_1', '1.00', { status: 'Rejected' })).json().outcome, 'duplicate');
    const owing = await me(h, m.auth);
    assert.deepEqual([owing.surveys.owedMb, owing.bucketMb], [373, bucket]);

    // The rejection of a reward BOLT never got: nothing was given, so nothing is owed; and it's never credited after.
    assert.deepEqual((await tapPaid(h, uid, 'tap_2', '1.00', { status: 'Rejected' })).json(), { outcome: 'nothing_to_take_back', mb: 0 });
    assert.equal((await me(h, m.auth)).surveys.owedMb, 373);
    assert.deepEqual((await tapPaid(h, uid, 'tap_2', '1.00', { status: 'Pending' })).json(), { outcome: 'already_reversed', mb: 0 });
    assert.equal((await me(h, m.auth)).bucketMb, bucket);

    // Rejections count at every company together: after the third, surveys are off everywhere.
    assert.equal((await me(h, m.auth)).surveys.off, null);
    await tapPaid(h, uid, 'tap_3', '0.50', { status: 'Rejected' });
    assert.equal((await me(h, m.auth)).surveys.off, 'reversals');
    assert.equal((await open(h, m.auth, 'theoremreach')).json().error, 'surveys_off');
  });
});

describe('TheoremReach', () => {
  const paid = (h: H, uid: string, tx: string, usd: string, more: Record<string, string> = {}) => theorem(h, { uid, tx, usd, ...more });

  it('signs the whole URL: URL-safe Base64 of an HMAC-SHA1, without padding', () => {
    const signed = signTheoremReachUrl('https://api.bolt.example/v1/rewards/theoremreach?uid=a&tx=b&usd=1.25', 'secret');
    assert.match(signed, /&hash=[A-Za-z0-9_-]{27}$/);
    assert.equal(verifyTheoremReachUrl(signed, 'secret')?.get('usd'), '1.25');
    assert.equal(verifyTheoremReachUrl(signed.replace('usd=1.25', 'usd=9.25'), 'secret'), null);
    assert.equal(verifyTheoremReachUrl(signed.replace('api.bolt.example', 'elsewhere.example'), 'secret'), null, 'signed for another server');
    assert.equal(verifyTheoremReachUrl(signed, 'other'), null);
  });

  it('pays data for what TheoremReach pays, once; never for a test', async () => {
    const h = all();
    const m = await h.join(18);
    const uid = (await wall(h, m.auth, 'theoremreach')).searchParams.get('user_id')!;
    const before = (await me(h, m.auth)).bucketMb;

    assert.deepEqual((await paid(h, uid, 'tr-1', '1.00')).json(), { outcome: 'credited', mb: 373 });
    assert.equal((await paid(h, uid, 'tr-1', '1.00')).json().outcome, 'duplicate');
    assert.deepEqual((await paid(h, uid, 'tr-2', '1.00', { debug: 'true' })).json(), { outcome: 'test', mb: 0 });
    assert.deepEqual((await paid(h, uid, 'tr-2b', '-1.00')).json(), { outcome: 'nothing_paid', mb: 0 }, 'negative without the reversal flag: not a payment');
    assert.equal((await me(h, m.auth)).bucketMb, before + 373);

    assert.equal((await theorem(h, { uid, tx: 'tr-3', usd: '1.00' }, 'not-the-secret')).statusCode, 403);
    assert.equal((await h.app.inject({ method: 'GET', url: `/v1/rewards/theoremreach?uid=${uid}&tx=tr-4&usd=1` })).statusCode, 403);
    assert.equal((await paid(h, uid, 'tr-5', '50')).statusCode, 422);
  });

  it('takes a reversed survey back', async () => {
    const h = all();
    const m = await h.join(20);
    const uid = (await wall(h, m.auth, 'theoremreach')).searchParams.get('user_id')!;
    await paid(h, uid, 'tr-1', '1.00');
    assert.deepEqual((await paid(h, uid, 'tr-1', '-1.00', { reversal: 'true' })).json(), { outcome: 'taken_back', mb: 373 });
    assert.equal((await paid(h, uid, 'tr-1', '-1.00', { reversal: 'true' })).json().outcome, 'duplicate');
    assert.equal((await me(h, m.auth)).surveys.owedMb, 373);
    const plan = (await h.app.inject({ method: 'GET', url: '/admin/api/free-plan', headers: STAFF })).json();
    assert.equal(plan.revenueCents.surveys, 0, 'the money is gone');
  });
});

describe('inBrain', () => {
  it("signs the survey wall link the way inBrain's own example does", () => {
    // The worked example in inBrain's documentation.
    assert.equal(inBrainPanelistSig('user-12345', 'A1B2C3D4-E5F6-7890-ABCD-EF1234567890'), '38Xrobn_P-YMNg4ukyqLutju6vzF5to-6C4lo76C9Fo');
  });

  it('pays data for a finished survey, once; nothing for a disqualification or a test', async () => {
    const h = all();
    const m = await h.join(18);
    const uid = (await wall(h, m.auth, 'inbrain')).searchParams.get('app_uid')!;
    const before = (await me(h, m.auth)).bucketMb;

    const res = await inbrain(h, uid, 'reward-1', 1);
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json(), { outcome: 'credited', mb: 373 });
    assert.equal((await inbrain(h, uid, 'reward-1', 1)).json().outcome, 'duplicate');
    assert.deepEqual((await inbrain(h, uid, 'reward-2', 0, { RewardType: 'survey_disqualified', Reward: 0 })).json(), { outcome: 'nothing_paid', mb: 0 });
    assert.deepEqual((await inbrain(h, uid, 'reward-3', 1, { IsTest: true })).json(), { outcome: 'test', mb: 0 });
    assert.deepEqual((await inbrain(h, uid, 'reward-4', -1)).json(), { outcome: 'nothing_paid', mb: 0 }, 'a negative amount is never a payment');
    assert.equal((await me(h, m.auth)).bucketMb, before + 373);
  });

  it('refuses callbacks inBrain did not sign, and amounts no survey pays', async () => {
    const h = all();
    const m = await h.join(18);
    const uid = (await wall(h, m.auth, 'inbrain')).searchParams.get('app_uid')!;
    assert.equal((await inbrain(h, uid, 'reward-1', 1, {}, 'not-the-secret')).statusCode, 403);
    assert.equal((await inbrain(h, uid, 'reward-2', 1, { Sig: undefined })).statusCode, 403);
    // The signature is for one reward id: it can't be reused for another.
    assert.equal((await inbrain(h, uid, 'reward-3', 1, { Sig: inBrainCallbackSig(uid, 'reward-1', KEYS.inbrain.callbackSecret) })).statusCode, 403);
    // inBrain's signature doesn't cover the amount, so the cap on one survey is what limits a changed amount.
    assert.equal((await inbrain(h, uid, 'reward-4', 500)).statusCode, 422);
    assert.equal((await h.app.inject({ method: 'POST', url: '/v1/rewards/inbrain', payload: [] })).statusCode, 400);
    assert.equal((await me(h, m.auth)).surveys.owedMb, 0);
  });
});

describe('ayeT-Studios', () => {
  /** ayeT calling BOLT: a GET whose parameters are signed in a header. */
  const ayet = (h: H, params: Record<string, string>, key = KEYS.ayet.apiKey) => {
    const query = new URLSearchParams(params).toString();
    return h.app.inject({ method: 'GET', url: `/v1/rewards/ayet?${query}`, headers: { 'x-ayetstudios-security-hash': ayetCallbackHash(query, key) } });
  };
  const paid = (h: H, uid: string, tx: string, usd: string, more: Record<string, string> = {}) =>
    ayet(h, { uid, tx, usd, chargeback: '0', survey: '1', ...more });

  it("checks signatures the way ayeT's own example does", () => {
    // The worked example in ayeT-Studios' documentation: parameters in any order, sorted before hashing.
    const query = 'transaction_id=8ee08f32ae611231b0a49d1bd66e9bf193132561&amount=0.10&payout=1.50&user_id=testuser123456&click_id=1234abcd5678021&offer_name=TEST+OFFER';
    const key = '9f2228fea0d8e7ce10b2ac36053db14c';
    assert.equal(ayetCallbackHash(query, key), '62a32725866780ada1dec3d62232645f2801e05a91df7b0202e9b780f804f04b');
    assert.equal(verifyAyetCallback(query, '62A32725866780ADA1DEC3D62232645F2801E05A91DF7B0202E9B780F804F04B', key)?.get('user_id'), 'testuser123456');
    assert.equal(verifyAyetCallback(query.replace('payout=1.50', 'payout=9.50'), '62a32725866780ada1dec3d62232645f2801e05a91df7b0202e9b780f804f04b', key), null);
    assert.equal(verifyAyetCallback(query, undefined, key), null, 'unsigned');
  });

  it('pays data for what ayeT pays for a survey, once; never for an offer', async () => {
    const h = all();
    const m = await h.join(16);
    const uid = (await wall(h, m.auth, 'ayet')).searchParams.get('external_identifier')!;
    const before = (await me(h, m.auth)).bucketMb;

    const res = await paid(h, uid, 'a1b2', '1.00');
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json(), { outcome: 'credited', mb: 373 });
    assert.equal((await paid(h, uid, 'a1b2', '1.00')).json().outcome, 'duplicate');
    assert.deepEqual((await paid(h, uid, 'a1b3', '1.00', { survey: '0' })).json(), { outcome: 'ignored', mb: 0 }, 'BOLT shows surveys only');
    assert.equal((await me(h, m.auth)).bucketMb, before + 373);

    assert.equal((await ayet(h, { uid, tx: 'a1b4', usd: '1.00', survey: '1' }, 'not-the-key')).statusCode, 403);
    assert.equal((await h.app.inject({ method: 'GET', url: `/v1/rewards/ayet?uid=${uid}&tx=a1b5&usd=1&survey=1` })).statusCode, 403);
    assert.equal((await paid(h, uid, 'a1b6', '50')).statusCode, 422);
    assert.equal((await harness().app.inject({ method: 'GET', url: '/v1/rewards/ayet?uid=x' })).statusCode, 404);
  });

  it('takes a charged-back survey back; a chargeback for something never paid costs nothing', async () => {
    const h = all();
    const m = await h.join(20);
    const uid = (await wall(h, m.auth, 'ayet')).searchParams.get('external_identifier')!;
    await paid(h, uid, 'c0ffee', '1.00');
    assert.deepEqual((await paid(h, uid, 'r-c0ffee', '-1.00', { chargeback: '1' })).json(), { outcome: 'taken_back', mb: 373 });
    assert.equal((await paid(h, uid, 'r-c0ffee', '-1.00', { chargeback: '1' })).json().outcome, 'duplicate');
    assert.equal((await me(h, m.auth)).surveys.owedMb, 373);
    assert.deepEqual((await paid(h, uid, 'r-beef', '-1.00', { chargeback: '1' })).json(), { outcome: 'nothing_to_take_back', mb: 0 });
    assert.deepEqual((await paid(h, uid, 'beef', '1.00')).json(), { outcome: 'already_reversed', mb: 0 });
    assert.equal((await me(h, m.auth)).surveys.owedMb, 373);
  });
});

describe('Prime Surveys (Prime Earn)', () => {
  /** Prime Earn calling BOLT: the whole URL is hashed with the salt, `hash` last. */
  function prime(h: H, params: Record<string, string>, salt = KEYS.primeearn.salt) {
    const signed = signPrimeEarnUrl(`${h.config.publicBaseUrl}/v1/rewards/primeearn?${new URLSearchParams(params)}`, salt);
    return h.app.inject({ method: 'GET', url: signed.slice(h.config.publicBaseUrl.length) });
  }
  const postback = (h: H, user: string, tx: string, usd: string, type: string, more: Record<string, string> = {}) => prime(h, { user, tx, usd, type, ...more });

  it('checks the hash Prime Earn appends: SHA-1 of the URL with the salt after it', () => {
    // Prime Earn's own example, in its documentation.
    const url = 'https://your-server.com/reward?user=abc&reward=100&tx_id=xyz';
    const hash = createHash('sha1').update(url + 'your_salt_value').digest('hex');
    assert.equal(verifyPrimeEarnUrl(`${url}&hash=${hash}`, 'your_salt_value')?.get('tx_id'), 'xyz');
    assert.equal(verifyPrimeEarnUrl(`${url.replace('reward=100', 'reward=900')}&hash=${hash}`, 'your_salt_value'), null);
    assert.equal(verifyPrimeEarnUrl(`${url}&hash=${hash}`, 'other'), null);
    assert.equal(verifyPrimeEarnUrl(url, 'your_salt_value'), null, 'unsigned');
  });

  it('is for adults only until Prime confirms an age for the Netherlands', async () => {
    const h = all();
    const teen = await h.join(17);
    assert.equal((await open(h, teen.auth, 'primeearn')).statusCode, 403);
  });

  it('pays data for finished surveys, screen-outs and bonuses Prime pays for, once', async () => {
    const h = all();
    const m = await h.join(30);
    const uid = (await wall(h, m.auth, 'primeearn')).searchParams.get('uuid')!;
    const before = (await me(h, m.auth)).bucketMb;

    const done = await postback(h, uid, 'pe-1', '1.00', '1');
    assert.equal(done.statusCode, 200, done.body);
    assert.deepEqual(done.json(), { outcome: 'credited', mb: 373 });
    assert.equal((await postback(h, uid, 'pe-1', '1.00', '1')).json().outcome, 'duplicate');
    assert.equal((await postback(h, uid, 'pe-2', '0.05', '2')).json().outcome, 'credited', 'a screen-out Prime pays for');
    assert.deepEqual((await postback(h, uid, 'pe-3', '0', '2')).json(), { outcome: 'nothing_paid', mb: 0 });
    assert.deepEqual((await postback(h, uid, 'pe-4', '1.00', '9')).json(), { outcome: 'ignored', mb: 0 }, 'an unknown type');
    assert.ok((await me(h, m.auth)).bucketMb > before + 373);

    assert.equal((await prime(h, { user: uid, tx: 'pe-5', usd: '1', type: '1' }, 'not-the-salt')).statusCode, 403);
    assert.equal((await h.app.inject({ method: 'GET', url: `/v1/rewards/primeearn?user=${uid}&tx=pe-6&usd=1&type=1` })).statusCode, 403);
    assert.equal((await postback(h, uid, 'pe-7', '25', '1')).statusCode, 422);
  });

  it('takes a reconciled survey back', async () => {
    const h = all();
    const m = await h.join(30);
    const uid = (await wall(h, m.auth, 'primeearn')).searchParams.get('uuid')!;
    await postback(h, uid, '0b5e-1', '1.00', '1');
    const back = await postback(h, uid, '0b5e-2', '-1.00', '4', { reconciled_tx_id: '0b5e-1' });
    assert.deepEqual(back.json(), { outcome: 'taken_back', mb: 373 });
    assert.equal((await postback(h, uid, '0b5e-3', '-1.00', '4', { reconciled_tx_id: '0b5e-1' })).json().outcome, 'already_reversed');
    assert.equal((await me(h, m.auth)).surveys.owedMb, 373);
  });
});

describe('leaving surveys with several companies', () => {
  const deletions = async (h: H) => (await h.app.inject({ method: 'GET', url: '/admin/api/survey-deletions', headers: STAFF })).json();

  it('asks BitLabs itself and lists the other companies for staff to ask', async () => {
    const h = all();
    const m = await h.join(30);
    const bitlabsUid = (await wall(h, m.auth, 'bitlabs')).searchParams.get('uid')!;
    const tapUid = (await wall(h, m.auth, 'tapresearch')).searchParams.get('uid')!;
    const inbrainUid = (await wall(h, m.auth, 'inbrain')).searchParams.get('app_uid')!;
    const ayetUid = (await wall(h, m.auth, 'ayet')).searchParams.get('external_identifier')!;
    assert.deepEqual(await deletions(h), []);

    const off = await h.app.inject({ method: 'DELETE', url: '/v1/me/surveys', headers: m.auth });
    assert.equal(off.json().surveys.on, false);
    assert.deepEqual(h.surveys.deleted, [bitlabsUid], 'BitLabs deletes through its API');
    const due = await deletions(h);
    assert.deepEqual(
      due.map((d: { company: string; uid: string; contact: string }) => [d.company, d.uid, d.contact]).sort(),
      [['TapResearch', tapUid, 'developers@tapresearch.com'], ['inBrain', inbrainUid, 'your inBrain account manager'], ['ayeT-Studios', ayetUid, 'privacy@ayetstudios.com']].sort(),
    );
    assert.ok(!JSON.stringify(due).includes(m.memberId), 'staff see the random id, not who the member is');

    assert.equal((await h.app.inject({ method: 'GET', url: '/admin/api/survey-deletions' })).statusCode, 401);
    const sent = await h.app.inject({ method: 'POST', url: `/admin/api/survey-deletions/${tapUid}/sent`, headers: STAFF });
    assert.deepEqual(sent.json().map((d: { uid: string }) => d.uid).sort(), [inbrainUid, ayetUid].sort());
    assert.equal((await h.app.inject({ method: 'POST', url: `/admin/api/survey-deletions/${tapUid}/sent`, headers: STAFF })).statusCode, 404, 'once');
    assert.equal((await h.app.inject({ method: 'POST', url: `/admin/api/survey-deletions/${bitlabsUid}/sent`, headers: STAFF })).statusCode, 404);

    // A survey finished before leaving still pays, and coming back means new ids everywhere.
    assert.equal((await tapPaid(h, tapUid, 'tap_late', '1.00')).json().outcome, 'credited');
    assert.notEqual((await wall(h, m.auth, 'tapresearch')).searchParams.get('uid'), tapUid);
  });

  it('keeps a deleted account on the list until every company has been asked, then forgets the id', async () => {
    const h = all();
    const m = await h.join(30);
    const trUid = (await wall(h, m.auth, 'theoremreach')).searchParams.get('user_id')!;
    const exported = (await h.app.inject({ method: 'GET', url: '/v1/me/export', headers: m.auth })).json();
    assert.deepEqual(exported.surveys.ids.map((i: { company: string; uid: string }) => [i.company, i.uid]), [['theoremreach', trUid]]);

    const del = await h.app.inject({ method: 'DELETE', url: '/v1/me', headers: m.auth, payload: { confirm: 'DELETE' } });
    assert.equal(del.statusCode, 200, del.body);
    assert.deepEqual((await deletions(h)).map((d: { uid: string }) => d.uid), [trUid]);
    await h.app.inject({ method: 'POST', url: `/admin/api/survey-deletions/${trUid}/sent`, headers: STAFF });
    assert.deepEqual(await deletions(h), []);
    assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM survey_ids').get()!.n, 0);
  });
});
