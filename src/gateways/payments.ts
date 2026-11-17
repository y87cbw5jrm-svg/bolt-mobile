import { randomBytes } from 'node:crypto';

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

/** What a test checkout link stands for. */
export type TestCheckout =
  | { kind: 'order'; orderId: string; amountCents: number; description: string; redirectUrl?: string }
  | { kind: 'premium'; memberId: string; amountCents: number; payer: Payer };

/**
 * For development and the test server: like FakePayments, but each checkout link opens a page on this server,
 * marked as a test on every screen, where the tester pays or cancels. No money moves. Never used in production
 * (Mollie is).
 */
export class TestPayments extends FakePayments {
  private readonly links = new Map<string, TestCheckout>();

  constructor(private readonly baseUrl: string) {
    super();
  }

  override async createFirstPayment(input: { memberId: string; amountCents: number; payer: Payer }) {
    await super.createFirstPayment(input);
    return { checkoutUrl: this.link({ kind: 'premium', ...input }) };
  }

  override async createOneOffPayment(input: { memberId: string; orderId: string; amountCents: number; description: string; redirectUrl?: string }) {
    await super.createOneOffPayment(input);
    const { orderId, amountCents, description, redirectUrl } = input;
    return { checkoutUrl: this.link({ kind: 'order', orderId, amountCents, description, ...(redirectUrl ? { redirectUrl } : {}) }) };
  }

  /** The checkout a link stands for, while it's open. */
  checkout(token: string): TestCheckout | null {
    return this.links.get(token) ?? null;
  }

  /** Paid or cancelled: a link is used once. */
  close(token: string): TestCheckout | null {
    const c = this.links.get(token) ?? null;
    this.links.delete(token);
    return c;
  }

  private link(c: TestCheckout): string {
    const token = randomBytes(24).toString('base64url');
    this.links.set(token, c);
    return `${this.baseUrl}/pay/test?t=${token}`;
  }
}
