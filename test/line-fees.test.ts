import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadConfig } from '../src/config.js';
import { noticeText } from '../src/core/messages.js';
import { fundingProblems } from '../src/free-plan.js';
import { harness, HOUR } from './helpers.js';

const DAY = 24 * HOUR;
/** A network that charges a monthly fee per line, like Telnyx's $2 per active SIM: about €1.85. */
const withLineFee = () => harness({ costs: { ...loadConfig({}).costs, lineCentsPerMonth: 185 } });

describe('every line pays for itself', () => {
  it('prepays the first weeks from the eSIM fee, warns when the fund runs low, and closes a line nobody keeps up', async () => {
    const h = withLineFee();
    const m = await h.join(20);
    const me = async () => (await h.app.inject({ method: 'GET', url: '/v1/me', headers: m.auth })).json();
    const day = async () => {
      h.clock.advance(DAY);
      await h.bolt.tick();
    };

    // €5 is €4.13 without VAT: after the eSIM (€1), its data and the bank check of age (€0.50), €2.55 is left,
    // 41 days of a €1.85 monthly fee.
    assert.deepEqual((await me()).line, { daysLeft: 41, warn: false });

    // Charged once a day, however often the server ticks.
    await day();
    await h.bolt.tick();
    await h.bolt.tick();
    assert.equal((await me()).line.daysLeft, 40);

    // Two weeks left: one warning, on the phone and in the app.
    for (let i = 0; i < 26; i++) await day();
    const low = await me();
    assert.deepEqual(low.line, { daysLeft: 14, warn: true });
    const warned = noticeText({ kind: 'lineFundLow', days: 14 }, 'en');
    assert.deepEqual(h.push.sent.filter((s) => s.title === warned.title).map((s) => s.body), [warned.body]);
    await day();
    assert.equal(h.push.sent.filter((s) => s.title === warned.title).length, 1, 'not every day');

    // A message the member watches pays BOLT more than its data: the rest goes to the line, and the warning clears.
    const v = (await h.app.inject({ method: 'POST', url: '/v1/me/views', headers: m.auth })).json();
    h.clock.advance(v.campaign.durationSec * 1000);
    await h.app.inject({ method: 'POST', url: `/v1/me/views/${v.viewId}/complete`, headers: m.auth, payload: { viewToken: v.viewToken } });
    const topped = await me();
    assert.ok(topped.line.daysLeft > 14 && !topped.line.warn, JSON.stringify(topped.line));

    // Then nothing more: the fund runs out and the line is closed, so its fee stops.
    const sim = m.esim.simId;
    for (let i = 0; i < 80 && !h.network.terminated.has(sim); i++) await day();
    assert.ok(h.network.terminated.has(sim));
    const closed = await me();
    assert.deepEqual([closed.esim.state, closed.lineClosed, closed.line, closed.bucketMb], ['unpaid', true, null, 0]);
    assert.equal(h.push.sent.at(-1)?.title, noticeText({ kind: 'lineClosed' }, 'en').title);

    // The account is still there: a new eSIM brings the member back, with a new prepaid start.
    h.clock.advance(60_000);
    const order = await h.payOrder(m.auth);
    assert.equal(order.res.statusCode, 200, order.res.body);
    const back = await me();
    assert.deepEqual([back.esim.state, back.lineClosed, back.line], ['ready', false, { daysLeft: 49, warn: false }]);
    const newSim = (h.db.prepare('SELECT sim_id FROM members WHERE id = ?').get(m.memberId) as { sim_id: string }).sim_id;
    assert.ok(newSim && newSim !== sim, 'a new line, not the closed one');
  });

  it("doesn't charge premium lines: the premium price pays for them", async () => {
    const h = withLineFee();
    const m = await h.join(20);
    await h.payment(m.memberId, 'pay-1', 'payment.succeeded', '2027-11-11T09:00:00Z');
    for (let i = 0; i < 60; i++) {
      h.clock.advance(DAY);
      await h.bolt.tick();
    }
    assert.ok(!h.network.terminated.has(m.esim.simId));
    const me = (await h.app.inject({ method: 'GET', url: '/v1/me', headers: m.auth })).json();
    assert.equal(me.line, null);
    assert.equal((h.db.prepare('SELECT line_fund_mc FROM members WHERE id = ?').get(m.memberId) as { line_fund_mc: number }).line_fund_mc, 254_750);
  });

  it('does nothing when the network charges no fee per line', async () => {
    const h = harness();
    const m = await h.join(20);
    for (let i = 0; i < 120; i++) {
      h.clock.advance(DAY);
      await h.bolt.tick();
    }
    assert.ok(!h.network.terminated.has(m.esim.simId));
    assert.equal((await h.app.inject({ method: 'GET', url: '/v1/me', headers: m.auth })).json().line, null);
  });

  it('refuses to start with prices that leave any cost uncovered', () => {
    assert.deepEqual(fundingProblems(loadConfig({})), []);
    // A fee per line: the eSIM fee has to prepay the first month, and premium has to pay for its data and its line.
    assert.match(fundingProblems(loadConfig({ LINE_COST_CENTS_PER_MONTH: '400' })).join(), /ESIM_PRICE_CENTS.*first month's line fee/);
    assert.match(fundingProblems(loadConfig({ LINE_COST_CENTS_PER_MONTH: '185' })).join(), /PREMIUM_DATA_MB.*line fee/);
    // A physical SIM: at least the eSIM price plus delivery, and enough for the card too.
    assert.equal(loadConfig({}).physicalSimPriceCents, 750, '€5 plus €2.50 delivery');
    assert.match(fundingProblems(loadConfig({ PHYSICAL_SIM_PRICE_CENTS: '600' })).join(), /at least the eSIM price plus delivery/);
    assert.match(fundingProblems(loadConfig({ SIM_CARD_COST_CENTS: '500' })).join(), /PHYSICAL_SIM_PRICE_CENTS.*card/);
  });
});
