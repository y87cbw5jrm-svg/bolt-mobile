import type { DatabaseSync } from 'node:sqlite';
import { localDate } from '../core/age.js';
import type { PaymentEvent } from '../core/subscription.js';
import type { Payer, PaymentProvider } from './payments.js';

/**
 * Mollie adapter.
 *
 * Premium starts with a "first" payment (iDEAL or another method that can set up
 * a SEPA direct-debit mandate). When it is paid, a monthly Mollie subscription
 * charges the mandate from then on. BOLT's own retries after a failed charge are
 * one-off "recurring" payments on the same mandate.
 */

const API_BASE = 'https://api.mollie.com/v2';

export interface MollieOptions {
  apiKey: string;
  db: DatabaseSync;
  /** Full URL of POST /v1/webhooks/mollie on this server. */
  webhookUrl: string;
  /** Where the payer lands after checkout. */
  redirectUrl: string;
  timezone: string;
  fetchImpl?: typeof fetch;
  apiBase?: string;
}

type MollieStatus = 'open' | 'canceled' | 'pending' | 'authorized' | 'expired' | 'failed' | 'paid';

interface MolliePayment {
  id: string;
  status: MollieStatus;
  sequenceType: 'oneoff' | 'first' | 'recurring';
  customerId?: string;
  subscriptionId?: string;
  createdAt: string;
  amount: { currency: string; value: string };
  metadata?: { memberId?: string; orderId?: string; kind?: string } | null;
  _links?: { checkout?: { href: string } };
}

interface AccountRow {
  member_id: string;
  customer_id: string;
  subscription_id: string | null;
  first_payment_id: string | null;
}

/** What a Mollie webhook means for BOLT: a premium payment result, or an eSIM order result. */
export type MollieWebhookResult =
  | { kind: 'subscription'; eventId: string; memberId: string; event: PaymentEvent }
  | { kind: 'order'; eventId: string; orderId: string; type: 'order.paid' | 'order.failed'; paymentRef: string };

export class MollieError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export const euros = (cents: number) => ({ currency: 'EUR', value: (cents / 100).toFixed(2) });

/** One calendar month later, clamped to shorter months (31 Jan becomes 28 Feb). */
export function addOneMonth(iso: string): string {
  const d = new Date(iso);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + 1;
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(
    Date.UTC(y, m, Math.min(d.getUTCDate(), lastDay), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds()),
  ).toISOString();
}

export class MolliePayments implements PaymentProvider {
  constructor(private readonly o: MollieOptions) {}

  async createFirstPayment(input: { memberId: string; amountCents: number; payer: Payer }) {
    const customerId = await this.customerFor(input.memberId);
    const payment = await this.request<MolliePayment>('POST', '/payments', {
      amount: euros(input.amountCents),
      description: 'BOLT premium, first month',
      redirectUrl: this.o.redirectUrl,
      webhookUrl: this.o.webhookUrl,
      customerId,
      sequenceType: 'first',
      metadata: { memberId: input.memberId, payer: input.payer },
    });
    const checkoutUrl = payment._links?.checkout?.href;
    if (!checkoutUrl) throw new MollieError(502, 'Mollie returned no checkout link');
    return { checkoutUrl };
  }

  async chargeRecurring(input: { memberId: string; amountCents: number; idempotencyKey: string }) {
    const account = this.account(input.memberId);
    if (!account) throw new Error(`No Mollie customer for member ${input.memberId}`);
    await this.request(
      'POST',
      '/payments',
      {
        amount: euros(input.amountCents),
        description: 'BOLT premium',
        webhookUrl: this.o.webhookUrl,
        customerId: account.customer_id,
        sequenceType: 'recurring',
        metadata: { memberId: input.memberId },
      },
      input.idempotencyKey,
    );
  }

  async createOneOffPayment(input: { memberId: string; orderId: string; amountCents: number; description: string; redirectUrl?: string }) {
    const customerId = await this.customerFor(input.memberId);
    const payment = await this.request<MolliePayment>(
      'POST',
      '/payments',
      {
        amount: euros(input.amountCents),
        description: input.description,
        redirectUrl: input.redirectUrl ?? this.o.redirectUrl,
        webhookUrl: this.o.webhookUrl,
        customerId,
        sequenceType: 'oneoff',
        metadata: { memberId: input.memberId, orderId: input.orderId, kind: 'esim_order' },
      },
      `order:${input.orderId}`,
    );
    const checkoutUrl = payment._links?.checkout?.href;
    if (!checkoutUrl) throw new MollieError(502, 'Mollie returned no checkout link');
    return { checkoutUrl };
  }

  async refund(input: { orderId: string; paymentRef: string | null; amountCents: number }) {
    if (!input.paymentRef) throw new Error(`Order ${input.orderId} has no Mollie payment to refund`);
    await this.request(
      'POST',
      `/payments/${input.paymentRef}/refunds`,
      { amount: euros(input.amountCents), description: 'BOLT eSIM, paid twice' },
      `refund:${input.orderId}`,
    );
  }

