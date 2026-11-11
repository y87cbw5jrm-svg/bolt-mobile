/**
 * Premium subscription state. Status only drives payment retries; whether a
 * member gets premium speed depends on paidThrough alone (see policy.ts), so a
 * missed webhook or a failed payment can only ever fall back to BOLT free.
 */
export type SubscriptionStatus = 'active' | 'past_due' | 'lapsed' | 'cancelled';

export interface Subscription {
  status: SubscriptionStatus;
  paidThrough: string | null;
  failedAttempts: number;
  nextRetryAt: string | null;
}

export type PaymentEvent =
  | { type: 'payment.succeeded'; paidThrough: string }
  | { type: 'payment.failed' }
  | { type: 'subscription.cancelled' };

const HOUR_MS = 3_600_000;

export function applyPaymentEvent(
  sub: Subscription | null,
  event: PaymentEvent,
  now: Date,
  retryDelaysHours: readonly number[],
): Subscription | null {
  switch (event.type) {
    case 'payment.succeeded': {
      // Events can arrive out of order: never move paidThrough backwards.
      const prev = sub?.paidThrough;
      const paidThrough = prev && Date.parse(prev) > Date.parse(event.paidThrough) ? prev : event.paidThrough;
      return { status: 'active', paidThrough, failedAttempts: 0, nextRetryAt: null };
    }
    case 'payment.failed': {
      // A failed first payment creates nothing: the member simply stays on BOLT free.
      if (!sub || sub.status === 'cancelled' || sub.status === 'lapsed') return sub;
      const failedAttempts = sub.failedAttempts + 1;
      const delay = retryDelaysHours[failedAttempts - 1];
      if (delay === undefined) return { ...sub, status: 'lapsed', failedAttempts, nextRetryAt: null };
      return {
        ...sub,
        status: 'past_due',
        failedAttempts,
        nextRetryAt: new Date(now.getTime() + delay * HOUR_MS).toISOString(),
      };
    }
    case 'subscription.cancelled':
      // Premium stays on until the end of the period already paid for.
      return sub ? { ...sub, status: 'cancelled', nextRetryAt: null } : null;
  }
}
