import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadConfig } from '../src/config.js';
import { fundingProblems } from '../src/free-plan.js';
import { bornYearsAgo, harness, HOUR, INTERNAL } from './helpers.js';

const DAY = 24 * HOUR;
type H = ReturnType<typeof harness>;
const me = async (h: H, auth: Record<string, string>) => (await h.app.inject({ method: 'GET', url: '/v1/me', headers: auth })).json();

async function parentLink(h: H, auth: Record<string, string>) {
  const res = await h.app.inject({ method: 'POST', url: '/v1/me/parent-link', headers: auth });
  assert.equal(res.statusCode, 201, res.body);
  const url = new URL(res.json().url as string);
  return { url, parent: { authorization: `Bearer ${url.hash.slice(1)}` } };
}

describe('members under 16: a parent agrees first', () => {
  it('lets a 14-year-old sign up, but nothing starts until a parent gives their date of birth, pays the eSIM and proves with their bank they are 25 or over', async () => {
    const h = harness();
    const kid = await h.signup(14);
    const consent = (childBirthDate: string) => h.app.inject({ method: 'POST', url: '/v1/parent/consent', headers: parent, payload: { childBirthDate } });
    let status = await me(h, kid.auth);
    assert.deepEqual([status.parentConsent, status.esim.state, status.adAge], ['needed', 'unpaid', 'child']);
    // They can't pay for it themselves.
    const own = await h.app.inject({ method: 'POST', url: '/v1/me/esim-order', headers: kid.auth });
    assert.deepEqual([own.statusCode, own.json().error], [403, 'parent_consent_required']);

    // The link the app shares: the token is in the fragment, which browsers never send to a server.
    const { url, parent } = await parentLink(h, kid.auth);
    assert.equal((await h.app.inject({ method: 'POST', url: '/v1/parent/consent', headers: parent, payload: {} })).statusCode, 400, "the child's date of birth is needed");
    assert.equal(`${url.origin}${url.pathname}`, `${h.config.publicBaseUrl}/parent`);
    assert.equal(url.search, '');
    const page = (await h.app.inject({ method: 'GET', url: '/v1/parent', headers: parent })).json();
    assert.deepEqual(page, {
      age: 14,
      consentGiven: false,
      consentedAt: null,
      paid: false,
      ageCheckTriesLeft: 3,
      googleAdsAllowed: false,
      minAge: 13,
      parentMinAge: 25,
      esimPriceCents: 500,
      premiumPriceCents: 2000,
      premiumDataMb: 10_000,
    });
    assert.ok(!JSON.stringify(page).includes(kid.memberId), 'nothing that identifies the child');

    // Under BOLT's minimum age by the parent's word: nothing happens.
    const tooYoung = await consent(bornYearsAgo(12));
    assert.deepEqual([tooYoung.statusCode, tooYoung.json().error], [403, 'child_too_young']);

    // Step 1: the parent says the child is 13 (the child typed 14) and pays on the payment page.
    const step1 = await consent(bornYearsAgo(13));
    assert.equal(step1.statusCode, 200, step1.body);
    assert.equal(step1.json().ageCheckUrl, null, 'the payment comes first: the fee pays for the bank check');
    const order = h.payments.oneOffs.at(-1)!;
    assert.equal(order.redirectUrl, `${h.config.publicBaseUrl}/parent?paid=1`);
    await h.app.inject({ method: 'POST', url: '/internal/order-events', headers: INTERNAL, payload: { eventId: 'evt-parent', orderId: order.orderId, type: 'order.paid' } });
    status = await me(h, kid.auth);
    assert.deepEqual([status.parentConsent, status.esim.state, status.ageCheck.state], ['needed', 'unpaid', 'parent'], 'paying alone is not consent');
    assert.equal(h.network.provisioned.size, 0);

    // Step 2: the parent proves with their bank that they are 25 or over. A child, or an older brother of 22, can't.
    const check = (await consent(bornYearsAgo(13))).json();
    assert.equal(check.checkoutUrl, null);
    const brother = await h.bankCheck(check.ageCheckUrl, { birthDate: bornYearsAgo(22) });
    assert.equal(brother.headers.location, '/parent?check=parent_too_young');
    assert.equal((await me(h, kid.auth)).parentConsent, 'needed');

    const again = (await consent(bornYearsAgo(13))).json();
    const back = await h.bankCheck(again.ageCheckUrl, { birthDate: bornYearsAgo(25), person: 'mum' });
    assert.equal(back.headers.location, '/parent?check=ok');

    status = await me(h, kid.auth);
    assert.deepEqual([status.parentConsent, status.esim.state, status.ageCheck], ['given', 'ready', { state: 'done', triesLeft: 1 }]);
    assert.equal(h.birthDateOf(kid.memberId), bornYearsAgo(13), "BOLT goes by the parent's date of birth for the child");
    assert.equal((await h.app.inject({ method: 'GET', url: '/v1/parent', headers: parent })).json().age, 13);
    const exported = (await h.app.inject({ method: 'GET', url: '/v1/me/export', headers: kid.auth })).json();
    assert.match(exported.member.parentalConsentRef, new RegExp(`^order:${order.orderId} bank:`), 'the payment and the bank check are the record of consent');
    assert.ok(exported.member.parentConsentAt);
    assert.ok(exported.member.parentAgeCheckedAt);
    assert.deepEqual(
      exported.ageChecks.map((c: { purpose: string; outcome: string }) => [c.purpose, c.outcome]),
      [['parent', 'parent_too_young'], ['parent', 'ok']],
    );

    // A second consent, or a new link that would take the parent's away, is refused.
    assert.equal((await consent(bornYearsAgo(13))).json().error, 'consent_given');
    assert.equal((await h.app.inject({ method: 'POST', url: '/v1/me/parent-link', headers: kid.auth })).json().error, 'consent_given');
  });

  it("keeps the parent's link working for withdrawal until the child turns 16, and withdrawing deletes the account", async () => {
    const h = harness();
    const kid = await h.signup(15);
    const parent = await h.parentAgrees(kid.auth);
    const sim = (h.db.prepare('SELECT sim_id FROM members WHERE id = ?').get(kid.memberId) as { sim_id: string }).sim_id;

    // Past the link's usual 14 days: still works, since the parent needs it to withdraw.
    h.clock.advance(30 * DAY);
    assert.equal((await h.app.inject({ method: 'GET', url: '/v1/parent', headers: parent })).json().consentGiven, true);

    assert.equal((await h.app.inject({ method: 'POST', url: '/v1/parent/withdraw', headers: parent, payload: {} })).statusCode, 400, 'needs DELETE');
    const gone = await h.app.inject({ method: 'POST', url: '/v1/parent/withdraw', headers: parent, payload: { confirm: 'DELETE' } });
    assert.equal(gone.statusCode, 200, gone.body);
    assert.ok(h.network.terminated.has(sim), 'the line ends');
    assert.equal((await h.app.inject({ method: 'GET', url: '/v1/me', headers: kid.auth })).statusCode, 401, 'the account is gone');
    assert.equal((await h.app.inject({ method: 'GET', url: '/v1/parent', headers: parent })).statusCode, 404);
  });

  it('stops working once the child turns 16: from then on they decide', async () => {
    const h = harness();
    const kid = await h.join(15);
    assert.equal((await me(h, kid.auth)).parentConsent, 'given');
    h.clock.advance(366 * DAY);
    assert.equal((await me(h, kid.auth)).parentConsent, null);
  });

  it('stops needing a parent at 16, and an unused link expires after 14 days', async () => {
    const h = harness();
    const waiting = await h.signup(15);
    const { parent } = await parentLink(h, waiting.auth);
    h.clock.advance(15 * DAY);
    const expired = await h.app.inject({ method: 'GET', url: '/v1/parent', headers: parent });
    assert.deepEqual([expired.statusCode, expired.json().error], [404, 'invalid_parent_link']);

    const sixteen = await h.join(16);
    assert.equal((await me(h, sixteen.auth)).parentConsent, null);
    assert.equal((await h.app.inject({ method: 'POST', url: '/v1/me/parent-link', headers: sixteen.auth })).json().error, 'no_parent_needed');
    assert.equal((await h.app.inject({ method: 'GET', url: '/v1/parent', headers: { authorization: 'Bearer nonsense' } })).statusCode, 404);
  });

  it('serves the parent page without caching, and needs a paid eSIM in production to count as proof', async () => {
    const h = harness();
    const res = await h.app.inject({ method: 'GET', url: '/parent' });
    assert.equal(res.statusCode, 200);
    assert.match(res.headers['content-type'] as string, /text\/html/);
    assert.match(res.headers['content-security-policy'] as string, /default-src 'none'/);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.match(res.body, /ouder of voogd/);

    assert.equal(loadConfig({}).minAge, 13);
    assert.deepEqual(fundingProblems(loadConfig({})), []);
    assert.match(fundingProblems(loadConfig({ ESIM_PRICE_CENTS: '0' })).join(), /MIN_AGE \(13\) is below 16/);
    assert.deepEqual(fundingProblems(loadConfig({ ESIM_PRICE_CENTS: '0', MIN_AGE: '16' })).filter((p) => p.includes('MIN_AGE')), []);
  });
});
