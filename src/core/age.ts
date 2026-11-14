/** Dutch age of digital consent: below it, consent-based processing needs a parent (GDPR art. 8, UAVG art. 5). */
export const DIGITAL_CONSENT_AGE = 16;
export const ADULT_AGE = 18;

/**
 * How ad networks have to treat a member. Under the age of digital consent: as a child (no personalised ads,
 * no outside ad vendors, a parent decides). Under 18: as a teen (no personalised ads, teen protections).
 */
export type AdAge = 'child' | 'teen' | 'adult';

/**
 * The three age groups BOLT's rules follow: under 16 (a parent agreed), 16 and 17, and adults. Each younger group
 * gets the older group's rules and more: fewer sponsored messages and polls a day, fewer kinds of ads, no
 * sponsored weeks or surveys under 16. See youngerLimit for how daily caps are kept in that order.
 */
export type AgeGroup = 'under16' | 'under18' | 'adult';
export function ageGroupOf(age: number): AgeGroup {
  if (age < DIGITAL_CONSENT_AGE) return 'under16';
  return age < ADULT_AGE ? 'under18' : 'adult';
}

/** A daily cap for an age group: never more than an older group's, whatever the settings say. */
export function youngerLimit(group: AgeGroup, caps: { adult: number; under18: number; under16: number }): number {
  if (group === 'adult') return caps.adult;
  const under18 = Math.min(caps.under18, caps.adult);
  return group === 'under18' ? under18 : Math.min(caps.under16, under18);
}
export function adAgeOf(age: number): AdAge {
  if (age < DIGITAL_CONSENT_AGE) return 'child';
  return age < ADULT_AGE ? 'teen' : 'adult';
}

/** Calendar date (YYYY-MM-DD) of an instant in the given time zone. */
export function localDate(now: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

export function isValidDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/** Whole years between two YYYY-MM-DD dates. */
export function ageOn(birthDate: string, today: string): number {
  const [by = 0, bm = 0, bd = 0] = birthDate.split('-').map(Number);
  const [ty = 0, tm = 0, td = 0] = today.split('-').map(Number);
  let age = ty - by;
  if (tm < bm || (tm === bm && td < bd)) age--;
  return age;
}

export type AgeDecision =
  | { allowed: true; age: number; isMinor: boolean; needsParent: boolean }
  | { allowed: false; age: number; reason: 'below_min_age' };

/** Whether someone can sign up. Under the age of digital consent they can, but a parent has to agree before BOLT starts. */
export function checkAge(birthDate: string, today: string, minAge: number): AgeDecision {
  const age = ageOn(birthDate, today);
  if (age < minAge) return { allowed: false, age, reason: 'below_min_age' };
  return { allowed: true, age, isMinor: age < ADULT_AGE, needsParent: age < DIGITAL_CONSENT_AGE };
}
