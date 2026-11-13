import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadConfig } from '../src/config.js';
import {
  coveringMargin,
  dataCostMc,
  EMPTY_LEDGER,
  MAX_MARGIN_PERCENT,
  messageRewardMb,
  minCpmCents,
  minMonthPriceCents,
  netOfVatCents,
  type CostModel,
} from '../src/core/economics.js';
import { fundingProblems } from '../src/free-plan.js';
import { harness, HOUR, INTERNAL, STAFF } from './helpers.js';

type H = ReturnType<typeof harness>;
const COSTS: CostModel = { dataCentsPerGb: 150, esimCents: 100, lineCentsPerMonth: 0, vatPercent: 21, marginPercent: 30, fallbackPercent: 0 };

describe('free plan rules', () => {
  it('never lets a message give more data than its price pays for, after the margin', () => {
    for (const dataCentsPerGb of [50, 100, 150, 200, 375]) {
      for (const marginPercent of [0, 10, 30, 55, MAX_MARGIN_PERCENT]) {
        const costs = { ...COSTS, dataCentsPerGb, marginPercent };
        for (let cpmCents = 0; cpmCents <= 50_000; cpmCents += 137) {
          const mb = messageRewardMb(cpmCents, marginPercent, 10_000, costs);
          // One view earns cpmCents millicents; the data may cost at most (100 - margin)% of it.
          assert.ok(dataCostMc(mb, costs) * 100 <= cpmCents * (100 - marginPercent), `${cpmCents} at ${dataCentsPerGb}/GB, ${marginPercent}%`);
        }
      }
    }
  });

  it('gives €15 per 1,000 views 7 MB per message at €1.50 per GB, and knows the lowest prices', () => {
    assert.equal(messageRewardMb(1500, 30, 50, COSTS), 7);
    assert.equal(messageRewardMb(1_000_000, 30, 50, COSTS), 50, 'never more than the cap');
    assert.equal(minCpmCents(5, 30, COSTS), 1072);
    assert.equal(messageRewardMb(1072, 30, 50, COSTS), 5);
    assert.equal(messageRewardMb(1071, 30, 50, COSTS), 4);
    // A sponsored month of 2 GB: €3 of data, so at least €4.29 per member.
    assert.equal(minMonthPriceCents(2000, 30, COSTS), 429);
    assert.equal(netOfVatCents(500, 21), 413);
  });

  it('raises the margin when floor data and line fees need more, up to a maximum', () => {
    const revMessages = 1_000_000; // €10 from messages
    assert.deepEqual(coveringMargin({ ...EMPTY_LEDGER, revMessages }, COSTS), { marginPercent: 30, covered: true });
    assert.deepEqual(coveringMargin({ ...EMPTY_LEDGER, revMessages, costFloor: 300_000 }, COSTS), { marginPercent: 30, covered: true });
    assert.deepEqual(coveringMargin({ ...EMPTY_LEDGER, revMessages, costFloor: 450_000 }, COSTS), { marginPercent: 45, covered: true });
    assert.deepEqual(coveringMargin({ ...EMPTY_LEDGER, revMessages, costFloor: 950_000 }, COSTS), { marginPercent: 90, covered: false });
    // What eSIM fees bring in beyond the eSIM and its welcome data helps pay the shared costs.
    assert.deepEqual(coveringMargin({ ...EMPTY_LEDGER, revMessages, costFloor: 450_000, revEsim: 413_000, costEsim: 100_000, costWelcome: 7_500 }, COSTS), {
      marginPercent: 30,
      covered: true,
    });
    // Sponsored months keep their margin for the shared costs too.
    assert.deepEqual(coveringMargin({ ...EMPTY_LEDGER, revMessages, revMonths: 1_000_000, costFloor: 600_000 }, COSTS), { marginPercent: 30, covered: true });
    // Costs and no message income yet: the most careful margin.
    assert.deepEqual(coveringMargin({ ...EMPTY_LEDGER, costFloor: 8_000 }, COSTS), { marginPercent: 90, covered: false });
  });

  it('refuses to start in production with prices that cannot pay for themselves', () => {
    assert.deepEqual(fundingProblems(loadConfig({})), []);
    assert.match(fundingProblems(loadConfig({ ESIM_PRICE_CENTS: '0' })).join(), /ESIM_PRICE_CENTS/);
    assert.match(fundingProblems(loadConfig({ ESIM_REPLACEMENT_PRICE_CENTS: '0' })).join(), /ESIM_REPLACEMENT_PRICE_CENTS/);
    assert.match(fundingProblems(loadConfig({ ADMOB_AD_UNITS: 'x', ADMOB_FLOOR_ECPM_CENTS: '200' })).join(), /ADMOB_FLOOR_ECPM_CENTS/);
    assert.deepEqual(fundingProblems(loadConfig({ ADMOB_AD_UNITS: 'x' })), []);
    assert.throws(() => loadConfig({ FREE_MARGIN_PERCENT: '95' }), /at most 90/);
    assert.throws(() => loadConfig({ FREE_MARGIN_PERCENT: '80', FALLBACK_PERCENT: '20' }), /together/);
    assert.match(fundingProblems(loadConfig({ FALLBACK_START_MB: '3000' })).join(), /starting fallback/);
  });
});

