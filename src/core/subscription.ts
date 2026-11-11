/**
 * Premium subscription state. Whether a member gets premium speed depends on
 * premiumEndsAt alone, so a missed webhook or a failed payment can only ever
 * fall back to BOLT free.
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
      // A debit that settles after the member cancelled still counts, but doesn't restart the subscription.
      const status = sub?.status === 'cancelled' ? 'cancelled' : 'active';
      return { status, paidThrough, failedAttempts: 0, nextRetryAt: null };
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

/**
 * When premium speed ends. A subscription in good standing gets a grace period
 * past its paid period, because a SEPA direct debit takes several business days
 * to settle and the renewal shouldn't drop the member to free meanwhile. A
 * failed payment (past_due, lapsed) or a cancellation ends the grace at once.
 */
export function premiumEndsAt(sub: Subscription | null, renewalGraceHours: number): string | null {
  if (!sub?.paidThrough) return null;
  if (sub.status !== 'active') return sub.paidThrough;
  return new Date(Date.parse(sub.paidThrough) + renewalGraceHours * HOUR_MS).toISOString();
}
