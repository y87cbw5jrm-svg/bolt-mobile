import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ageOn, checkAge, isValidDate, localDate } from '../src/core/age.js';
import { eligibleFor } from '../src/core/campaigns.js';
import { decideProfile, PROFILES } from '../src/core/policy.js';
import { applyPaymentEvent, premiumEndsAt, type Subscription } from '../src/core/subscription.js';

const NOW = new Date('2026-11-11T09:00:00Z');
const FUTURE = '2026-12-11T09:00:00.000Z';
const PAST = '2026-11-01T09:00:00.000Z';

describe('decideProfile', () => {
  const line = (premiumUntil: string | null, bucketMb: number, sponsoredUntil: string | null = null, reserveMb = 0) => ({ premiumUntil, sponsoredUntil, bucketMb, reserveMb });

  it('gives premium speed only while a paid period is running', () => {
    assert.equal(decideProfile(line(FUTURE, 0), NOW), 'PREMIUM_MAX');
    assert.equal(decideProfile(line(PAST, 0), NOW), 'FLOOR_32K');
    assert.equal(decideProfile(line(PAST, 20), NOW), 'FREE_1M');
    assert.equal(decideProfile(line(null, 1), NOW), 'FREE_1M');
  });

  it('gives full speed during a sponsored month while its data lasts', () => {
    assert.equal(decideProfile(line(null, 5000, FUTURE), NOW), 'SPONSORED_MAX');
    assert.equal(decideProfile(line(null, 0, FUTURE), NOW), 'FLOOR_32K');
    assert.equal(decideProfile(line(null, 5000, PAST), NOW), 'FREE_1M');
    assert.equal(decideProfile(line(FUTURE, 5000, FUTURE), NOW), 'PREMIUM_MAX');
  });

  it('out of data: the 32 kbit/s floor, never off', () => {
    assert.equal(decideProfile(line(null, 0), NOW), 'FLOOR_32K');
    assert.equal(decideProfile(line(FUTURE, 0), NOW), 'PREMIUM_MAX');
  });

  it('keeps the hidden reserve for 32 kbit/s: only data above it counts as data left', () => {
    assert.equal(decideProfile(line(null, 20, null, 20), NOW), 'FLOOR_32K');
    assert.equal(decideProfile(line(null, 7, null, 20), NOW), 'FLOOR_32K');
    assert.equal(decideProfile(line(null, 21, null, 20), NOW), 'FREE_1M');
    assert.equal(decideProfile(line(null, 20, FUTURE, 20), NOW), 'FLOOR_32K');
    assert.equal(decideProfile(line(FUTURE, 0, null, 20), NOW), 'PREMIUM_MAX');
  });

  it('never returns anything outside the four speed profiles (there is no "barred"), whatever the state', () => {
    assert.deepEqual([...PROFILES], ['FLOOR_32K', 'FREE_1M', 'SPONSORED_MAX', 'PREMIUM_MAX']);
    for (const premiumUntil of [null, PAST, FUTURE, 'not a date']) {
      for (const sponsoredUntil of [null, PAST, FUTURE, 'not a date']) {
        for (const bucketMb of [0, 1, 20, 50, 10_000]) {
          for (const reserveMb of [0, 20]) {
            assert.ok(PROFILES.includes(decideProfile(line(premiumUntil, bucketMb, sponsoredUntil, reserveMb), NOW)));
          }
        }
      }
    }
  });
});

describe('applyPaymentEvent', () => {
  const delays = [24, 72, 168];
  const active: Subscription = { status: 'active', paidThrough: PAST, failedAttempts: 0, nextRetryAt: null };

  it('schedules retries, then lapses to free without fees', () => {
    let s = applyPaymentEvent(active, { type: 'payment.failed' }, NOW, delays);
    assert.deepEqual(s, { ...active, status: 'past_due', failedAttempts: 1, nextRetryAt: '2026-11-12T09:00:00.000Z' });
    s = applyPaymentEvent(s, { type: 'payment.failed' }, NOW, delays);
    assert.equal(s?.nextRetryAt, '2026-11-14T09:00:00.000Z');
    s = applyPaymentEvent(s, { type: 'payment.failed' }, NOW, delays);
    assert.equal(s?.nextRetryAt, '2026-11-18T09:00:00.000Z');
    s = applyPaymentEvent(s, { type: 'payment.failed' }, NOW, delays);
    assert.deepEqual(s, { ...active, status: 'lapsed', failedAttempts: 4, nextRetryAt: null });
    // A lapsed subscription is not charged again on its own.
    assert.deepEqual(applyPaymentEvent(s, { type: 'payment.failed' }, NOW, delays), s);
  });

  it('a failed first payment creates no subscription', () => {
    assert.equal(applyPaymentEvent(null, { type: 'payment.failed' }, NOW, delays), null);
  });

  it('a late payment restores premium and clears retries', () => {
    const pastDue: Subscription = { status: 'past_due', paidThrough: PAST, failedAttempts: 2, nextRetryAt: FUTURE };
    assert.deepEqual(applyPaymentEvent(pastDue, { type: 'payment.succeeded', paidThrough: FUTURE }, NOW, delays), {
      status: 'active',
      paidThrough: FUTURE,
      failedAttempts: 0,
      nextRetryAt: null,
    });
  });

  it('a debit that settles after cancelling extends the period but keeps the subscription cancelled', () => {
    const cancelled: Subscription = { status: 'cancelled', paidThrough: PAST, failedAttempts: 0, nextRetryAt: null };
    assert.deepEqual(applyPaymentEvent(cancelled, { type: 'payment.succeeded', paidThrough: FUTURE }, NOW, delays), {
      ...cancelled,
      paidThrough: FUTURE,
    });
  });

  it('never moves paidThrough backwards when events arrive out of order', () => {
    const s: Subscription = { status: 'active', paidThrough: FUTURE, failedAttempts: 0, nextRetryAt: null };
    assert.equal(applyPaymentEvent(s, { type: 'payment.succeeded', paidThrough: PAST }, NOW, delays)?.paidThrough, FUTURE);
  });
});

