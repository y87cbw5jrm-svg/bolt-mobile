import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { harness, HOUR, STAFF } from './helpers.js';

type H = ReturnType<typeof harness>;

/** Every key that appears anywhere in a JSON value. */
function keysIn(value: unknown, into = new Set<string>()): Set<string> {
  if (Array.isArray(value)) value.forEach((v) => keysIn(v, into));
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      into.add(k);
      keysIn(v, into);
    }
  }
  return into;
}

/** The only fields a sponsor response may ever contain. Anything new must be added here on purpose. */
const SPONSOR_FIELDS = new Set([
  // campaign
  'id', 'name', 'category', 'targeting', 'minAge', 'maxAge', 'countries', 'genders', 'durationSec', 'kind', 'cpmCents', 'weekMb', 'weekPriceCents',
  'pollPriceCents', 'questions', 'text', 'options',
  'startsAt', 'endsAt', 'maxViews', 'state', 'started', 'finished', 'owedCents',
  // report
  'campaign', 'from', 'to', 'minGroupSize', 'days', 'day', 'revenueCents', 'groups', 'ageBand', 'gender', 'country',
  'mbGiven', 'otherGroups', 'totals',
  // poll results: totals per choice, overall and per group
  'poll', 'available', 'reason', 'responses', 'counts',
]);

async function setup() {
  const h = harness();
  h.db.exec('DELETE FROM campaign_videos; DELETE FROM campaigns');
  const acme = (await h.app.inject({ method: 'POST', url: '/admin/api/sponsors', headers: STAFF, payload: { name: 'Acme Bikes' } })).json();
  const other = (await h.app.inject({ method: 'POST', url: '/admin/api/sponsors', headers: STAFF, payload: { name: 'Other Co' } })).json();
  const mine = (
    await h.app.inject({
      method: 'POST',
      url: '/admin/api/campaigns',
      headers: STAFF,
      payload: { sponsor: 'Acme spring', sponsorAccountId: acme.id, creativeUrl: 'https://cdn.example.invalid/a.mp4', durationSec: 15, category: 'retail', cpmCents: 2000 },
    })
  ).json().id as string;
  const theirs = (
    await h.app.inject({
      method: 'POST',
      url: '/admin/api/campaigns',
      headers: STAFF,
      payload: { sponsor: 'Other launch', sponsorAccountId: other.id, creativeUrl: 'https://cdn.example.invalid/b.mp4', durationSec: 15, category: 'food', cpmCents: 2000 },
    })
  ).json().id as string;
  return { h, acme: { ...acme, auth: { authorization: `Bearer ${acme.token}` } }, other, mine, theirs };
}

async function watchAll(h: H, n: number, age: number, gender: string) {
  const members = [];
  for (let i = 0; i < n; i++) {
    const m = await h.join(age, { gender });
    members.push(m);
    for (let k = 0; k < 2; k++) {
      const v = (await h.app.inject({ method: 'POST', url: '/v1/me/views', headers: m.auth })).json();
      h.clock.advance(15_000);
      await h.app.inject({ method: 'POST', url: `/v1/me/views/${v.viewId}/complete`, headers: m.auth, payload: { viewToken: v.viewToken } });
    }
  }
  return members;
}

