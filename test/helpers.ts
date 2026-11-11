import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { Bolt } from '../src/bolt.js';
import { loadConfig, type Config } from '../src/config.js';
import { openDatabase } from '../src/db.js';
import { MolliePayments } from '../src/gateways/mollie.js';
import { FakeNetwork } from '../src/gateways/network.js';
import { FakePayments } from '../src/gateways/payments.js';
import { buildApp } from '../src/http.js';
import { StaticAdmobKeyStore } from '../src/verify/admob.js';
import { MollieMock } from './mollie-mock.js';

export const INTERNAL = { authorization: 'Bearer internal-test-token' };
export const ADMOB_UNIT = '1111111111';
export const HOUR = 3_600_000;

/** A birth date that makes someone `age` years old on `today`. */
export function bornYearsAgo(age: number, today = '2026-11-11'): string {
  const [y, m, d] = today.split('-');
  return `${Number(y) - age}-${m}-${d}`;
}

export function signAdmobQuery(params: Record<string, string>, privateKey: KeyObject, keyId = '42'): string {
  const signed = new URLSearchParams(params).toString();
  const signature = sign('sha256', Buffer.from(signed), { key: privateKey, dsaEncoding: 'der' }).toString('base64url');
  return `${signed}&signature=${signature}&key_id=${keyId}`;
}

export function harness(overrides: Partial<Config> = {}, opts: { mollie?: boolean } = {}) {
  let now = new Date('2026-11-11T09:00:00Z'); // 10:00 in Amsterdam
  const clock = {
    now: () => now,
    advance: (ms: number) => {
      now = new Date(now.getTime() + ms);
    },
  };
  const config: Config = {
    ...loadConfig({}),
    databasePath: ':memory:',
    internalToken: 'internal-test-token',
    admobAdUnits: [ADMOB_UNIT],
    ...overrides,
  };
  const db = openDatabase(':memory:');
  const network = new FakeNetwork();
  const payments = new FakePayments();
  const mollieMock = new MollieMock(clock.now);
  const mollie = opts.mollie
    ? new MolliePayments({
        apiKey: 'test_mock',
        db,
        webhookUrl: `${config.publicBaseUrl}/v1/webhooks/mollie`,
        redirectUrl: config.premiumReturnUrl,
        timezone: config.timezone,
        fetchImpl: mollieMock.fetch,
      })
    : undefined;
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const bolt = new Bolt({
    db,
    config,
    network,
    payments: mollie ?? payments,
    admobKeys: new StaticAdmobKeyStore({ '42': publicKey }),
    now: clock.now,
  });
  const app = buildApp(bolt, config, { mollie });

  bolt.addCampaign({ id: 'cmp_bikes', sponsor: 'Bike repair (example)', creativeUrl: 'https://cdn.example.invalid/a.mp4', durationSec: 15, category: 'retail' });
  bolt.addCampaign({ id: 'cmp_beer', sponsor: 'Brewery (example)', creativeUrl: 'https://cdn.example.invalid/b.mp4', durationSec: 15, category: 'alcohol', minAge: 18 });

  async function join(age: number, extra: Record<string, string> = {}) {
    const res = await app.inject({ method: 'POST', url: '/v1/members', payload: { birthDate: bornYearsAgo(age), ...extra } });
    if (res.statusCode !== 201) throw new Error(`signup failed: ${res.statusCode} ${res.body}`);
    const body = res.json() as { memberId: string; token: string; esim: { simId: string; activationCode: string } };
    return { ...body, auth: { authorization: `Bearer ${body.token}` } };
  }

  async function payment(memberId: string, eventId: string, type: string, paidThrough?: string) {
    return app.inject({
      method: 'POST',
      url: '/internal/payment-events',
      headers: INTERNAL,
      payload: { eventId, memberId, type, ...(paidThrough ? { paidThrough } : {}) },
    });
  }

  async function balance(simId: string, remainingMb: number, observedAt = clock.now().toISOString()) {
    return app.inject({ method: 'POST', url: '/internal/network-events', headers: INTERNAL, payload: { simId, remainingMb, observedAt } });
  }

  /** Mollie posts only the payment id, form-encoded. */
  async function mollieWebhook(paymentId: string) {
    return app.inject({
      method: 'POST',
      url: '/v1/webhooks/mollie',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: `id=${encodeURIComponent(paymentId)}`,
    });
  }

  return { clock, config, db, network, payments, mollieMock, bolt, app, privateKey, join, payment, balance, mollieWebhook };
}
