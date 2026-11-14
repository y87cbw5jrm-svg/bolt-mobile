import { generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { Admin } from '../src/admin.js';
import { Privacy } from '../src/privacy.js';
import { Campaigns } from '../src/campaigns.js';
import { hashToken } from '../src/core/tokens.js';
import { StaffAccounts } from '../src/staff.js';
import { Bolt } from '../src/bolt.js';
import { loadConfig, type Config } from '../src/config.js';
import { openDatabase } from '../src/db.js';
import { MolliePayments } from '../src/gateways/mollie.js';
import { FakeNetwork } from '../src/gateways/network.js';
import { FakePayments } from '../src/gateways/payments.js';
import { FakePush } from '../src/gateways/push.js';
import { FakeSurveyNetwork } from '../src/gateways/surveys.js';
import { buildApp } from '../src/http.js';
import { Vault } from '../src/vault.js';
import { StaticAdmobKeyStore } from '../src/verify/admob.js';
import { MollieMock } from './mollie-mock.js';

export const INTERNAL = { authorization: 'Bearer internal-test-token' };
export const STAFF = { authorization: 'Bearer admin-test-token' };
export const ADMOB_UNIT = '1111111111';
export const HOUR = 3_600_000;
/** €200 per 1,000 views: pays for MB_PER_MESSAGE even at the highest margin. */
export const RICH_CPM = 200_000;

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

/**
 * A member's full answers to a poll they started: their answers to the brand's questions, with the check
 * question BOLT put in at its place, answered right (or, with right = false, wrong).
 */
export function withCheck(db: { prepare(sql: string): { get(...args: string[]): unknown } }, viewId: string, own: number[], right = true): number[] {
  const v = db.prepare('SELECT check_pos, check_answer, check_choices FROM views WHERE id = ?').get(viewId) as { check_pos: number; check_answer: number; check_choices: number };
  const answer = right ? v.check_answer : (v.check_answer + 1) % v.check_choices;
  return [...own.slice(0, v.check_pos), answer, ...own.slice(v.check_pos)];
}

export function harness(overrides: Partial<Config> = {}, opts: { mollie?: boolean; log?: string[] } = {}) {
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
    // AdMob rewards are sized from this floor; high enough here for the full 50 MB.
    admobFloorEcpmCents: RICH_CPM,
    ...overrides,
  };
  const db = openDatabase(':memory:');
  const network = new FakeNetwork();
  const payments = new FakePayments();
  const push = new FakePush();
  const surveys = new FakeSurveyNetwork();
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
  // Fresh random keys per test: nothing may depend on fixed keys.
  const vault = new Vault({ encryption: randomBytes(32), index: randomBytes(32) });
  const bolt = new Bolt({
    vault,
    db,
    config,
    network,
    payments: mollie ?? payments,
    push,
    admobKeys: new StaticAdmobKeyStore({ '42': publicKey }),
    surveys,
    now: clock.now,
  });
  const admin = new Admin({ db, config, bolt, payments: mollie ?? payments, vault, now: clock.now });
  const privacy = new Privacy({ db, bolt, network, payments: mollie ?? payments, vault, now: clock.now });
  const campaigns = new Campaigns({ db, bolt, now: clock.now });
  const staffAccounts = new StaffAccounts({ db, now: clock.now });
  // A staff member whose token every test knows (STAFF).
  db.prepare('INSERT INTO staff_accounts (id, name, token_hash, created_at) VALUES (?, ?, ?, ?)').run(
    'stf_test',
    'Test Staff',
    hashToken('admin-test-token'),
    clock.now().toISOString(),
  );
  const log = opts.log;
  const app = buildApp(bolt, config, { mollie, admin, campaigns, staffAccounts, privacy, logger: log ? { stream: { write: (line) => void log.push(line) } } : undefined });

  // Priced high enough that each message pays for the full 50 MB whatever the margin (see src/free-plan.ts).
  bolt.addCampaign({ id: 'cmp_bikes', sponsor: 'Bike repair (example)', creativeUrl: 'https://cdn.example.invalid/a.mp4', durationSec: 15, category: 'retail', cpmCents: RICH_CPM });
  bolt.addCampaign({ id: 'cmp_beer', sponsor: 'Brewery (example)', creativeUrl: 'https://cdn.example.invalid/b.mp4', durationSec: 15, category: 'alcohol', minAge: 18, cpmCents: RICH_CPM });

  // Each test member signs up from their own phone, so per-sender limits don't pile up across them.
  let phones = 0;
  const nextPhone = () => {
    phones += 1;
    return `10.${(phones >> 16) & 255}.${(phones >> 8) & 255}.${phones & 255}`;
  };

  /** Sign up only: no eSIM until the order is paid (unless the eSIM is free). */
  async function signup(age: number, extra: Record<string, string> = {}) {
    const res = await app.inject({ method: 'POST', url: '/v1/members', payload: { birthDate: bornYearsAgo(age), ...extra }, remoteAddress: nextPhone() });
    if (res.statusCode !== 201) throw new Error(`signup failed: ${res.statusCode} ${res.body}`);
    const body = res.json() as { memberId: string; token: string; recoveryCode: string; esim: { simId: string; activationCode: string } | null };
    return { ...body, auth: { authorization: `Bearer ${body.token}` } };
  }

  /** Pay the eSIM order as the payment provider would report it. */
  async function payOrder(auth: Record<string, string>, outcome: 'order.paid' | 'order.failed' = 'order.paid') {
    const order = await app.inject({ method: 'POST', url: '/v1/me/esim-order', headers: auth, remoteAddress: nextPhone() });
    if (order.statusCode !== 201) throw new Error(`order failed: ${order.statusCode} ${order.body}`);
    const { orderId } = order.json() as { orderId: string };
    const res = await app.inject({
      method: 'POST',
      url: '/internal/order-events',
      headers: INTERNAL,
      payload: { eventId: `evt-${orderId}-${outcome}`, orderId, type: outcome },
    });
    return { orderId, res };
  }

  /** A member with a paid, installed eSIM, whose phone gets notifications. */
  /** Under 16: the member shares a parent link, and the parent agrees and pays the eSIM on the parent page. */
  async function parentAgrees(auth: Record<string, string>) {
    const link = await app.inject({ method: 'POST', url: '/v1/me/parent-link', headers: auth });
    if (link.statusCode !== 201) throw new Error(`parent link refused: ${link.statusCode} ${link.body}`);
    const parent = { authorization: `Bearer ${new URL((link.json() as { url: string }).url).hash.slice(1)}` };
    const consent = await app.inject({ method: 'POST', url: '/v1/parent/consent', headers: parent });
    if (consent.statusCode !== 200) throw new Error(`parent consent refused: ${consent.statusCode} ${consent.body}`);
    // A free eSIM (development) needs no payment.
    if ((consent.json() as { checkoutUrl: string | null }).checkoutUrl === null) return parent;
    const orderId = payments.oneOffs.at(-1)!.orderId;
    await app.inject({ method: 'POST', url: '/internal/order-events', headers: INTERNAL, payload: { eventId: `evt-${orderId}-paid`, orderId, type: 'order.paid' } });
    return parent;
  }

  async function join(age: number, extra: Record<string, string> = {}) {
    const m = await signup(age, extra);
    if (age < 16) await parentAgrees(m.auth);
    else if (!m.esim) await payOrder(m.auth);
    const esim = network.provisioned.get(m.memberId);
    if (!esim) throw new Error('eSIM was not created');
    const pushToken = `ExponentPushToken[phone-${m.memberId.replace(/[^A-Za-z0-9]/g, '')}]`;
    const res = await app.inject({ method: 'PUT', url: '/v1/me/push-token', headers: m.auth, payload: { token: pushToken, lang: 'en' } });
    if (res.statusCode !== 200) throw new Error(`push token refused: ${res.body}`);
    return { ...m, esim, pushToken };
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

  /** The one-time ticket the app gives AdMob for the next ad (Google sends it back as user_id). */
  async function adTicket(auth: Record<string, string>): Promise<string> {
    const res = await app.inject({ method: 'POST', url: '/v1/me/ad-ticket', headers: auth });
    if (res.statusCode !== 201) throw new Error(`ad ticket refused: ${res.statusCode} ${res.body}`);
    return (res.json() as { ticket: string }).ticket;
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

  return { clock, config, db, vault, network, payments, push, surveys, mollieMock, bolt, privacy, campaigns, staffAccounts, app, privateKey, signup, payOrder, parentAgrees, join, payment, balance, mollieWebhook, adTicket };
}