describe('sponsor portal', () => {
  it('shows a sponsor only their own campaigns, with age, gender and country as totals and nothing else', async () => {
    const { h, acme, mine, theirs } = await setup();
    const members = await watchAll(h, 12, 19, 'female');
    members.push(...(await watchAll(h, 3, 16, 'male')));

    const list = await h.app.inject({ method: 'GET', url: '/sponsor/api/campaigns', headers: acme.auth });
    assert.deepEqual(list.json().map((c: { id: string }) => c.id), [mine]);

    const report = await h.app.inject({ method: 'GET', url: `/sponsor/api/campaigns/${mine}/report`, headers: acme.auth });
    const r = report.json();
    assert.deepEqual(r.groups, [{ ageBand: '18-24', gender: 'female', country: 'NL', finished: 12, mbGiven: 108, revenueCents: 24 }]);
    assert.equal(r.otherGroups.finished, 3, 'the three 16-year-old boys are too few to show as a group');
    assert.equal(r.totals.finished, 15);

    // Nothing a sponsor can fetch contains a field outside the allowed list...
    for (const body of [list.json(), r, (await h.app.inject({ method: 'GET', url: '/sponsor/api/me', headers: acme.auth })).json()]) {
      for (const key of keysIn(body)) assert.ok(SPONSOR_FIELDS.has(key), `sponsors must not see "${key}"`);
    }
    // ...or any member's id, number or activation code.
    const everything = JSON.stringify([list.json(), r]) + (await h.app.inject({ method: 'GET', url: `/sponsor/api/campaigns/${mine}/report.csv`, headers: acme.auth })).body;
    for (const m of members) {
      for (const secret of [m.memberId, m.esim.msisdn!, m.esim.simId, m.esim.activationCode]) assert.ok(!everything.includes(secret), `leaked ${secret}`);
    }

    // Someone else's campaign looks exactly like one that doesn't exist.
    const foreign = await h.app.inject({ method: 'GET', url: `/sponsor/api/campaigns/${theirs}/report`, headers: acme.auth });
    const missing = await h.app.inject({ method: 'GET', url: '/sponsor/api/campaigns/cmp_nope/report', headers: acme.auth });
    assert.equal(foreign.statusCode, 404);
    assert.deepEqual(foreign.json(), missing.json());
  });

  it('keeps sponsor tokens out of everything else, and stops working when disabled', async () => {
    const { h, acme } = await setup();
    assert.equal((await h.app.inject({ method: 'GET', url: '/admin/api/campaigns', headers: acme.auth })).statusCode, 401);
    assert.equal((await h.app.inject({ method: 'GET', url: '/admin/api/members?q=x', headers: acme.auth })).statusCode, 401);
    assert.equal((await h.app.inject({ method: 'GET', url: '/v1/me', headers: acme.auth })).statusCode, 401);
    assert.equal((await h.app.inject({ method: 'GET', url: '/sponsor/api/campaigns', headers: STAFF })).statusCode, 401);

    const accounts = (await h.app.inject({ method: 'GET', url: '/admin/api/sponsors', headers: STAFF })).json();
    assert.ok(!JSON.stringify(accounts).includes(acme.token), 'tokens are shown once, never listed');
    await h.app.inject({ method: 'POST', url: `/admin/api/sponsors/${acme.id}/disable`, headers: STAFF });
    assert.equal((await h.app.inject({ method: 'GET', url: '/sponsor/api/campaigns', headers: acme.auth })).statusCode, 401);
  });

  it('serves the portal page', async () => {
    const { h } = await setup();
    const page = await h.app.inject({ method: 'GET', url: '/sponsor' });
    assert.match(page.body, /<title>BOLT for sponsors<\/title>/);
  });
});

describe('what members tell BOLT', () => {
  it('takes gender and country at sign-up, sealed, and lets the member change their gender', async () => {
    const h = harness({ countries: ['NL', 'BE'] });
    assert.deepEqual((await h.app.inject({ method: 'GET', url: '/v1/signup-options' })).json(), {
      countries: ['NL', 'BE'],
      genders: ['female', 'male', 'other', 'undisclosed'],
    });
    const m = await h.join(20, { gender: 'other', country: 'BE' });
    let me = (await h.app.inject({ method: 'GET', url: '/v1/me', headers: m.auth })).json();
    assert.equal(me.gender, 'other');
    assert.equal(me.country, 'BE');
    const raw = h.db.prepare('SELECT gender_enc, country_enc FROM members WHERE id = ?').get(m.memberId) as Record<string, string>;
    assert.match(raw.gender_enc!, /^v1\./);
    assert.match(raw.country_enc!, /^v1\./);

    me = (await h.app.inject({ method: 'PATCH', url: '/v1/me', headers: m.auth, payload: { gender: 'undisclosed' } })).json();
    assert.equal(me.gender, 'undisclosed');
  });

  it('refuses countries BOLT does not serve, and unknown genders', async () => {
    const h = harness();
    const de = await h.app.inject({ method: 'POST', url: '/v1/members', payload: { birthDate: '2000-01-01', country: 'DE' } });
    assert.equal(de.json().error, 'country_not_served');
    const bad = await h.app.inject({ method: 'POST', url: '/v1/members', payload: { birthDate: '2000-01-01', gender: 'robot' } });
    assert.equal(bad.statusCode, 400);
  });

  it('counts by age group as of the day of watching', async () => {
    const h = harness();
    h.clock.advance(HOUR);
    const r = await watchAll(h, 1, 17, 'female');
    assert.equal(r.length, 1);
    const row = h.db.prepare('SELECT age_band, gender, country FROM campaign_stats LIMIT 1').get() as Record<string, string>;
    assert.deepEqual({ ...row }, { age_band: '16-17', gender: 'female', country: 'NL' });
  });
});
