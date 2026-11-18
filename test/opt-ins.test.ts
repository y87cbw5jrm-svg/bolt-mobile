import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { bornYearsAgo, harness, HOUR } from './helpers.js';

type H = ReturnType<typeof harness>;
type Auth = Record<string, string>;
const me = async (h: H, auth: Auth) => (await h.app.inject({ method: 'GET', url: '/v1/me', headers: auth })).json();
const ticket = (h: H, auth: Auth) => h.app.inject({ method: 'POST', url: '/v1/me/ad-ticket', headers: auth });
const googleAds = (h: H, auth: Auth, on: boolean) => h.app.inject({ method: 'PUT', url: '/v1/me/google-ads', headers: auth, payload: { on } });

describe('ads from Google: only after opting in', () => {
  it('are off until the member turns them on, and off again when they turn them off', async () => {
    const h = harness();
    const m = await h.join(20);
    assert.deepEqual((await me(h, m.auth)).googleAds, { on: false, allowed: true });
    assert.deepEqual([(await ticket(h, m.auth)).statusCode, (await ticket(h, m.auth)).json().error], [409, 'google_ads_off']);

    assert.deepEqual((await googleAds(h, m.auth, true)).json().googleAds, { on: true, allowed: true });
    assert.equal((await ticket(h, m.auth)).statusCode, 201);
    await googleAds(h, m.auth, false);
    assert.equal((await ticket(h, m.auth)).json().error, 'google_ads_off');
  });

  it('under 16: only if a parent allowed them on the parent page, and the parent can take that back', async () => {
    const h = harness();
    const kid = await h.signup(14);
    await h.parentAgrees(kid.auth);
    assert.deepEqual((await me(h, kid.auth)).googleAds, { on: false, allowed: false }, 'not allowed unless the parent said so');
    const refused = await googleAds(h, kid.auth, true);
    assert.deepEqual([refused.statusCode, refused.json().error], [403, 'parent_not_allowed']);

    // A parent who allowed them when agreeing.
    const other = await h.signup(15);
    const link = (await h.app.inject({ method: 'POST', url: '/v1/me/parent-link', headers: other.auth })).json();
    const parent = { authorization: `Bearer ${new URL(link.url).hash.slice(1)}` };
    const consent = () =>
      h.app.inject({ method: 'POST', url: '/v1/parent/consent', headers: parent, payload: { childBirthDate: bornYearsAgo(15), googleAds: true } });
    const pay = (await consent()).json();
    assert.ok(pay.checkoutUrl);
    const orderId = h.payments.oneOffs.at(-1)!.orderId;
    await h.app.inject({ method: 'POST', url: '/internal/order-events', headers: { authorization: 'Bearer internal-test-token' }, payload: { eventId: 'g', orderId, type: 'order.paid' } });
    await h.bankCheck((await consent()).json().ageCheckUrl, { birthDate: bornYearsAgo(40) });
    assert.deepEqual((await me(h, other.auth)).googleAds, { on: false, allowed: true }, 'allowed, but still off until the child turns them on');
    assert.equal((await googleAds(h, other.auth, true)).statusCode, 200);
    assert.equal((await ticket(h, other.auth)).statusCode, 201);

    // The parent stops allowing them: they're off at once.
    const page = (await h.app.inject({ method: 'POST', url: '/v1/parent/google-ads', headers: parent, payload: { allow: false } })).json();
    assert.equal(page.googleAdsAllowed, false);
    assert.deepEqual((await me(h, other.auth)).googleAds, { on: false, allowed: false });
    assert.equal((await ticket(h, other.auth)).json().error, 'google_ads_off');

    // From 16 the member decides.
    h.clock.advance(2 * 366 * 24 * HOUR);
    assert.deepEqual((await me(h, kid.auth)).googleAds, { on: false, allowed: true });
  });
});

describe('survey companies: an opt-in for each', () => {
  const KEYS = {
    bitlabs: { appToken: 'app-token-test', appSecret: 'app-secret-test', s2sToken: 's2s-token-test' },
    tapresearch: { entryUrl: 'https://www.tapresearch.com/supply_api/v4/app_titles/bolt-test/placements/surveys/redirect', apiSecret: 'tap-secret-test' },
  };

  it('opens only the companies the member said yes to, and saying no to one asks it to delete', async () => {
    const h = harness(KEYS);
    const m = await h.join(20);
    const open = (company: string) => h.app.inject({ method: 'POST', url: `/v1/me/surveys/${company}`, headers: m.auth });
    const optIn = (company: string) => h.app.inject({ method: 'POST', url: `/v1/me/surveys/${company}/opt-in`, headers: m.auth });

    const before = (await me(h, m.auth)).surveys;
    assert.deepEqual(before.companies.map((c: { id: string; optedIn: boolean }) => [c.id, c.optedIn]), [['bitlabs', false], ['tapresearch', false]]);
    assert.equal(before.on, false);
    const notYet = await open('tapresearch');
    assert.deepEqual([notYet.statusCode, notYet.json().error], [409, 'survey_opt_in_required']);
    assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM survey_ids').get()!.n, 0, 'no id made for a company the member hasn’t said yes to');

    // Yes to TapResearch only.
    const after = (await optIn('tapresearch')).json().surveys;
    assert.deepEqual(after.companies.map((c: { id: string; optedIn: boolean }) => [c.id, c.optedIn]), [['bitlabs', false], ['tapresearch', true]]);
    assert.equal(after.on, true);
    assert.equal((await open('tapresearch')).statusCode, 200);
    assert.equal((await open('bitlabs')).json().error, 'survey_opt_in_required');

    // Yes to BitLabs too, then no to TapResearch: its id is set to be forgotten, BitLabs stays.
    await optIn('bitlabs');
    await open('bitlabs');
    const left = (await h.app.inject({ method: 'DELETE', url: '/v1/me/surveys/tapresearch', headers: m.auth })).json().surveys;
    assert.deepEqual(left.companies.map((c: { id: string; optedIn: boolean }) => [c.id, c.optedIn]), [['bitlabs', true], ['tapresearch', false]]);
    assert.equal(left.on, true);
    const ids = h.db.prepare('SELECT provider, forget_at FROM survey_ids').all() as { provider: string; forget_at: string | null }[];
    assert.ok(ids.find((r) => r.provider === 'tapresearch')!.forget_at, 'TapResearch is asked to delete');
    assert.equal(ids.find((r) => r.provider === 'bitlabs')!.forget_at, null);
    assert.equal((await open('tapresearch')).json().error, 'survey_opt_in_required');

    // No to the last one: surveys are off.
    assert.equal((await h.app.inject({ method: 'DELETE', url: '/v1/me/surveys/bitlabs', headers: m.auth })).json().surveys.on, false);
    // What the member said yes to is in their data export.
    await optIn('bitlabs');
    const data = (await h.app.inject({ method: 'GET', url: '/v1/me/export', headers: m.auth })).json();
    assert.deepEqual(data.surveyOptIns.map((o: { provider: string }) => o.provider), ['bitlabs']);
    assert.equal(data.status.googleAds.on, false);
  });

  it('can’t be opted into below a company’s age', async () => {
    const h = harness({ ...KEYS, surveyCompanyMinAge: { bitlabs: 16, tapresearch: 18, theoremreach: 18, inbrain: 18, ayet: 16, primeearn: 18 } });
    const m = await h.join(16);
    const res = await h.app.inject({ method: 'POST', url: '/v1/me/surveys/tapresearch/opt-in', headers: m.auth });
    assert.deepEqual([res.statusCode, res.json().error], [403, 'surveys_unavailable']);
  });
});
