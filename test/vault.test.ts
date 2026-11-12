import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';
import { Vault } from '../src/vault.js';
import { bornYearsAgo, harness } from './helpers.js';

const vault = new Vault({ encryption: randomBytes(32), index: randomBytes(32) });

describe('vault', () => {
  it('seals and opens, with a fresh nonce every time', () => {
    const a = vault.seal('msisdn', '+31612345678');
    const b = vault.seal('msisdn', '+31612345678');
    assert.notEqual(a, b);
    assert.match(a, /^v1\./);
    assert.equal(vault.open('msisdn', a), '+31612345678');
    assert.equal(vault.seal('msisdn', null), null);
  });

  it('refuses a changed ciphertext, or one moved to another column', () => {
    const sealed = vault.seal('birth_date', '2009-05-04');
    const flipped = sealed.slice(0, -2) + (sealed.endsWith('A') ? 'B' : 'A') + sealed.slice(-1);
    assert.throws(() => vault.open('birth_date', flipped));
    assert.throws(() => vault.open('msisdn', sealed), 'bound to its column');
  });

  it('cannot be opened with other keys', () => {
    const other = new Vault({ encryption: randomBytes(32), index: randomBytes(32) });
    assert.throws(() => other.open('gender', vault.seal('gender', 'female')));
  });

  it('gives stable blind indexes that differ per column and per key', () => {
    assert.equal(vault.index('msisdn', '+31612345678'), vault.index('msisdn', '+31612345678'));
    assert.notEqual(vault.index('msisdn', '+31612345678'), vault.index('recovery_phone', '+31612345678'));
    const other = new Vault({ encryption: randomBytes(32), index: randomBytes(32) });
    assert.notEqual(vault.index('msisdn', '+31612345678'), other.index('msisdn', '+31612345678'));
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
    await h.app.inject({ method: 'POST', url: '/v1/me/recovery-phone', headers: m.auth, payload: { phoneNumber: '06 55555555' } });
    const code = /(\d{6})/.exec(h.sms.sent.at(-1)!.text)![1]!;
    const challengeId = (h.db.prepare("SELECT id FROM challenges WHERE purpose = 'recovery_phone'").get() as { id: string }).id;
    await h.app.inject({ method: 'POST', url: '/v1/me/recovery-phone/verify', headers: m.auth, payload: { challengeId, code } });
    await h.app.inject({ method: 'POST', url: '/v1/login/start', payload: { boltNumber: m.esim.msisdn, via: 'recovery' } });
    await h.app.inject({ method: 'POST', url: '/v1/login/start', payload: { boltNumber: m.esim.msisdn, via: 'bolt' } });
    const loginCode = /(\d{6})/.exec(h.network.sms.at(-1)!.text)![1]!;

    // Every value in every table, as text.
    const tables = (h.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);
    const everything = tables.map((t) => JSON.stringify(h.db.prepare(`SELECT * FROM ${t}`).all())).join('\n');

    const secrets = [m.esim.msisdn, m.esim.msisdn.slice(3), '+31655555555', '655555555', birthDate, m.esim.activationCode, loginCode];
    for (const secret of secrets) assert.ok(!everything.includes(secret), `found ${secret} in clear`);

    // ...while the member still sees their own data.
    const me = (await h.app.inject({ method: 'GET', url: '/v1/me', headers: m.auth })).json();
    assert.equal(me.boltNumber, m.esim.msisdn);
    assert.equal(me.recoveryPhone, '+31655555555');
  });
});
