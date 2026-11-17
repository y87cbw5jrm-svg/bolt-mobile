export type Lang = 'en' | 'nl';

const TIME_ZONE = 'Europe/Amsterdam';

/** "48 MB", or "1.2 GB" (Dutch: "1,2 GB") from 1,000 MB up. */
export function formatMb(mb: number, lang: Lang): string {
  if (mb < 1000) return `${Math.round(mb)} MB`;
  const gb = new Intl.NumberFormat(lang === 'nl' ? 'nl-NL' : 'en-GB', { maximumFractionDigits: 1 }).format(mb / 1000);
  return `${gb} GB`;
}

/** "A", "A and B", "A, B and C" (Dutch: "en"). */
export function formatList(items: string[], lang: Lang): string {
  if (items.length < 2) return items[0] ?? '';
  return `${items.slice(0, -1).join(', ')} ${lang === 'nl' ? 'en' : 'and'} ${items[items.length - 1]}`;
}

/** "€5", "€7.50" (Dutch: "€7,50"). */
export function formatEuros(cents: number, lang: Lang): string {
  if (cents % 100 === 0) return `€${cents / 100}`;
  const value = (cents / 100).toFixed(2);
  return `€${lang === 'nl' ? value.replace('.', ',') : value}`;
}

/** "11 December" in Amsterdam time. */
export function formatDay(iso: string, lang: Lang): string {
  return new Intl.DateTimeFormat(lang === 'nl' ? 'nl-NL' : 'en-GB', { day: 'numeric', month: 'long', timeZone: TIME_ZONE }).format(
    new Date(iso),
  );
}

/** "12 November, 10:00" in Amsterdam time. */
export function formatDayTime(iso: string, lang: Lang): string {
  return new Intl.DateTimeFormat(lang === 'nl' ? 'nl-NL' : 'en-GB', {
    day: 'numeric',
    month: 'long',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: TIME_ZONE,
  }).format(new Date(iso));
}

/** Turn three typed fields into YYYY-MM-DD, or null if they aren't a real date. */
export function toIsoDate(day: string, month: string, year: string): string | null {
  const d = Number(day);
  const m = Number(month);
  const y = Number(year);
  if (!Number.isInteger(d) || !Number.isInteger(m) || !Number.isInteger(y) || year.length !== 4) return null;
  const iso = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const check = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(check.getTime()) || check.toISOString().slice(0, 10) !== iso) return null;
  return iso;
}
