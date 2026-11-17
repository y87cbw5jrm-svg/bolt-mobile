import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { describe, it } from 'node:test';
import { loadConfig } from '../src/config.js';
import { fundingProblems } from '../src/free-plan.js';
import { AgeCheckError, pkceChallenge, SignicatAgeChecker } from '../src/gateways/age-check.js';
import { bornYearsAgo, harness, HOUR, INTERNAL, STAFF } from './helpers.js';

type H = ReturnType<typeof harness>;
const me = async (h: H, auth: Record<string, string>) => (await h.app.inject({ method: 'GET', url: '/v1/me', headers: auth })).json();
const startCheck = (h: H, auth: Record<string, string>) => h.app.inject({ method: 'POST', url: '/v1/me/age-check', headers: auth });

// ------------------------------------------------------------------ Signicat

const DOMAIN = 'bolt.sandbox.signicat.com';
const ISSUER = `https://${DOMAIN}/auth/open`;
const CLIENT_ID = 'sandbox-bolt-123';
const CLIENT_SECRET = 'client-secret';

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
function jwt(key: KeyObject, claims: Record<string, unknown>, header: Record<string, unknown> = { alg: 'RS256', kid: 'k1', typ: 'JWT' }) {
  const signed = `${b64(header)}.${b64(claims)}`;
  return `${signed}.${sign('sha256', Buffer.from(signed), key).toString('base64url')}`;
}

/**
 * Signicat's OIDC endpoints as its documentation describes them: discovery, JWKS, token (Basic client auth, PKCE)
 * and UserInfo. Each code is issued for one nonce and verifier; `tamper` changes what comes back.
 */
