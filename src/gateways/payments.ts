export type Payer = 'member' | 'parent';

/**
 * What BOLT needs from its payment provider. The intended setup is a first
 * payment by iDEAL that also creates a SEPA direct-debit mandate for the
 * monthly charge. Results come back later as payment events
 * (POST /internal/payment-events), translated by the provider's adapter.
 */
export interface PaymentProvider {
  /** Start premium. Returns a checkout URL for whoever pays: the member, or a parent for under-18s. */
  createFirstPayment(input: { memberId: string; amountCents: number; payer: Payer }): Promise<{ checkoutUrl: string }>;
  /** Charge the stored mandate again after a failed payment. Must be idempotent by key. */
  chargeRecurring(input: { memberId: string; amountCents: number; idempotencyKey: string }): Promise<void>;
  /** Stop future monthly charges. Succeeds if there is nothing to stop. */
  cancelSubscription(memberId: string): Promise<void>;
  /** Refund a single payment in full. Must be idempotent by order. */
  refund(input: { orderId: string; paymentRef: string | null; amountCents: number }): Promise<void>;
  /** A single payment, such as the eSIM. The result arrives as an order event (POST /internal/order-events). */
  createOneOffPayment(input: {
    memberId: string;
    orderId: string;
    amountCents: number;
    description: string;
    /** Where the payer lands afterwards, if not the app (a parent paying on the parent page). */
    redirectUrl?: string;
  }): Promise<{ checkoutUrl: string }>;
}

/** Records calls instead of charging anyone. For development and tests. */
export class FakePayments implements PaymentProvider {
  readonly checkouts: { memberId: string; amountCents: number; payer: Payer }[] = [];
  readonly charges: { memberId: string; amountCents: number; idempotencyKey: string }[] = [];
  readonly cancellations: string[] = [];
  readonly oneOffs: { memberId: string; orderId: string; amountCents: number; description: string; redirectUrl?: string }[] = [];
  readonly refunds: { orderId: string; paymentRef: string | null; amountCents: number }[] = [];

  async createFirstPayment(input: { memberId: string; amountCents: number; payer: Payer }) {
    this.checkouts.push(input);
    return { checkoutUrl: `https://pay.example.invalid/checkout/${input.memberId}` };
  }

  async chargeRecurring(input: { memberId: string; amountCents: number; idempotencyKey: string }) {
    if (this.charges.some((c) => c.idempotencyKey === input.idempotencyKey)) return;
    this.charges.push(input);
  }

  async cancelSubscription(memberId: string) {
    this.cancellations.push(memberId);
  }

  async refund(input: { orderId: string; paymentRef: string | null; amountCents: number }) {
    if (!this.refunds.some((r) => r.orderId === input.orderId)) this.refunds.push(input);
  }

  async createOneOffPayment(input: { memberId: string; orderId: string; amountCents: number; description: string; redirectUrl?: string }) {
    this.oneOffs.push(input);
    return { checkoutUrl: `https://pay.example.invalid/order/${input.orderId}` };
  }
}