  async cancelSubscription(memberId: string) {
    const account = this.account(memberId);
    if (!account?.subscription_id) return;
    try {
      await this.request('DELETE', `/customers/${account.customer_id}/subscriptions/${account.subscription_id}`);
    } catch (err) {
      // Already cancelled or gone: nothing left to stop.
      if (!(err instanceof MollieError && [404, 410, 422].includes(err.status))) throw err;
    }
    this.o.db.prepare('UPDATE payment_accounts SET subscription_id = NULL WHERE member_id = ?').run(memberId);
  }

  /**
   * Turn a Mollie webhook into a BOLT payment event. Mollie posts only a payment
   * id, so the status is always read back from the API with BOLT's key and a
   * forged webhook can't fake a payment. Returns null when there is nothing to
   * apply: unknown ids, payments still in progress, abandoned checkouts.
   */
  async eventForWebhook(paymentId: string): Promise<MollieWebhookResult | null> {
    if (!/^tr_[A-Za-z0-9]+$/.test(paymentId)) return null;
    let payment: MolliePayment;
    try {
      payment = await this.request<MolliePayment>('GET', `/payments/${paymentId}`);
    } catch (err) {
      if (err instanceof MollieError && err.status === 404) return null;
      throw err;
    }
    if (payment.metadata?.kind === 'esim_order' && payment.metadata.orderId) {
      const orderId = payment.metadata.orderId;
      if (payment.status === 'paid') return { kind: 'order', eventId: `mollie:${payment.id}:paid`, orderId, type: 'order.paid', paymentRef: payment.id };
      if (['failed', 'expired', 'canceled'].includes(payment.status)) {
        return { kind: 'order', eventId: `mollie:${payment.id}:${payment.status}`, orderId, type: 'order.failed', paymentRef: payment.id };
      }
      return null;
    }

    const memberId = this.memberFor(payment);
    if (!memberId) return null;

    switch (payment.status) {
      case 'paid': {
        const paidThrough = addOneMonth(payment.createdAt);
        if (payment.sequenceType === 'first') await this.startSubscription(memberId, payment, paidThrough);
        return { kind: 'subscription', eventId: `mollie:${payment.id}:paid`, memberId, event: { type: 'payment.succeeded', paidThrough } };
      }
      case 'failed':
      case 'expired':
      case 'canceled':
        // An abandoned or failed checkout isn't a missed monthly charge. Only charges on the mandate count.
        if (payment.sequenceType === 'first') return null;
        return { kind: 'subscription', eventId: `mollie:${payment.id}:${payment.status}`, memberId, event: { type: 'payment.failed' } };
      default:
        // open, pending, authorized: wait for the final status. SEPA debits sit in pending for days.
        return null;
    }
  }

  private async startSubscription(memberId: string, payment: MolliePayment, paidThrough: string) {
    const account = this.account(memberId);
    if (!account) throw new Error(`No Mollie customer for member ${memberId}`);
    if (account.first_payment_id === payment.id && account.subscription_id) return; // webhook delivered again
    if (account.subscription_id) await this.cancelSubscription(memberId); // re-subscribing: replace the old one

    const startDate = localDate(new Date(paidThrough), this.o.timezone);
    const subscription = await this.request<{ id: string }>(
      'POST',
      `/customers/${account.customer_id}/subscriptions`,
      {
        amount: payment.amount,
        interval: '1 month',
        startDate,
        // Mollie requires a description that is unique per customer.
        description: `BOLT premium from ${startDate}`,
        webhookUrl: this.o.webhookUrl,
        metadata: { memberId },
      },
      `subscription:${payment.id}`,
    );
    this.o.db
      .prepare('UPDATE payment_accounts SET subscription_id = ?, first_payment_id = ? WHERE member_id = ?')
      .run(subscription.id, payment.id, memberId);
  }

  private async customerFor(memberId: string): Promise<string> {
    const existing = this.account(memberId);
    if (existing) return existing.customer_id;
    const customer = await this.request<{ id: string }>('POST', '/customers', { metadata: { memberId } }, `customer:${memberId}`);
    this.o.db.prepare('INSERT OR IGNORE INTO payment_accounts (member_id, customer_id) VALUES (?, ?)').run(memberId, customer.id);
    return customer.id;
  }

  private account(memberId: string): AccountRow | undefined {
    return this.o.db.prepare('SELECT * FROM payment_accounts WHERE member_id = ?').get(memberId) as AccountRow | undefined;
  }

  private memberFor(payment: MolliePayment): string | null {
    if (payment.customerId) {
      const row = this.o.db.prepare('SELECT member_id FROM payment_accounts WHERE customer_id = ?').get(payment.customerId) as
        | { member_id: string }
        | undefined;
      if (row) return row.member_id;
    }
    return payment.metadata?.memberId ?? null;
  }

  private async request<T>(method: string, path: string, body?: unknown, idempotencyKey?: string): Promise<T> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.o.apiKey}` };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
    const res = await (this.o.fetchImpl ?? fetch)(`${this.o.apiBase ?? API_BASE}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (res.status === 204) return undefined as T;
    const data = (await res.json().catch(() => ({}))) as { title?: string; detail?: string };
    if (!res.ok) throw new MollieError(res.status, `Mollie ${method} ${path} failed (${res.status}): ${data.detail ?? data.title ?? 'no detail'}`);
    return data as T;
  }
}