describe('premiumEndsAt', () => {
  const paid: Subscription = { status: 'active', paidThrough: PAST, failedAttempts: 0, nextRetryAt: null };

  it('keeps premium on through the renewal grace while the subscription is in good standing', () => {
    assert.equal(premiumEndsAt(paid, 240), '2026-11-11T09:00:00.000Z');
    assert.equal(premiumEndsAt(null, 240), null);
  });

  it('ends the grace as soon as a payment fails or the member cancels', () => {
    assert.equal(premiumEndsAt({ ...paid, status: 'past_due', failedAttempts: 1 }, 240), PAST);
    assert.equal(premiumEndsAt({ ...paid, status: 'cancelled' }, 240), PAST);
  });
});

describe('age rules', () => {
  it('counts birthdays correctly', () => {
    assert.equal(ageOn('2010-11-11', '2026-11-11'), 16);
    assert.equal(ageOn('2010-11-12', '2026-11-11'), 15);
    assert.equal(ageOn('2008-02-29', '2026-02-28'), 17);
  });

  it('validates dates', () => {
    assert.ok(isValidDate('2010-02-28'));
    assert.ok(!isValidDate('2010-02-30'));
    assert.ok(!isValidDate('28-02-2010'));
  });

  it('needs a parent under 16 and refuses below the minimum age', () => {
    assert.deepEqual(checkAge('2012-01-01', '2026-11-11', 16, true), { allowed: false, age: 14, reason: 'below_min_age' });
    assert.deepEqual(checkAge('2012-01-01', '2026-11-11', 13, false), { allowed: false, age: 14, reason: 'parental_consent_required' });
    assert.deepEqual(checkAge('2012-01-01', '2026-11-11', 13, true), { allowed: true, age: 14, isMinor: true });
    assert.deepEqual(checkAge('2000-01-01', '2026-11-11', 16, false), { allowed: true, age: 26, isMinor: false });
  });

  it('uses Amsterdam days for daily limits', () => {
    // 23:30 UTC on 11 Nov is already 12 Nov in Amsterdam.
    assert.equal(localDate(new Date('2026-11-11T23:30:00Z'), 'Europe/Amsterdam'), '2026-11-12');
  });
});

describe('campaign eligibility', () => {
  const base = {
    id: 'c', sponsor: 'x', sponsorAccountId: null, creativeUrl: 'x', durationSec: 15, category: 'retail', minAge: 0, maxAge: null,
    countries: null, genders: null, active: true, cpmCents: 0, startsAt: null, endsAt: null, maxViews: null,
    kind: 'views' as const, monthMb: null, monthPriceCents: null, pollPriceCents: null, pollQuestions: null,
  };
  const viewer = (age: number, gender: 'female' | 'male' | 'other' | 'undisclosed' = 'female', country = 'NL') => ({ age, gender, country });

  it('keeps blocked categories away from minors even if the campaign forgot its age limit', () => {
    const beer = { ...base, category: 'alcohol' };
    assert.equal(eligibleFor(beer, viewer(17)), false);
    assert.equal(eligibleFor(beer, viewer(18)), true);
  });

  it('targets by age range and country', () => {
    const c = { ...base, minAge: 18, maxAge: 24, countries: ['NL', 'BE'] };
    assert.equal(eligibleFor(c, viewer(17)), false);
    assert.equal(eligibleFor(c, viewer(20)), true);
    assert.equal(eligibleFor(c, viewer(25)), false);
    assert.equal(eligibleFor(c, viewer(20, 'female', 'DE')), false);
  });

  it('targets by gender only for adults who told us their gender', () => {
    const c = { ...base, genders: ['female' as const] };
    assert.equal(eligibleFor(c, viewer(20, 'female')), true);
    assert.equal(eligibleFor(c, viewer(20, 'male')), false);
    assert.equal(eligibleFor(c, viewer(20, 'undisclosed')), false);
    assert.equal(eligibleFor(c, viewer(17, 'female')), false, 'never profiled by gender under 18');
    assert.equal(eligibleFor(base, viewer(17, 'female')), true, 'untargeted campaigns still reach minors');
  });
});
