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
}

/** Records calls instead of charging anyone. For development and tests. */
export class FakePayments implements PaymentProvider {
  readonly checkouts: { memberId: string; amountCents: number; payer: Payer }[] = [];
  readonly charges: { memberId: string; amountCents: number; idempotencyKey: string }[] = [];
  readonly cancellations: string[] = [];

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
}
