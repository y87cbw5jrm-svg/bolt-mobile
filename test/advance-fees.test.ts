import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadConfig } from '../src/config.js';
import { fundingProblems } from '../src/free-plan.js';
import { signBitlabsUrl } from '../src/verify/bitlabs.js';
import { harness, STAFF } from './helpers.js';

const BITLABS = { appToken: 'app-token-test', appSecret: 'app-secret-test', s2sToken: 's2s-token-test' };
const fees = (f: Partial<{ sponsors: number; admob: number; surveys: number }>) => ({ sponsors: 0, admob: 0, surveys: 0, ...f });

describe('the fee for getting money early is a cost, not BOLT', () => {
  it('sizes survey data from what BOLT receives after the fee, and keeps its margin whole', async () => {
    // A 5% fee to get BitLabs' money early: $1.00 counts as €0.80, of which BOLT receives €0.76.
    const h = harness({ bitlabs: BITLABS, advanceFeePercent: fees({ surveys: 5 }) });
    const m = await h.join(20);
    const uid = new URL((await h.app.inject({ method: 'POST', url: '/v1/me/surveys', headers: m.auth })).json().url).searchParams.get('uid')!;
    const signed = signBitlabsUrl(`${h.config.publicBaseUrl}/v1/rewards/bitlabs?${new URLSearchParams({ uid, tx: 'tx-1', usd: '1.00' })}`, BITLABS.appSecret);
    const res = await h.app.inject({ method: 'GET', url: signed.slice(h.config.publicBaseUrl.length) });
    // €0.76 less the 30% margin is €0.532 of data at €1.50 per GB: 354 MB (373 without the fee).
    assert.deepEqual(res.json(), { outcome: 'credited', mb: 354 });

    const plan = (await h.app.inject({ method: 'GET', url: '/admin/api/free-plan', headers: STAFF })).json();
    assert.equal(plan.revenueCents.surveys, 76, 'what BOLT actually receives');
    assert.equal(plan.marginPercent, 30, 'the margin is untouched');
    // BitLabs still owes the full amount (to BOLT, or to whoever paid BOLT early).
    const owed = (await h.app.inject({ method: 'GET', url: '/admin/api/networks', headers: STAFF })).json();
    assert.equal(owed.networks.find((n: { network: string }) => n.network === 'bitlabs').earnedCents, 80);
  });

  it('takes a factoring fee on sponsor invoices off their data, and raises the lowest prices to match', () => {
    const plain = harness();
    const factored = harness({ advanceFeePercent: fees({ sponsors: 2 }) });
    // A €0.50 poll answer: €0.49 after a 2% fee. 228 MB instead of 233.
    assert.equal(plain.bolt.freePlan.rewardForPoll(50, 30), 233);
    assert.equal(factored.bolt.freePlan.rewardForPoll(50, 30), 228);
    const [before, after] = [plain.bolt.freePlan.minimumPrices(), factored.bolt.freePlan.minimumPrices()];
    assert.ok(after.cpmCents > before.cpmCents && after.pollCents > before.pollCents && after.weekCentsPerGb > before.weekCentsPerGb);
    assert.equal(factored.bolt.freePlan.checkWeek(1000, before.weekCentsPerGb), after.weekCentsPerGb, 'last price is no longer enough');
  });

  it('gives a smaller AdMob reward, and refuses to start if the floor no longer pays for the minimum', () => {
    // A €20 floor: 9 MB per ad, 8 MB after a 10% fee.
    assert.equal(harness({ admobFloorEcpmCents: 2000 }).bolt.freePlan.admobReward(), 9);
    assert.equal(harness({ admobFloorEcpmCents: 2000, advanceFeePercent: fees({ admob: 10 }) }).bolt.freePlan.admobReward(), 8);
    // €5 per 1,000 less 20% is €4: below the €4.29 that 2 MB needs. With the fee it has to be €5.37.
    assert.deepEqual(fundingProblems(loadConfig({ ADMOB_AD_UNITS: 'unit', ADMOB_ADVANCE_FEE_PERCENT: '10' })), []);
    assert.match(fundingProblems(loadConfig({ ADMOB_AD_UNITS: 'unit', ADMOB_ADVANCE_FEE_PERCENT: '20' })).join(), /at least 537 is needed/);
  });

  it('accepts fees like 1.55% and refuses impossible ones', () => {
    assert.equal(loadConfig({ SPONSOR_ADVANCE_FEE_PERCENT: '1.55' }).advanceFeePercent.sponsors, 1.55);
    assert.deepEqual(loadConfig({}).advanceFeePercent, { sponsors: 0, admob: 0, surveys: 0 });
    assert.throws(() => loadConfig({ SURVEY_ADVANCE_FEE_PERCENT: '25' }), /0 to 20/);
    assert.throws(() => loadConfig({ ADMOB_ADVANCE_FEE_PERCENT: 'five' }), /0 to 20/);
  });
});
