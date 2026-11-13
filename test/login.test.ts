import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { newRecoveryCode, normalizeRecoveryCode } from '../src/access.js';
import { loadConfig } from '../src/config.js';
import { noticeText } from '../src/core/messages.js';
import { harness, HOUR } from './helpers.js';
import { PasskeyDevice } from './passkey-device.js';

type H = ReturnType<typeof harness>;
const me = (h: H, token: string) => h.app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${token}` } });

async function addPasskey(h: H, auth: Record<string, string>, device: PasskeyDevice) {
  const { challengeId, options } = (await h.app.inject({ method: 'POST', url: '/v1/me/passkeys/options', headers: auth })).json();
  return h.app.inject({ method: 'POST', url: '/v1/me/passkeys', headers: auth, payload: { challengeId, response: device.create(options) } });
}

async function passkeyLogin(h: H, device: PasskeyDevice) {
  const { challengeId, options } = (await h.app.inject({ method: 'POST', url: '/v1/login/passkey/options' })).json();
  return h.app.inject({ method: 'POST', url: '/v1/login/passkey', payload: { challengeId, response: device.get(options) } });
}

describe('logging in without texts', () => {
  it('gives a recovery code once at sign-up, which logs in on a new phone and is then replaced', async () => {
    const h = harness();
    const m = await h.join(20);
    assert.match(m.recoveryCode, /^[0-9A-HJKMNP-TV-Z]{5}(-[0-9A-HJKMNP-TV-Z]{5}){3}$/);
    // Only its hash is kept.
    assert.ok(!JSON.stringify(h.db.prepare('SELECT * FROM members').all()).includes(m.recoveryCode));

    // Typed loosely on the new phone: lower case, spaces, an O for a 0.
    const typed = m.recoveryCode.toLowerCase().replace(/-/g, ' ').replace(/0/g, 'o');
    const res = await h.app.inject({ method: 'POST', url: '/v1/login/recovery-code', payload: { code: typed } });
    assert.equal(res.statusCode, 200, res.body);
    const login = res.json();
    assert.equal(login.memberId, m.memberId);
    assert.notEqual(login.recoveryCode, m.recoveryCode, 'a fresh code to keep');

    // The old phone is logged out, and told.
    assert.equal((await me(h, m.token)).statusCode, 401);
    assert.equal((await me(h, login.token)).statusCode, 200);
    assert.deepEqual(h.push.sent.at(-1), { token: m.pushToken, ...noticeText({ kind: 'loggedInElsewhere' }, 'en') });
    assert.equal(login.status.notifications, false, 'the new phone registers its own notifications');

    // The used code no longer works; the new one does.
    assert.equal((await h.app.inject({ method: 'POST', url: '/v1/login/recovery-code', payload: { code: m.recoveryCode } })).json().error, 'bad_recovery_code');
    assert.equal((await h.app.inject({ method: 'POST', url: '/v1/login/recovery-code', payload: { code: login.recoveryCode } })).statusCode, 200);
  });

  it('can make a new recovery code, which stops the old one', async () => {
    const h = harness();
    const m = await h.join(20);
    const fresh = (await h.app.inject({ method: 'POST', url: '/v1/me/recovery-code', headers: m.auth })).json().recoveryCode;
    assert.equal((await h.app.inject({ method: 'POST', url: '/v1/login/recovery-code', payload: { code: m.recoveryCode } })).statusCode, 400);
    assert.equal((await h.app.inject({ method: 'POST', url: '/v1/login/recovery-code', payload: { code: fresh } })).statusCode, 200);
  });

  it('logs in with a passkey on a new phone, logging the old one out', async () => {
    const h = harness();
    const m = await h.join(20);
    const device = new PasskeyDevice();
    const added = await addPasskey(h, m.auth, device);
    assert.equal(added.statusCode, 201, added.body);
    assert.equal(added.json().status.passkeys, 1);
    // BOLT keeps the public key and a counter, never anything the phone could be found by.
    const stored = h.db.prepare('SELECT * FROM passkeys').all() as Record<string, unknown>[];
    assert.deepEqual(Object.keys(stored[0]!).sort(), ['counter', 'created_at', 'id', 'last_used_at', 'member_id', 'public_key', 'transports']);

    const res = await passkeyLogin(h, device);
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().memberId, m.memberId);
    assert.equal((await me(h, m.token)).statusCode, 401);
    assert.equal((await me(h, res.json().token)).statusCode, 200);

    // Each use moves the counter on, so a copied passkey would show up.
    assert.equal((h.db.prepare('SELECT counter FROM passkeys').get() as { counter: number }).counter, 1);
    assert.equal((await passkeyLogin(h, device)).statusCode, 200);
    assert.equal((h.db.prepare('SELECT counter FROM passkeys').get() as { counter: number }).counter, 2);
  });

  it('refuses replayed, expired, borrowed and unknown passkey answers', async () => {
    const h = harness();
    const m = await h.join(20);
    const device = new PasskeyDevice();
    await addPasskey(h, m.auth, device);

    // A challenge works once.
    const { challengeId, options } = (await h.app.inject({ method: 'POST', url: '/v1/login/passkey/options' })).json();
    const answer = device.get(options);
    assert.equal((await h.app.inject({ method: 'POST', url: '/v1/login/passkey', payload: { challengeId, response: answer } })).statusCode, 200);
    assert.equal((await h.app.inject({ method: 'POST', url: '/v1/login/passkey', payload: { challengeId, response: answer } })).json().error, 'bad_challenge');

    // ...for five minutes.
    const late = (await h.app.inject({ method: 'POST', url: '/v1/login/passkey/options' })).json();
    h.clock.advance(6 * 60_000);
    assert.equal((await h.app.inject({ method: 'POST', url: '/v1/login/passkey', payload: { challengeId: late.challengeId, response: device.get(late.options) } })).json().error, 'challenge_expired');

    // A signature made for another site is no good here.
    const phishing = new PasskeyDevice('https://bolt-login.example.invalid');
    const auth2 = { authorization: `Bearer ${(await h.app.inject({ method: 'POST', url: '/v1/login/recovery-code', payload: { code: m.recoveryCode } })).json().token}` };
    const fromPhishing = await addPasskey(h, auth2, phishing);
    assert.equal(fromPhishing.json().error, 'passkey_rejected');

    // A passkey BOLT never saw.
    const stranger = new PasskeyDevice();
    stranger.create((await h.app.inject({ method: 'POST', url: '/v1/me/passkeys/options', headers: auth2 })).json().options);
    assert.equal((await passkeyLogin(h, stranger)).json().error, 'unknown_passkey');
  });

  it('turns notifications on and off for this phone, and only takes real push tokens', async () => {
    const h = harness();
    const m = await h.join(20);
    const put = (token: unknown) => h.app.inject({ method: 'PUT', url: '/v1/me/push-token', headers: m.auth, payload: { token } });
    assert.equal((await put('not a token')).statusCode, 400);
    assert.equal((await put(null)).json().notifications, false);
    assert.equal((await put('ExponentPushToken[abcdefghijklmnop]')).json().notifications, true);
    // The token says which phone this is: it's sealed like other personal data.
    assert.ok(!JSON.stringify(h.db.prepare('SELECT * FROM members').all()).includes('abcdefghijklmnop'));
  });

  it('limits login tries per sender', async () => {
    const h = harness();
    let last = 0;
    for (let i = 0; i < 31; i++) {
      last = (await h.app.inject({ method: 'POST', url: '/v1/login/recovery-code', payload: { code: 'AAAAA-AAAAA-AAAAA-AAAAA' }, remoteAddress: '10.1.1.1' })).statusCode;
    }
    assert.equal(last, 429);
    h.clock.advance(HOUR);
  });
});

describe('passkey domain', () => {
  it('serves which apps may use the passkeys, and accepts answers from the Android app by its certificate', async () => {
    const h = harness({
      iosAppIds: ['TEAMID1234.example.boltmobile.app'],
      androidPackage: 'example.boltmobile.app',
      androidCertSha256: ['AB:CD:EF'],
    });
    const apple = (await h.app.inject({ method: 'GET', url: '/.well-known/apple-app-site-association' })).json();
    assert.deepEqual(apple, { webcredentials: { apps: ['TEAMID1234.example.boltmobile.app'] } });
    const android = (await h.app.inject({ method: 'GET', url: '/.well-known/assetlinks.json' })).json();
    assert.equal(android[0].target.package_name, 'example.boltmobile.app');
    assert.ok(android[0].relation.includes('delegate_permission/common.get_login_creds'));
    assert.equal((await harness().app.inject({ method: 'GET', url: '/.well-known/assetlinks.json' })).statusCode, 404, 'nothing until configured');

    const config = loadConfig({ PASSKEY_RP_ID: 'boltmobile.example', ANDROID_CERT_SHA256: 'AB:CD:EF' });
    assert.deepEqual(config.passkeyOrigins, ['https://boltmobile.example', 'android:apk-key-hash:q83v']);
  });
});

describe('recovery codes', () => {
  it('have 100 random bits and read back forgivingly', () => {
    const codes = new Set(Array.from({ length: 200 }, () => newRecoveryCode()));
    assert.equal(codes.size, 200);
    assert.equal(normalizeRecoveryCode('abcde-fghij-k0lo1'), 'ABCDEFGH1JK0101');
  });
});