function signicat(now: () => Date) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  const codes = new Map<string, { nonce: string; challenge: string; userinfo: Record<string, unknown> }>();
  const calls: { url: string; init?: RequestInit }[] = [];
  const tamper: { idToken?: Record<string, unknown>; header?: Record<string, unknown>; signWith?: KeyObject; userinfoSub?: string; discovery?: Record<string, unknown> } = {};
  let next = 0;

  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    if (url === `${ISSUER}/.well-known/openid-configuration`) {
      return json({
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/connect/authorize`,
        token_endpoint: `${ISSUER}/connect/token`,
        userinfo_endpoint: `${ISSUER}/connect/userinfo`,
        jwks_uri: `${ISSUER}/.well-known/openid-configuration/jwks`,
        ...tamper.discovery,
      });
    }
    if (url === `${ISSUER}/.well-known/openid-configuration/jwks`) {
      return json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' }] });
    }
    if (url === `${ISSUER}/connect/token`) {
      const body = new URLSearchParams(String(init?.body));
      const basic = Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64');
      const c = codes.get(body.get('code') ?? '');
      if ((init?.headers as Record<string, string>).authorization !== `Basic ${basic}`) return json({ error: 'invalid_client' }, 401);
      if (!c || body.get('grant_type') !== 'authorization_code' || pkceChallenge(body.get('code_verifier') ?? '') !== c.challenge) {
        return json({ error: 'invalid_grant' }, 400);
      }
      codes.delete(body.get('code')!);
      const t = Math.floor(now().getTime() / 1000);
      const claims = { iss: ISSUER, aud: CLIENT_ID, iat: t, nbf: t, exp: t + 600, nonce: c.nonce, sub: c.userinfo.sub, idp: 'idin', sandbox: true, ...tamper.idToken };
      return json({ access_token: `at-${body.get('code')}`, token_type: 'Bearer', id_token: jwt(tamper.signWith ?? privateKey, claims, tamper.header) });
    }
    if (url === `${ISSUER}/connect/userinfo`) {
      const at = (init?.headers as Record<string, string>).authorization ?? '';
      const info = [...issued.entries()].find(([code]) => at === `Bearer at-${code}`)?.[1];
      return info ? json({ ...info, ...(tamper.userinfoSub ? { sub: tamper.userinfoSub } : {}) }) : json({ error: 'invalid_token' }, 401);
    }
    return json({ error: 'not_found' }, 404);
  }) as typeof fetch;
  const issued = new Map<string, Record<string, unknown>>();

  return {
    fetchImpl,
    calls,
    tamper,
    otherKey: other,
    /** The bank answered: a code for this check, as Signicat would put it on the redirect. */
    answer(authorizeUrl: string, verifier: string, userinfo: Record<string, unknown>) {
      const q = new URL(authorizeUrl).searchParams;
      const code = `code-${++next}`;
      codes.set(code, { nonce: q.get('nonce')!, challenge: pkceChallenge(verifier), userinfo });
      issued.set(code, userinfo);
      return code;
    },
  };
}

function checker(opts: { production?: boolean; idp?: 'idin' | 'itsme'; now?: () => Date } = {}) {
  const now = opts.now ?? (() => new Date('2026-11-11T10:00:00Z'));
  const mock = signicat(now);
  const c = new SignicatAgeChecker({
    domain: DOMAIN,
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    idp: opts.idp ?? 'idin',
    production: opts.production ?? false,
    fetchImpl: mock.fetchImpl,
    now,
  });
  return { c, mock };
}

const REDIRECT = 'https://bolt.example/v1/age-check/callback';
async function run(c: SignicatAgeChecker, mock: ReturnType<typeof signicat>, purpose: 'member' | 'parent', userinfo: Record<string, unknown>) {
  const verifier = 'verifier-'.padEnd(50, 'x');
  const url = await c.authorizeUrl({ purpose, state: 'st', nonce: 'nonce-1', codeChallenge: pkceChallenge(verifier), redirectUri: REDIRECT });
  const code = mock.answer(url, verifier, userinfo);
  return c.redeem({ purpose, code, codeVerifier: verifier, nonce: 'nonce-1', redirectUri: REDIRECT });
}

describe('bank check of age through Signicat (iDIN, becoming itsme)', () => {
  it('asks members and parents only for their date of birth', async () => {
    const { c } = checker();
    const member = new URL(await c.authorizeUrl({ purpose: 'member', state: 's1', nonce: 'n1', codeChallenge: 'ch', redirectUri: REDIRECT }));
    assert.equal(`${member.origin}${member.pathname}`, `${ISSUER}/connect/authorize`);
    assert.deepEqual(Object.fromEntries(member.searchParams), {
      client_id: CLIENT_ID,
      response_type: 'code',
      redirect_uri: REDIRECT,
      scope: 'openid date-of-birth',
      state: 's1',
      nonce: 'n1',
      acr_values: 'idp:idin',
      prompt: 'login',
      code_challenge: 'ch',
      code_challenge_method: 'S256',
    });
    const parent = new URL(await c.authorizeUrl({ purpose: 'parent', state: 's2', nonce: 'n2', codeChallenge: 'ch', redirectUri: REDIRECT }));
    // iDIN's age-only scope (eighteen-or-older) can't show 25 or over: parents give their date of birth too.
    assert.equal(parent.searchParams.get('scope'), 'openid date-of-birth');
    // itsme gives the date of birth with the name; BOLT reads only the date.
    const itsme = checker({ idp: 'itsme' }).c;
    const viaItsme = new URL(await itsme.authorizeUrl({ purpose: 'parent', state: 's3', nonce: 'n3', codeChallenge: 'ch', redirectUri: REDIRECT }));
    assert.deepEqual([viaItsme.searchParams.get('scope'), viaItsme.searchParams.get('acr_values')], ['openid profile', 'idp:itsme']);
  });

  it('checks the signed ID token and returns only the age and a pseudonymous subject', async () => {
    const { c, mock } = checker();
    assert.deepEqual(await run(c, mock, 'member', { sub: 'abc=', birthdate: '2009-03-14', name: 'VJ de Vries', idp_issuer: 'idin' }), {
      subject: 'idin:abc=',
      birthDate: '2009-03-14',
    });
    assert.deepEqual(await run(c, mock, 'parent', { sub: 'xyz=', birthdate: '1980-01-02', idp_issuer: 'idin' }), { subject: 'idin:xyz=', birthDate: '1980-01-02' });
    // The code went with the PKCE verifier and the client's credentials, never in the URL.
    const token = mock.calls.find((x) => x.url.endsWith('/connect/token'))!;
    assert.match(String(token.init?.body), /code_verifier=verifier-/);
    assert.equal(token.url, `${ISSUER}/connect/token`);
  });

  it('refuses tokens that are forged, for someone else, replayed, expired or from the sandbox in production', async () => {
    const cases: [string, (m: ReturnType<typeof signicat>) => void, { production?: boolean }?][] = [
      ['bad ID token signature', (m) => (m.tamper.signWith = m.otherKey)],
      ['ID token for another client', (m) => (m.tamper.idToken = { aud: 'someone-else' })],
      ['ID token from another issuer', (m) => (m.tamper.idToken = { iss: 'https://evil.example/auth/open' })],
      ['ID token for another check', (m) => (m.tamper.idToken = { nonce: 'replayed' })],
      ['expired ID token', (m) => (m.tamper.idToken = { exp: Math.floor(Date.parse('2026-11-11T09:00:00Z') / 1000) })],
      ['ID token from another identity provider', (m) => (m.tamper.idToken = { idp: 'eudi-wallet' })],
      ['bad ID token signature', (m) => (m.tamper.header = { alg: 'none', kid: 'k1' })],
      ['bad ID token signature', (m) => (m.tamper.header = { alg: 'HS256', kid: 'k1' })],
      ['userinfo is for another subject', (m) => (m.tamper.userinfoSub = 'someone-else')],
      ['sandbox ID token in production', () => undefined, { production: true }],
      ['discovery: bad token_endpoint', (m) => (m.tamper.discovery = { token_endpoint: 'https://evil.example/token' })],
    ];
    for (const [message, tamper, opts] of cases) {
      const { c, mock } = checker(opts);
      tamper(mock);
      await assert.rejects(run(c, mock, 'member', { sub: 'abc=', birthdate: '2009-03-14' }), (err: Error) => err instanceof AgeCheckError && err.message === message, message);
    }
    // A member check without a date of birth proves nothing.
    const { c, mock } = checker();
    await assert.rejects(run(c, mock, 'member', { sub: 'abc=' }), /no date of birth/);
    // A code is good once, and only with its own verifier.
    const verifier = 'v'.repeat(43);
    const url = await c.authorizeUrl({ purpose: 'member', state: 's', nonce: 'n', codeChallenge: pkceChallenge(verifier), redirectUri: REDIRECT });
    const code = mock.answer(url, verifier, { sub: 'a', birthdate: '2000-01-01' });
    await assert.rejects(c.redeem({ purpose: 'member', code, codeVerifier: 'w'.repeat(43), nonce: 'n', redirectUri: REDIRECT }), /invalid_grant/);
  });
});

// --------------------------------------------------------------------- flows

describe('from 16: the member proves their own age with their bank', () => {
  it('comes after the payment, and the bank’s date of birth replaces the typed one', async () => {
    const h = harness();
    const m = await h.signup(25);
    assert.equal((await startCheck(h, m.auth)).json().error, 'esim_not_paid', 'the eSIM fee pays for the check');
    await h.payOrder(m.auth);
    assert.deepEqual((await me(h, m.auth)).esim.state, 'age_check');

    // They typed 25; the bank says 17. From now on BOLT treats them as 17.
    const page = await h.checkAge(m.auth, bornYearsAgo(17));
    assert.equal(page.statusCode, 200);
    assert.match(page.body, /Your age is checked/);
    assert.match(String(page.headers['content-security-policy']), /default-src 'none'/);
    assert.equal(page.headers['cache-control'], 'no-store');
    const status = await me(h, m.auth);
    assert.deepEqual([status.esim.state, status.isMinor, status.adAge, status.ageCheck.state], ['ready', true, 'teen', 'done']);
    const exported = (await h.app.inject({ method: 'GET', url: '/v1/me/export', headers: m.auth })).json();
    assert.equal(exported.member.birthDate, bornYearsAgo(17));
    assert.ok(exported.member.ageCheckedAt);
    // What it cost is in the free plan's books, paid from the eSIM fee.
    const report = (await h.app.inject({ method: 'GET', url: '/admin/api/free-plan', headers: STAFF })).json();
    assert.deepEqual([report.costCents.ageChecks, report.units.ageChecks], [50, 1]);
    // Nothing about the bank login in the event log.
    const events = JSON.stringify(h.db.prepare('SELECT type, detail FROM events WHERE member_id = ?').all(m.memberId));
    assert.ok(!events.includes(bornYearsAgo(17)) && !events.includes('test:'), events);
  });

  it('turns to a parent when the bank shows the member is under 16, without paying twice', async () => {
    const h = harness();
    const m = await h.signup(18);
    await h.payOrder(m.auth);
    const page = await h.checkAge(m.auth, bornYearsAgo(14));
    assert.match(page.body, /under 16/);
    let status = await me(h, m.auth);
    assert.deepEqual([status.parentConsent, status.ageCheck.state, h.network.provisioned.size], ['needed', 'parent', 0]);

    const link = (await h.app.inject({ method: 'POST', url: '/v1/me/parent-link', headers: m.auth })).json();
    const parent = { authorization: `Bearer ${new URL(link.url).hash.slice(1)}` };
    assert.equal((await h.app.inject({ method: 'GET', url: '/v1/parent', headers: parent })).json().paid, true);
    const step = (await h.app.inject({ method: 'POST', url: '/v1/parent/consent', headers: parent, payload: { childBirthDate: bornYearsAgo(14) } })).json();
    assert.equal(step.checkoutUrl, null, 'already paid');
    assert.equal((await h.bankCheck(step.ageCheckUrl, { birthDate: bornYearsAgo(45), person: 'dad' })).headers.location, '/parent?check=ok');
    status = await me(h, m.auth);
    assert.deepEqual([status.parentConsent, status.esim.state, status.adAge], ['given', 'ready', 'child']);
    assert.equal(h.payments.oneOffs.length, 1);
  });

  it('refunds and stops a member the bank shows is younger than BOLT’s minimum age', async () => {
    const h = harness();
    const m = await h.signup(16);
    const { orderId } = await h.payOrder(m.auth);
    assert.match((await h.checkAge(m.auth, bornYearsAgo(11))).body, /too young/);
    assert.equal((await me(h, m.auth)).esim.state, 'too_young');
    assert.equal((h.db.prepare('SELECT status FROM esim_orders WHERE id = ?').get(orderId) as { status: string }).status, 'refund_due');
    assert.equal(h.network.provisioned.size, 0);
    assert.deepEqual(
      (await h.app.inject({ method: 'GET', url: '/admin/api/refunds', headers: STAFF })).json().map((r: { id: string }) => r.id),
      [orderId],
    );
  });

  it('lets one bank login verify one account, and frees it when that account is deleted', async () => {
    const h = harness();
    const a = await h.signup(30);
    const b = await h.signup(15);
    await h.payOrder(a.auth);
    await h.checkAge(a.auth, bornYearsAgo(30), 'sam');
    // Someone else's teen account can't be made adult with Sam's bank.
    const teen = await h.signup(19);
    await h.payOrder(teen.auth);
    assert.match((await h.checkAge(teen.auth, bornYearsAgo(30), 'sam')).body, /already checked another BOLT account/);
    assert.equal((await me(h, teen.auth)).esim.state, 'age_check');
    // Nor can a parent's bank login verify the child it agreed for, later on.
    await h.parentAgrees(b.auth, { person: 'pat' });
    h.clock.advance(400 * 24 * HOUR); // b turns 16
    assert.equal((await me(h, b.auth)).ageCheck.state, 'done', 'the parent confirmed their age');

    await h.app.inject({ method: 'DELETE', url: '/v1/me', headers: a.auth, payload: { confirm: 'DELETE' } });
    assert.match((await h.checkAge(teen.auth, bornYearsAgo(19), 'sam')).body, /Your age is checked/);
  });

  it('runs each check once: a replayed, unknown, cancelled or late answer changes nothing', async () => {
    const h = harness();
    const m = await h.signup(20);
    await h.payOrder(m.auth);
    const callback = (q: string) => h.app.inject({ method: 'GET', url: `/v1/age-check/callback?${q}` });

    assert.match((await callback('state=nonsense&code=x')).body, /already done, or unknown/);
    // Cancelled at the bank: counts as a try (it was paid for), nothing else happens.
    const first = new URL((await startCheck(h, m.auth)).json().url).searchParams.get('state')!;
    assert.match((await callback(`state=${first}&error=access_denied`)).body, /stopped/);
    // Too slow: a check can be finished for 30 minutes.
    const slow = (await startCheck(h, m.auth)).json().url;
    h.clock.advance(31 * 60_000);
    assert.match((await h.bankCheck(slow, { birthDate: bornYearsAgo(20) })).body, /took too long/);
    assert.equal((await me(h, m.auth)).ageCheck.triesLeft, 1);

    // The last try works; the same answer replayed does nothing.
    const url = (await startCheck(h, m.auth)).json().url;
    const state = new URL(url).searchParams.get('state')!;
    const back = new URL(h.ageChecker.answer(state, { birthDate: bornYearsAgo(20) }, h.bolt.ageCheckRedirectUri));
    assert.match((await callback(back.search.slice(1))).body, /Your age is checked/);
    assert.match((await callback(back.search.slice(1))).body, /already done, or unknown/);
    // And then no more: each check costs money.
    const over = await startCheck(h, m.auth);
    assert.equal(over.json().error, 'no_age_check_needed');
  });

  it('stops after the tries the eSIM fee pays for', async () => {
    const h = harness();
    const m = await h.signup(20);
    await h.payOrder(m.auth);
    for (let i = 0; i < 3; i++) assert.equal((await startCheck(h, m.auth)).statusCode, 201);
    const over = await startCheck(h, m.auth);
    assert.deepEqual([over.statusCode, over.json().error], [429, 'age_check_limit']);
    assert.deepEqual((await me(h, m.auth)).ageCheck, { state: 'needed', triesLeft: 0 });
  });

  it('can’t use the code from someone else’s check', async () => {
    const h = harness();
    const a = await h.signup(20);
    const b = await h.signup(20);
    await h.payOrder(a.auth);
    await h.payOrder(b.auth);
    const urlA = (await startCheck(h, a.auth)).json().url;
    const urlB = (await startCheck(h, b.auth)).json().url;
    const codeA = new URL(h.ageChecker.answer(new URL(urlA).searchParams.get('state')!, { birthDate: bornYearsAgo(40) }, h.bolt.ageCheckRedirectUri)).searchParams.get('code');
    const stateB = new URL(urlB).searchParams.get('state');
    const res = await h.app.inject({ method: 'GET', url: `/v1/age-check/callback?state=${stateB}&code=${codeA}` });
    assert.match(res.body, /The check didn/);
    assert.equal((await me(h, b.auth)).ageCheck.state, 'needed');
  });
});

describe('the test stand-in for the bank', () => {
  it('says on its page that it is a test, and allows no scripts', async () => {
    const h = harness();
    const m = await h.signup(20);
    await h.payOrder(m.auth);
    const url = new URL((await startCheck(h, m.auth)).json().url);
    const page = await h.app.inject({ method: 'GET', url: `${url.pathname}${url.search}`, headers: { 'accept-language': 'nl-NL' } });
    assert.match(page.body, /TEST\. Dit is geen echte controle/);
    assert.ok(!page.body.includes('<script'));
    assert.match(String(page.headers['content-security-policy']), /form-action 'self'/);
  });
});

describe('who pays for the checks', () => {
  it('makes the eSIM fee pay for every check a member may start', () => {
    assert.deepEqual(fundingProblems(loadConfig({})), []);
    assert.match(fundingProblems(loadConfig({ AGE_CHECK_COST_CENTS: '120' })).join(), /3 bank checks of age \(360\)/);
    assert.throws(() => loadConfig({ SIGNICAT_DOMAIN: DOMAIN }), /together/);
    assert.throws(() => loadConfig({ AGE_CHECK_MAX_TRIES: '0' }), /between 1 and 10/);
    assert.equal(loadConfig({ SIGNICAT_DOMAIN: DOMAIN, SIGNICAT_CLIENT_ID: 'id', SIGNICAT_CLIENT_SECRET: 's' }).signicat?.idp, 'idin');
  });

  it('records the paying parent’s link even if consent waits for their bank', async () => {
    const h = harness();
    const kid = await h.signup(13);
    const link = (await h.app.inject({ method: 'POST', url: '/v1/me/parent-link', headers: kid.auth })).json();
    const parent = { authorization: `Bearer ${new URL(link.url).hash.slice(1)}` };
    await h.app.inject({ method: 'POST', url: '/v1/parent/consent', headers: parent, payload: { childBirthDate: bornYearsAgo(13) } });
    const orderId = h.payments.oneOffs.at(-1)!.orderId;
    await h.app.inject({ method: 'POST', url: '/internal/order-events', headers: INTERNAL, payload: { eventId: 'p', orderId, type: 'order.paid' } });
    // Two weeks later the link still works to finish (it was renewed when they paid).
    h.clock.advance(13 * 24 * HOUR);
    const page = (await h.app.inject({ method: 'GET', url: '/v1/parent', headers: parent })).json();
    assert.deepEqual([page.paid, page.consentGiven], [true, false]);
  });
});

describe('parents: the child\'s age, the parent\'s age, and parents of many', () => {
  it('lets the child decide when the parent says they are 16 or over: then the child checks with their own bank', async () => {
    const h = harness();
    const kid = await h.signup(15);
    const link = (await h.app.inject({ method: 'POST', url: '/v1/me/parent-link', headers: kid.auth })).json();
    const parent = { authorization: `Bearer ${new URL(link.url).hash.slice(1)}` };
    const res = (await h.app.inject({ method: 'POST', url: '/v1/parent/consent', headers: parent, payload: { childBirthDate: bornYearsAgo(16) } })).json();
    assert.deepEqual(res, { checkoutUrl: null, ageCheckUrl: null, childDecides: true });
    assert.equal(h.payments.oneOffs.length, 0, 'nothing to pay for the parent');
    const status = await me(h, kid.auth);
    assert.deepEqual([status.parentConsent, status.ageCheck.state], [null, 'needed']);
    // The child pays and proves their age with their own bank, like anyone of 16 or over.
    await h.payOrder(kid.auth);
    await h.checkAge(kid.auth, bornYearsAgo(16));
    assert.equal((await me(h, kid.auth)).esim.state, 'ready');
  });

  it('flags a parent who agreed for more than 10 children, for staff to look at', async () => {
    const h = harness();
    const kids = [];
    for (let i = 0; i < 10; i++) {
      const kid = await h.signup(14);
      await h.parentAgrees(kid.auth, { person: 'busy' });
      kids.push(kid.memberId);
    }
    const flags = async () => (await h.app.inject({ method: 'GET', url: '/admin/api/parent-flags', headers: STAFF })).json();
    assert.deepEqual(await flags(), [], 'ten is allowed');

    const eleventh = await h.signup(13);
    await h.parentAgrees(eleventh.auth, { person: 'busy' });
    assert.equal((await me(h, eleventh.auth)).parentConsent, 'given', 'consent still counts: staff look at it');
    let list = await flags();
    assert.equal(list.length, 1);
    assert.deepEqual([list[0].children, list[0].reviewedAt, list[0].memberIds.length], [11, null, 11]);
    assert.ok(list[0].memberIds.includes(eleventh.memberId));
    assert.match(list[0].ref, /^[A-Za-z0-9_-]{12}$/, 'a code for the bank login, never a name');
    assert.equal((await h.app.inject({ method: 'GET', url: '/admin/api/dashboard', headers: STAFF })).json().parentFlags, 1);

    // Looked at; a twelfth child flags the parent again.
    const reviewed = await h.app.inject({ method: 'POST', url: `/admin/api/parent-flags/${list[0].ref}/reviewed`, headers: STAFF });
    assert.equal(reviewed.json()[0].reviewedBy, 'Test Staff');
    assert.equal((await h.app.inject({ method: 'GET', url: '/admin/api/dashboard', headers: STAFF })).json().parentFlags, 0);
    const twelfth = await h.signup(15);
    await h.parentAgrees(twelfth.auth, { person: 'busy' });
    list = await flags();
    assert.deepEqual([list[0].children, list[0].reviewedAt], [12, null]);
    // Another parent with two children isn't flagged.
    for (let i = 0; i < 2; i++) await h.parentAgrees((await h.signup(14)).auth, { person: 'calm' });
    assert.equal((await flags()).length, 1);
    // Who looked is in the audit log.
    const audit = (await h.app.inject({ method: 'GET', url: '/admin/api/audit', headers: STAFF })).json();
    assert.ok(audit.some((e: { action: string }) => e.action === 'parent_flag.reviewed'));

    // Nothing about the parent stays once it no longer holds: two children's accounts deleted leaves 10, and the flag goes.
    for (const auth of [eleventh.auth, twelfth.auth]) {
      assert.equal((await h.app.inject({ method: 'DELETE', url: '/v1/me', headers: auth, payload: { confirm: 'DELETE' } })).statusCode, 200);
    }
    assert.deepEqual(await flags(), []);
    assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM parent_flags').get()!.n, 0);
  });

  it('never lets the age limit for parents go below 18', () => {
    assert.equal(loadConfig({}).parentMinAge, 25);
    assert.throws(() => loadConfig({ PARENT_MIN_AGE: '16' }), /below 18/);
  });
});

describe('the test stand-in for the payment provider', () => {
  it('charges the real price on a page marked as a test, and continues like a real payment', async () => {
    const h = harness({}, { testPayments: true });
    const m = await h.signup(20);
    const order = (await h.app.inject({ method: 'POST', url: '/v1/me/esim-order', headers: m.auth })).json();
    const checkout = new URL(order.checkoutUrl);
    assert.equal(`${checkout.origin}${checkout.pathname}`, `${h.config.publicBaseUrl}/pay/test`);
    const page = await h.app.inject({ method: 'GET', url: `${checkout.pathname}${checkout.search}`, headers: { 'accept-language': 'nl' } });
    assert.match(page.body, /TEST\. Dit is geen echte betaling/);
    assert.match(page.body, /€5/);
    assert.ok(!page.body.includes('<script'));

    const t = checkout.searchParams.get('t');
    const paid = await h.app.inject({ method: 'GET', url: `/pay/test/answer?t=${t}&result=paid` });
    assert.match(paid.body, /Paid \(test\)/);
    assert.equal((await me(h, m.auth)).esim.state, 'age_check');
    // A link pays once.
    assert.match((await h.app.inject({ method: 'GET', url: `/pay/test/answer?t=${t}&result=paid` })).body, /Cancelled/);
    assert.equal(h.payments.oneOffs.length, 1);

    // A parent goes back to the parent page for the next step.
    const kid = await h.signup(14);
    const link = (await h.app.inject({ method: 'POST', url: '/v1/me/parent-link', headers: kid.auth })).json();
    const parent = { authorization: `Bearer ${new URL(link.url).hash.slice(1)}` };
    const step = (await h.app.inject({ method: 'POST', url: '/v1/parent/consent', headers: parent, payload: { childBirthDate: bornYearsAgo(14) } })).json();
    const pt = new URL(step.checkoutUrl).searchParams.get('t');
    const back = await h.app.inject({ method: 'GET', url: `/pay/test/answer?t=${pt}&result=paid` });
    assert.equal(back.headers.location, `${h.config.publicBaseUrl}/parent?paid=1`);
    assert.equal((await h.app.inject({ method: 'GET', url: '/v1/parent', headers: parent })).json().paid, true);
  });

  it('is only there when the server runs without a payment provider', async () => {
    const h = harness();
    assert.equal((await h.app.inject({ method: 'GET', url: '/pay/test?t=x' })).statusCode, 404);
  });
});
