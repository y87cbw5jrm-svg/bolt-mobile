/** Just enough of the Mollie v2 API, in memory, to test the adapter end to end. */

interface Payment {
  id: string;
  status: string;
  sequenceType: string;
  customerId?: string;
  subscriptionId?: string;
  createdAt: string;
  amount: { currency: string; value: string };
  metadata?: unknown;
  webhookUrl?: string;
  _links?: { checkout?: { href: string } };
}

interface Subscription {
  id: string;
  customerId: string;
  status: 'active' | 'canceled';
  amount: { currency: string; value: string };
  interval: string;
  startDate: string;
  description: string;
}

export interface RecordedRequest {
  method: string;
  path: string;
  body: Record<string, unknown> | undefined;
  idempotencyKey: string | null;
}

export class MollieMock {
  readonly customers = new Map<string, { id: string; metadata: unknown }>();
  readonly payments = new Map<string, Payment>();
  readonly subscriptions = new Map<string, Subscription>();
  readonly requests: RecordedRequest[] = [];
  readonly refunds: { id: string; paymentId: string; amount: unknown; status: string }[] = [];
  private readonly idempotent = new Map<string, { status: number; body: unknown }>();
  private seq = 0;

  constructor(
    private readonly now: () => Date,
    private readonly apiKey = 'test_mock',
  ) {}

  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname.replace(/^\/v2/, '');
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    if (headers.get('authorization') !== `Bearer ${this.apiKey}`) return this.respond(401, { title: 'Unauthorized' });
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
    const idempotencyKey = headers.get('idempotency-key');
    this.requests.push({ method, path, body, idempotencyKey });

    const replay = idempotencyKey ? this.idempotent.get(idempotencyKey) : undefined;
    if (replay) return this.respond(replay.status, replay.body);
    const result = this.route(method, path, body ?? {});
    if (idempotencyKey && result.status < 300) this.idempotent.set(idempotencyKey, result);
    return this.respond(result.status, result.body);
  };

  /** Move a payment to a new status, as if the bank answered. */
  setStatus(paymentId: string, status: string) {
    const p = this.payments.get(paymentId);
    if (!p) throw new Error(`no payment ${paymentId}`);
    p.status = status;
  }

  /** The subscription's monthly charge: Mollie creates a recurring payment on the mandate. */
  chargeSubscription(subscriptionId: string): string {
    const sub = this.subscriptions.get(subscriptionId);
    if (!sub || sub.status !== 'active') throw new Error(`subscription ${subscriptionId} is not active`);
    const id = this.id('tr');
    this.payments.set(id, {
      id,
      status: 'pending',
      sequenceType: 'recurring',
      customerId: sub.customerId,
      subscriptionId,
      createdAt: this.now().toISOString(),
      amount: sub.amount,
    });
    return id;
  }

  lastPayment(): Payment {
    const all = [...this.payments.values()];
    const last = all[all.length - 1];
    if (!last) throw new Error('no payments yet');
    return last;
  }

  private route(method: string, path: string, body: Record<string, unknown>): { status: number; body: unknown } {
    let m: RegExpMatchArray | null;
    if (method === 'POST' && path === '/customers') {
      const id = this.id('cst');
      const customer = { id, metadata: body.metadata };
      this.customers.set(id, customer);
      return { status: 201, body: customer };
    }
    if (method === 'POST' && path === '/payments') {
      const id = this.id('tr');
      // Recurring payments charge a mandate; every other payment needs the customer at a checkout.
      const first = body.sequenceType !== 'recurring';
      const payment: Payment = {
        id,
        status: first ? 'open' : 'pending',
        sequenceType: String(body.sequenceType ?? 'oneoff'),
        customerId: body.customerId as string | undefined,
        createdAt: this.now().toISOString(),
        amount: body.amount as Payment['amount'],
        metadata: body.metadata,
        webhookUrl: body.webhookUrl as string | undefined,
        ...(first ? { _links: { checkout: { href: `https://www.mollie.com/checkout/select-method/${id}` } } } : {}),
      };
      this.payments.set(id, payment);
      return { status: 201, body: payment };
    }
    if (method === 'GET' && (m = path.match(/^\/payments\/([^/]+)$/))) {
      const p = this.payments.get(m[1]!);
      return p ? { status: 200, body: p } : { status: 404, body: { title: 'Not Found' } };
    }
    if (method === 'POST' && (m = path.match(/^\/payments\/([^/]+)\/refunds$/))) {
      const p = this.payments.get(m[1]!);
      if (!p || p.status !== 'paid') return { status: 422, body: { title: 'Unprocessable Entity', detail: 'Payment cannot be refunded' } };
      const refund = { id: this.id('re'), paymentId: p.id, amount: body.amount, status: 'pending' };
      this.refunds.push(refund);
      return { status: 201, body: refund };
    }
    if (method === 'POST' && (m = path.match(/^\/customers\/([^/]+)\/subscriptions$/))) {
      const customerId = m[1]!;
      if (!this.customers.has(customerId)) return { status: 404, body: { title: 'Not Found' } };
      const duplicate = [...this.subscriptions.values()].some((s) => s.customerId === customerId && s.description === body.description);
      if (duplicate) return { status: 422, body: { title: 'Unprocessable Entity', detail: 'The description must be unique' } };
      const id = this.id('sub');
      const sub: Subscription = {
        id,
        customerId,
        status: 'active',
        amount: body.amount as Subscription['amount'],
        interval: String(body.interval),
        startDate: String(body.startDate),
        description: String(body.description),
      };
      this.subscriptions.set(id, sub);
      return { status: 201, body: sub };
    }
    if (method === 'DELETE' && (m = path.match(/^\/customers\/([^/]+)\/subscriptions\/([^/]+)$/))) {
      const sub = this.subscriptions.get(m[2]!);
      if (!sub) return { status: 404, body: { title: 'Not Found' } };
      if (sub.status === 'canceled') return { status: 422, body: { title: 'Unprocessable Entity', detail: 'Already canceled' } };
      sub.status = 'canceled';
      return { status: 200, body: sub };
    }
    return { status: 404, body: { title: 'Not Found' } };
  }

  private respond(status: number, body: unknown) {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/hal+json' } });
  }

  private id(prefix: string) {
    this.seq += 1;
    return `${prefix}_mock${this.seq}`;
  }
}