async function campaign(h: H, payload: Record<string, unknown>) {
  return h.app.inject({
    method: 'POST',
    url: '/admin/api/campaigns',
    headers: STAFF,
    payload: { sponsor: 'Shop', creativeUrl: 'https://cdn.example.invalid/s.mp4', durationSec: 15, category: 'retail', ...payload },
  });
}

/** Only this campaign runs. */
async function only(h: H, payload: Record<string, unknown>) {
  h.db.exec("UPDATE campaigns SET active = 0 WHERE id IN ('cmp_bikes', 'cmp_beer')");
  const res = await campaign(h, payload);
  assert.equal(res.statusCode, 201, res.body);
  return res.json().id as string;
}

async function watch(h: H, auth: Record<string, string>) {
  const v = await h.app.inject({ method: 'POST', url: '/v1/me/views', headers: auth });
  if (v.statusCode !== 201) return { error: v.json().error as string, mb: 0 };
  const view = v.json();
  h.clock.advance(view.campaign.durationSec * 1000);
  const done = await h.app.inject({ method: 'POST', url: `/v1/me/views/${view.viewId}/complete`, headers: auth, payload: { viewToken: view.viewToken } });
  return { promised: view.rewardMb as number, mb: done.json().mb as number };
}

const report = async (h: H) => (await h.app.inject({ method: 'GET', url: '/admin/api/free-plan', headers: STAFF })).json();

