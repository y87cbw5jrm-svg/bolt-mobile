import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { categoryMinAge, eligibleFor, type Campaign } from '../src/core/campaigns.js';
import { storeVideo } from '../src/campaigns.js';
import { harness, RICH_CPM, STAFF, TEST_VIDEO } from './helpers.js';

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
    h.db.exec('DELETE FROM campaign_videos; DELETE FROM campaigns');
    h.bolt.addCampaign({ id: 'cmp_bet', sponsor: 'Bookmaker (example)', creativeUrl: 'https://cdn.example.invalid/b.mp4', durationSec: 15, category: 'gambling', minAge: 18, cpmCents: RICH_CPM });
    storeVideo(h.db, 'cmp_bet', TEST_VIDEO, 'upload', h.clock.now());
    const teen = await h.join(17);
    const adult = await h.join(30);
    const start = async (auth: Record<string, string>) => (await h.app.inject({ method: 'POST', url: '/v1/me/views', headers: auth })).statusCode;
    assert.notEqual(await start(teen.auth), 201, 'nothing for the 17-year-old');
    assert.equal(await start(adult.auth), 201);
  });
});

describe('age changes only what a law or binding rule requires', () => {
  it('gives every age the same daily messages and polls', async () => {
    const h = harness();
    const left = async (age: number) => {
      const m = await h.join(age);
      const me = (await h.app.inject({ method: 'GET', url: '/v1/me', headers: m.auth })).json();
      const polls = (await h.app.inject({ method: 'GET', url: '/v1/me/polls', headers: m.auth })).json();
      return [me.messagesLeftToday, polls.leftToday];
    };
    assert.deepEqual([await left(14), await left(17), await left(30)], [[6, 5], [6, 5], [6, 5]]);
  });

  it('offers sponsored weeks at every age', async () => {
    const h = harness();
    h.bolt.addCampaign({ id: 'cmp_week', sponsor: 'Snack brand (example)', creativeUrl: 'https://cdn.example.invalid/w.mp4', durationSec: 15, category: 'food', kind: 'week', weekMb: 1000, weekPriceCents: 250 });
    storeVideo(h.db, 'cmp_week', TEST_VIDEO, 'upload', h.clock.now());
    const offers = async (age: number) => {
      const m = await h.join(age);
      return (await h.app.inject({ method: 'GET', url: '/v1/me/offers', headers: m.auth })).json().length;
    };
    assert.deepEqual([await offers(15), await offers(16), await offers(30)], [1, 1, 1]);
  });

  it('keeps credit from minors (buy now, pay later is banned for them, other credit needs a parent)', () => {
    assert.deepEqual([17, 18].map((age) => sees(age, campaign('credit'))), [false, true]);
    // No law sets an age for these, so BOLT doesn't either: they're ordinary categories, not age-limited ones.
    for (const category of ['food', 'finance', 'entertainment']) assert.equal(categoryMinAge(category), 0, category);
  });
});
