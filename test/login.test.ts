import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SMS } from '../src/core/messages.js';
import { normalizePhone } from '../src/core/phone.js';
import { harness, HOUR } from './helpers.js';

type H = ReturnType<typeof harness>;

const codeIn = (text: string | undefined) => {
  const m = /(\d{6})/.exec(text ?? '');
  if (!m?.[1]) throw new Error(`no code in: ${text}`);
  return m[1];
};

/** "+31610000001" → "06 10000001", the way a member would type it. */
const national = (e164: string) => `0${e164.slice(3, 4)} ${e164.slice(4)}`;

async function startLogin(h: H, boltNumber: string, via: 'bolt' | 'recovery' = 'bolt', lang: 'en' | 'nl' = 'en') {
  return h.app.inject({ method: 'POST', url: '/v1/login/start', payload: { boltNumber, via, lang } });
}

async function verify(h: H, challengeId: string, code: string) {
  return h.app.inject({ method: 'POST', url: '/v1/login/verify', payload: { challengeId, code } });
}

async function addRecovery(h: H, auth: Record<string, string>, phoneNumber: string) {
  const start = await h.app.inject({ method: 'POST', url: '/v1/me/recovery-phone', headers: auth, payload: { phoneNumber } });
  assert.equal(start.statusCode, 202, start.body);
  const code = codeIn(h.sms.sent.at(-1)?.text);
  return h.app.inject({ method: 'POST', url: '/v1/me/recovery-phone/verify', headers: auth, payload: { challengeId: start.json().challengeId, code } });
}

describe('phone numbers', () => {
  it('reads Dutch and international ways of writing a number', () => {
    assert.equal(normalizePhone('06 12345678'), '+31612345678');
    assert.equal(normalizePhone('06-1234 5678'), '+31612345678');
    assert.equal(normalizePhone('+31 (0)6 1234 5678'), '+31612345678');
    assert.equal(normalizePhone('0031612345678'), '+31612345678');
    assert.equal(normalizePhone('+44 7700 900123'), '+447700900123');
    assert.equal(normalizePhone('0612345'), null);
    assert.equal(normalizePhone('hello'), null);
  });
});

describe('logging in with a code', () => {
  it('texts a code to the BOLT SIM, and logging in logs the old phone out', async () => {
    const h = harness();
    const m = await h.join(17);
    const me = (await h.app.inject({ method: 'GET', url: '/v1/me', headers: m.auth })).json();
    assert.equal(me.boltNumber, m.esim.msisdn);

    const start = await startLogin(h, national(m.esim.msisdn));
    assert.equal(start.statusCode, 202);
    const sms = h.network.sms.at(-1);
    assert.equal(sms?.simId, m.esim.simId);
    assert.match(sms?.text ?? '', /Your login code is \d{6}/);

    const res = await verify(h, start.json().challengeId, codeIn(sms?.text));
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().memberId, m.memberId);
    const fresh = { authorization: `Bearer ${res.json().token}` };
    assert.equal((await h.app.inject({ method: 'GET', url: '/v1/me', headers: fresh })).statusCode, 200);
    assert.equal((await h.app.inject({ method: 'GET', url: '/v1/me', headers: m.auth })).statusCode, 401, 'the old phone is logged out');

    assert.equal((await verify(h, start.json().challengeId, codeIn(sms?.text))).json().error, 'bad_code', 'a code works once');
  });

  it('sends the text in Dutch when asked', async () => {
    const h = harness();
    const m = await h.join(20);
    await startLogin(h, m.esim.msisdn, 'bolt', 'nl');
    assert.match(h.network.sms.at(-1)?.text ?? '', /Je inlogcode is \d{6}/);
  });

  it('allows five tries per code, and codes expire after ten minutes', async () => {
    const h = harness();
    const m = await h.join(20);
    const a = (await startLogin(h, m.esim.msisdn)).json().challengeId;
    const code = codeIn(h.network.sms.at(-1)?.text);
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) assert.equal((await verify(h, a, wrong)).json().error, 'bad_code');
    assert.equal((await verify(h, a, code)).json().error, 'too_many_attempts');

    const b = (await startLogin(h, m.esim.msisdn)).json().challengeId;
    const code2 = codeIn(h.network.sms.at(-1)?.text);
    h.clock.advance(11 * 60_000);
    assert.equal((await verify(h, b, code2)).json().error, 'code_expired');
  });

  it('answers the same for numbers that are not BOLT members, and sends nothing', async () => {
    const h = harness();
    await h.join(20);
    const before = h.network.sms.length;
    const res = await startLogin(h, '06 99999999');
    assert.equal(res.statusCode, 202);
    assert.deepEqual(Object.keys(res.json()).sort(), ['challengeId', 'expiresInSec']);
    assert.equal(h.network.sms.length, before);
    assert.equal((await verify(h, res.json().challengeId, '123456')).json().error, 'bad_code');
  });

  it('limits codes to three per number per hour', async () => {
    const h = harness();
    const m = await h.join(20);
    for (let i = 0; i < 3; i++) assert.equal((await startLogin(h, m.esim.msisdn)).statusCode, 202);
    const limited = await startLogin(h, m.esim.msisdn);
    assert.equal(limited.statusCode, 429);
    assert.equal(limited.json().error, 'too_many_codes');
    h.clock.advance(HOUR + 1000);
    assert.equal((await startLogin(h, m.esim.msisdn)).statusCode, 202);
  });

  it('refuses something that is not a phone number', async () => {
    const h = harness();
    assert.equal((await startLogin(h, 'my number')).json().error, 'invalid_phone');
  });
});

