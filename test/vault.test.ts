import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';
import { Vault } from '../src/vault.js';
import { bornYearsAgo, harness } from './helpers.js';
import { PasskeyDevice } from './passkey-device.js';

const vault = new Vault({ encryption: randomBytes(32), index: randomBytes(32) });

describe('vault', () => {
  it('seals and opens, with a fresh nonce every time', () => {
    const a = vault.seal('push_token', 'ExponentPushToken[abc]');
    const b = vault.seal('push_token', 'ExponentPushToken[abc]');
    assert.notEqual(a, b);
    assert.match(a, /^v1\./);
    assert.equal(vault.open('push_token', a), 'ExponentPushToken[abc]');
    assert.equal(vault.seal('push_token', null), null);
  });

  it('refuses a changed ciphertext, or one moved to another column', () => {
    const sealed = vault.seal('birth_date', '2009-05-04');
    // Change the second-to-last character to a different one (always different, whatever it was).
    const i = sealed.length - 2;
    const flipped = sealed.slice(0, i) + (sealed[i] === 'A' ? 'B' : 'A') + sealed.slice(i + 1);
    assert.notEqual(flipped, sealed);
    assert.throws(() => vault.open('birth_date', flipped));
    assert.throws(() => vault.open('gender', sealed), 'bound to its column');
  });

  it('cannot be opened with other keys', () => {
    const other = new Vault({ encryption: randomBytes(32), index: randomBytes(32) });
    assert.throws(() => other.open('gender', vault.seal('gender', 'female')));
  });

  it('gives stable blind indexes that differ per column and per key', () => {
    assert.equal(vault.index('bank_identity', 'idin:abc'), vault.index('bank_identity', 'idin:abc'));
    assert.notEqual(vault.index('bank_identity', 'idin:abc'), vault.index('parent_bank_identity', 'idin:abc'));
    const other = new Vault({ encryption: randomBytes(32), index: randomBytes(32) });
    assert.notEqual(vault.index('bank_identity', 'idin:abc'), other.index('bank_identity', 'idin:abc'));
  });

  it('refuses short keys, or the same key for both jobs', () => {
    assert.throws(() => new Vault({ encryption: randomBytes(16), index: randomBytes(32) }));
    const k = randomBytes(32);
    assert.throws(() => new Vault({ encryption: k, index: Buffer.from(k) }));
  });
});

describe('personal data at rest', () => {
  it('appears nowhere in the database in readable form, after a member has used everything', async () => {
    const h = harness();
    const birthDate = bornYearsAgo(17);
    const m = await h.join(17);
    const device = new PasskeyDevice();
    const reg = (await h.app.inject({ method: 'POST', url: '/v1/me/passkeys/options', headers: m.auth })).json();
    await h.app.inject({ method: 'POST', url: '/v1/me/passkeys', headers: m.auth, payload: { challengeId: reg.challengeId, response: device.create(reg.options) } });
    const relogin = (await h.app.inject({ method: 'POST', url: '/v1/login/recovery-code', payload: { code: m.recoveryCode } })).json();
    const auth = { authorization: `Bearer ${relogin.token}` };
    const pushToken = 'ExponentPushToken[thisphoneonly123]';
    await h.app.inject({ method: 'PUT', url: '/v1/me/push-token', headers: auth, payload: { token: pushToken } });

    // Every value in every table, as text.
    const tables = (h.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);
    const everything = tables.map((t) => JSON.stringify(h.db.prepare(`SELECT * FROM ${t}`).all())).join('\n');

    const secrets = [m.esim.msisdn!, m.esim.msisdn!.slice(3), birthDate, m.esim.activationCode, m.recoveryCode, relogin.recoveryCode, 'thisphoneonly123', m.token, relogin.token];
    for (const secret of secrets) assert.ok(!everything.includes(secret), `found ${secret} in clear`);

    // ...while the member still sees their own data.
    const me = (await h.app.inject({ method: 'GET', url: '/v1/me', headers: auth })).json();
    assert.equal(me.boltNumber, undefined, 'the app gets no phone number');
    assert.equal(me.passkeys, 1);
    assert.equal(me.notifications, true);
  });
});
