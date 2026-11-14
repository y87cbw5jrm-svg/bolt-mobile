import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ageGroupOf, youngerLimit } from '../src/core/age.js';
import { categoryMinAge, eligibleFor, type Campaign } from '../src/core/campaigns.js';
import { harness, RICH_CPM, STAFF } from './helpers.js';

const campaign = (category: string, extra: Partial<Campaign> = {}): Campaign => ({
  id: 'cmp_test',
  sponsor: 'Test',
  sponsorAccountId: null,
  creativeUrl: 'https://cdn.example.invalid/a.mp4',
  durationSec: 15,
  category,
  minAge: 0,
  maxAge: null,
  countries: null,
  genders: null,
  active: true,
  cpmCents: RICH_CPM,
  startsAt: null,
  endsAt: null,
  maxViews: null,
  kind: 'views',
  weekMb: null,
  weekPriceCents: null,
  pollPriceCents: null,
  pollQuestions: null,
  ...extra,
});
const sees = (age: number, c: Campaign) => eligibleFor(c, { age, gender: 'female', country: 'NL' });

describe('every ad and poll is age-appropriate, for members of every age', () => {
  it('shows alcohol only from 18 and gambling only from 24, whatever the campaign says', () => {
    assert.deepEqual([16, 17, 18, 40].map((age) => sees(age, campaign('alcohol'))), [false, false, true, true]);
    assert.deepEqual([18, 23, 24, 65].map((age) => sees(age, campaign('gambling'))), [false, false, true, true]);
    // A campaign can raise its minimum age, never lower it below its category's.
    assert.equal(sees(20, campaign('alcohol', { minAge: 21 })), false);
    assert.equal(sees(16, campaign('retail')), true);
    assert.equal(sees(70, campaign('retail')), true, 'no upper age: adults of any age are members too');
    // The same rules hold for polls and sponsored weeks: they're campaigns too.
    assert.equal(sees(17, campaign('alcohol', { kind: 'poll', pollPriceCents: 50 })), false);
    assert.equal(sees(17, campaign('alcohol', { kind: 'week', weekMb: 1000, weekPriceCents: 250 })), false);
  });

  it("never shows tobacco, vapes, or a category that isn't on the list", () => {
    assert.equal(categoryMinAge('tobacco'), null);
    for (const category of ['tobacco', 'vaping', 'beer', 'casino', 'toString']) assert.equal(sees(40, campaign(category)), false, category);
  });

  it('refuses such campaigns in the staff console', async () => {
    const h = harness();
    const create = (body: Record<string, unknown>) =>
      h.app.inject({
        method: 'POST',
        url: '/admin/api/campaigns',
        headers: STAFF,
        payload: { sponsor: 'Example', creativeUrl: 'https://cdn.example.invalid/x.mp4', durationSec: 15, cpmCents: RICH_CPM, ...body },
      });
    const vape = await create({ category: 'vaping' });
    assert.deepEqual([vape.statusCode, vape.json().error], [400, 'invalid_category']);
    assert.match(vape.json().message, /banned/);
    assert.match((await create({ category: 'casino' })).json().message, /Choose one of these categories: retail/);
    const young = await create({ category: 'gambling', maxAge: 22 });
    assert.deepEqual([young.statusCode, young.json().error], [400, 'invalid_ages']);
    assert.equal((await create({ category: 'Alcohol', minAge: 18 })).statusCode, 201, 'case does not matter');
  });

  it('serves a 17-year-old and a 30-year-old only what fits their age', async () => {
    const h = harness();
    h.db.exec('DELETE FROM campaigns');
    h.bolt.addCampaign({ id: 'cmp_bet', sponsor: 'Bookmaker (example)', creativeUrl: 'https://cdn.example.invalid/b.mp4', durationSec: 15, category: 'gambling', minAge: 18, cpmCents: RICH_CPM });
    const teen = await h.join(17);
    const adult = await h.join(30);
    const start = async (auth: Record<string, string>) => (await h.app.inject({ method: 'POST', url: '/v1/me/views', headers: auth })).statusCode;
    assert.notEqual(await start(teen.auth), 201, 'nothing for the 17-year-old');
    assert.equal(await start(adult.auth), 201);
  });
});

describe('stricter rules for under-18s, and stricter still under 16', () => {
  it('gives each younger group fewer messages and polls a day, whatever the settings say', async () => {
    assert.deepEqual(
      (['adult', 'under18', 'under16'] as const).map((g) => youngerLimit(g, { adult: 6, under18: 4, under16: 3 })),
      [6, 4, 3],
    );
    // Settings that would let a younger group do more are capped by the older group's.
    assert.deepEqual(
      (['adult', 'under18', 'under16'] as const).map((g) => youngerLimit(g, { adult: 2, under18: 9, under16: 10 })),
      [2, 2, 2],
    );
    assert.deepEqual([13, 15, 16, 17, 18, 70].map(ageGroupOf), ['under16', 'under16', 'under18', 'under18', 'adult', 'adult']);

    const h = harness();
    const left = async (age: number) => {
      const m = await h.join(age);
      const me = (await h.app.inject({ method: 'GET', url: '/v1/me', headers: m.auth })).json();
      const polls = (await h.app.inject({ method: 'GET', url: '/v1/me/polls', headers: m.auth })).json();
      return [me.messagesLeftToday, polls.leftToday];
    };
    assert.deepEqual([await left(14), await left(17), await left(30)], [[3, 3], [4, 4], [6, 5]]);
  });

  it('enforces the cap when a minor keeps watching', async () => {
    const h = harness();
    const m = await h.join(14);
    let started = 0;
    for (let i = 0; i < 5; i++) {
      const v = await h.app.inject({ method: 'POST', url: '/v1/me/views', headers: m.auth });
      if (v.statusCode !== 201) {
        assert.equal(v.json().error, 'daily_cap');
        break;
      }
      started++;
      const view = v.json();
      h.clock.advance(view.campaign.durationSec * 1000);
      await h.app.inject({ method: 'POST', url: `/v1/me/views/${view.viewId}/complete`, headers: m.auth, payload: { viewToken: view.viewToken } });
    }
    assert.equal(started, 3);
  });

  it('offers no sponsored weeks under 16', async () => {
    const h = harness();
    h.bolt.addCampaign({ id: 'cmp_week', sponsor: 'Snack brand (example)', creativeUrl: 'https://cdn.example.invalid/w.mp4', durationSec: 15, category: 'food', kind: 'week', weekMb: 1000, weekPriceCents: 250 });
    const offers = async (age: number) => {
      const m = await h.join(age);
      return (await h.app.inject({ method: 'GET', url: '/v1/me/offers', headers: m.auth })).json().length;
    };
    assert.deepEqual([await offers(15), await offers(16), await offers(30)], [0, 1, 1]);
  });

  it('keeps energy drinks from under-16s, and credit, crypto and dating from under-18s', () => {
    assert.deepEqual([15, 16].map((age) => sees(age, campaign('energy_drinks'))), [false, true]);
    for (const category of ['credit', 'crypto', 'dating']) assert.deepEqual([17, 18].map((age) => sees(age, campaign(category))), [false, true], category);
  });
});
