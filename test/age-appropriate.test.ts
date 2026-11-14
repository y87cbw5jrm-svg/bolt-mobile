import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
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