describe('free plan pays for itself', () => {
  it('gives each message the data its sponsor pays for, and shows it before watching', async () => {
    const h = harness();
    await only(h, { cpmCents: 1500 });
    const m = await h.join(20);
    assert.equal((await h.app.inject({ method: 'GET', url: '/v1/me', headers: m.auth })).json().rewardMbPerMessage, 7);
    assert.deepEqual(await watch(h, m.auth), { promised: 7, mb: 7 });

    const r = await report(h);
    assert.equal(r.revenueCents.esimFees, 413, 'eSIM fee without VAT');
    assert.equal(r.costCents.esims, 100);
    assert.equal(r.units.mbFromMessages, 7);
    assert.equal(r.units.messagesPaid, 1);
    assert.ok(r.covered);
    assert.ok(r.balanceCents > 0);
  });

  it('refuses campaign prices that do not pay for the data, but still lets staff pause them', async () => {
    const h = harness();
    const low = await campaign(h, { cpmCents: 400 });
    assert.equal(low.statusCode, 400);
    assert.equal(low.json().error, 'price_too_low');
    assert.match(low.json().message, /€4\.29 per 1,000/);

    const month = await campaign(h, { kind: 'month', monthMb: 5000, monthPriceCents: 300 });
    assert.equal(month.json().error, 'price_too_low');
    assert.match(month.json().message, /€10\.72 per member/);

    const id = (await campaign(h, { cpmCents: 1500 })).json().id;
    const cut = await h.app.inject({ method: 'PATCH', url: `/admin/api/campaigns/${id}`, headers: STAFF, payload: { cpmCents: 300 } });
    assert.equal(cut.json().error, 'price_too_low');
    const pause = await h.app.inject({ method: 'PATCH', url: `/admin/api/campaigns/${id}`, headers: STAFF, payload: { active: false } });
    assert.equal(pause.statusCode, 200);
  });

  it('gives less data per message when floor data owed needs more of the margin, and says when even that is not enough', async () => {
    const h = harness({ esimPriceCents: 500 });
    await only(h, { cpmCents: 3000 }); // 14 MB per message: 70% of 3 cents, after the 10% margin and the 20% fallback share
    const members = [];
    for (let i = 0; i < 3; i++) members.push(await h.join(20));
    for (const m of members) for (let k = 0; k < 6; k++) await watch(h, m.auth);
    assert.equal((await report(h)).marginPercent, 10);

    // 12 GB used at low speed: the first 124 MB is the member's own fallback budget (100 MB from the eSIM fee,
    // 4 MB from each of their 6 messages). The rest is floor data they owe, far more than what's left of the
    // eSIM fees and what messages kept back.
    const r1 = await h.app.inject({
      method: 'POST',
      url: '/internal/network-events',
      headers: INTERNAL,
      payload: { simId: members[0]!.esim.simId, remainingMb: 0, observedAt: h.clock.now().toISOString(), lifelineMb: 12_000 },
    });
    assert.equal(r1.statusCode, 200);
    const r = await report(h);
    assert.equal(r.marginPercent, 70, 'the highest margin next to the 20% fallback share');
    assert.equal(r.covered, false);
    assert.equal(r.units.mbFloor, 12_000 - 124);
    // Messages still pay for something, just less: 10% of 3 cents buys 2 MB.
    h.clock.advance(24 * HOUR);
    const next = await h.join(20);
    assert.deepEqual(await watch(h, next.auth), { promised: 2, mb: 2 });

    // Thirty days later those costs have left the window and the margin is back.
    h.clock.advance(31 * 24 * HOUR);
    assert.equal((await report(h)).marginPercent, 10);
  });

  it('stops showing a campaign whose price pays for no data at the margin in force', async () => {
    const h = harness();
    await only(h, { cpmCents: 1100 }); // 5 MB normally, 0 MB at the highest margin
    const m = await h.join(20);
    h.bolt.freePlan.floorUsed(100_000_000);
    const res = await h.app.inject({ method: 'POST', url: '/v1/me/views', headers: m.auth });
    assert.equal(res.json().error, 'no_campaign');
    assert.equal((await h.app.inject({ method: 'GET', url: '/v1/me', headers: m.auth })).json().rewardMbPerMessage, 0);
  });

  it('sizes ad-network rewards from the floor set in AdMob, and tells the app', async () => {
    const h = harness({ admobFloorEcpmCents: 500 });
    assert.equal(h.bolt.freePlan.admobReward(), 2, '€5 per 1,000 at €1.50/GB and a 30% margin');
    const m = await h.join(20);
    assert.equal((await h.app.inject({ method: 'GET', url: '/v1/me', headers: m.auth })).json().adRewardMb, 2);
    const noAdmob = harness({ admobAdUnits: [] });
    const other = await noAdmob.join(20);
    assert.equal(noAdmob.bolt.status(other.memberId).adRewardMb, 0, 'nothing to offer without AdMob ad units');
  });

  it('takes back the fee of a cancelled replacement, and charges line fees once a day for free lines only', async () => {
    const h = harness({ costs: { ...COSTS, lineCentsPerMonth: 90 } });
    const free = await h.join(20);
    const premium = await h.join(20);
    await h.payment(premium.memberId, 'pay-1', 'payment.succeeded', '2026-12-11T09:00:00Z');

    const before = (await report(h)).revenueCents.esimFees;
    const repl = await h.app.inject({ method: 'POST', url: '/v1/me/esim-replacement', headers: free.auth });
    const { orderId } = repl.json();
    await h.app.inject({ method: 'POST', url: '/internal/order-events', headers: INTERNAL, payload: { eventId: `evt-${orderId}`, orderId, type: 'order.paid' } });
    assert.equal((await report(h)).revenueCents.esimFees, before + 413);
    await h.app.inject({ method: 'POST', url: '/v1/me/esim-replacement/cancel', headers: free.auth });
    assert.equal((await report(h)).revenueCents.esimFees, before);

    await h.bolt.tick();
    await h.bolt.tick();
    const r = await report(h);
    assert.equal(r.costCents.lineFees, 3, 'one free line, one day: 90 / 30');
  });

  it('keeps only daily totals, never member ids', async () => {
    const h = harness();
    const m = await h.join(20);
    await watch(h, m.auth);
    const columns = (h.db.prepare('PRAGMA table_info(free_ledger)').all() as { name: string }[]).map((c) => c.name);
    assert.deepEqual(columns, ['day', 'account', 'amount_mc', 'units']);
    assert.ok(!JSON.stringify(h.db.prepare('SELECT * FROM free_ledger').all()).includes(m.memberId));
  });

  it('is for staff only', async () => {
    const h = harness();
    assert.equal((await h.app.inject({ method: 'GET', url: '/admin/api/free-plan' })).statusCode, 401);
  });
});