describe('recovery number', () => {
  it('is checked with a code, announced on the BOLT SIM, and then receives login codes', async () => {
    const h = harness();
    const m = await h.join(17);

    const same = await h.app.inject({ method: 'POST', url: '/v1/me/recovery-phone', headers: m.auth, payload: { phoneNumber: m.esim.msisdn } });
    assert.equal(same.json().error, 'same_as_bolt_number');

    const saved = await addRecovery(h, m.auth, '06 55555555');
    assert.equal(saved.statusCode, 200);
    assert.equal(saved.json().recoveryPhone, '+31655555555');
    assert.equal(h.network.sms.at(-1)?.text, SMS.recoveryPhoneAdded);

    // Phone lost: the code goes to the recovery number instead of the BOLT SIM.
    const simTexts = h.network.sms.length;
    const start = await startLogin(h, m.esim.msisdn, 'recovery');
    assert.equal(h.network.sms.length, simTexts);
    const text = h.sms.sent.at(-1);
    assert.equal(text?.to, '+31655555555');
    const res = await verify(h, start.json().challengeId, codeIn(text?.text));
    assert.equal(res.json().memberId, m.memberId);
  });

  it("can't be confirmed with another member's code", async () => {
    const h = harness();
    const a = await h.join(17);
    const b = await h.join(17);
    const start = await h.app.inject({ method: 'POST', url: '/v1/me/recovery-phone', headers: a.auth, payload: { phoneNumber: '06 55555555' } });
    const code = codeIn(h.sms.sent.at(-1)?.text);
    const res = await h.app.inject({
      method: 'POST',
      url: '/v1/me/recovery-phone/verify',
      headers: b.auth,
      payload: { challengeId: start.json().challengeId, code },
    });
    assert.equal(res.json().error, 'bad_code');
  });

  it('can be shared by siblings: the BOLT number decides whose account it is', async () => {
    const h = harness();
    const sister = await h.join(16);
    const brother = await h.join(17);
    await addRecovery(h, sister.auth, '06 44444444');
    await addRecovery(h, brother.auth, '06 44444444');

    const start = await startLogin(h, brother.esim.msisdn, 'recovery');
    const res = await verify(h, start.json().challengeId, codeIn(h.sms.sent.at(-1)?.text));
    assert.equal(res.json().memberId, brother.memberId);
  });

  it('sends nothing when the member has no recovery number', async () => {
    const h = harness();
    const m = await h.join(20);
    const res = await startLogin(h, m.esim.msisdn, 'recovery');
    assert.equal(res.statusCode, 202);
    assert.equal(h.sms.sent.length, 0);
  });
});
