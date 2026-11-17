import type { AgeCheckOutcome } from '../bolt.js';
import type { AgeCheckPurpose } from '../gateways/age-check.js';

/**
 * The small pages around the bank check of age: the one the member lands on after their bank (they then go back
 * to the app), and the test form that stands in for the bank on the test server. No scripts, nothing personal.
 */

export type PageLang = 'nl' | 'en';

export function langOf(acceptLanguage: string | undefined): PageLang {
  return (acceptLanguage ?? '').trim().toLowerCase().startsWith('nl') ? 'nl' : 'en';
}

export const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** A plain page in BOLT's style: no scripts. */
export function page(lang: PageLang, title: string, body: string): string {
  return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)}</title>
<style>
  :root { color-scheme: light dark; font-family: -apple-system, system-ui, sans-serif; }
  body { margin: 0; padding: 32px 20px; display: flex; justify-content: center; }
  main { max-width: 480px; display: grid; gap: 14px; }
  h1 { font-size: 24px; margin: 0; }
  p { font-size: 17px; line-height: 1.45; margin: 0; }
  .test { border: 2px dashed #c0392b; border-radius: 10px; padding: 10px 12px; font-weight: 600; }
  label { display: grid; gap: 6px; font-size: 16px; }
  input, select, button { font: inherit; padding: 10px 12px; border-radius: 10px; }
  button { font-weight: 600; border: 2px solid currentColor; cursor: pointer; }
</style>
</head>
<body><main>${body}</main></body>
</html>`;
}

/** Outcomes only a parent's check can have: parents go back to the parent page, which explains them. */
type ParentOutcome = 'parent_too_young' | 'child_too_young' | 'child_decides';

const DONE: Record<PageLang, { title: string } & Record<Exclude<AgeCheckOutcome, ParentOutcome>, string>> = {
  nl: {
    title: 'Leeftijd controleren',
    ok: 'Je leeftijd is gecontroleerd. Ga terug naar de BOLT-app: je eSIM wordt nu klaargezet.',
    parent_needed: 'Volgens je bank ben je jonger dan 16. Dan moet een ouder toestemming geven. Ga terug naar de BOLT-app en stuur je ouder de link.',
    too_young: 'Volgens je bank ben je te jong voor BOLT. Je krijgt je betaling terug.',
    in_use: 'Met deze bank is al een ander BOLT-account gecontroleerd. Iedereen controleert zijn eigen account, met zijn eigen bank.',
    cancelled: 'De controle is afgebroken. Je kunt het opnieuw proberen in de BOLT-app.',
    failed: 'De controle is niet gelukt. Probeer het opnieuw in de BOLT-app.',
    expired: 'Dit duurde te lang. Start een nieuwe controle in de BOLT-app.',
    unknown: 'Deze controle is al afgerond of niet bekend. Kijk in de BOLT-app hoe het ervoor staat.',
  },
  en: {
    title: 'Age check',
    ok: 'Your age is checked. Go back to the BOLT app: your eSIM is being set up.',
    parent_needed: "Your bank says you're under 16. Then a parent has to agree. Go back to the BOLT app and send your parent the link.",
    too_young: "Your bank says you're too young for BOLT. You'll get your payment back.",
    in_use: 'This bank login already checked another BOLT account. Everyone checks their own account, with their own bank.',
    cancelled: 'The check was stopped. You can try again in the BOLT app.',
    failed: "The check didn't work. Try again in the BOLT app.",
    expired: 'This took too long. Start a new check in the BOLT app.',
    unknown: 'This check is already done, or unknown. See where things stand in the BOLT app.',
  },
};

/** Where the member lands after their bank. */
export function memberDonePage(outcome: AgeCheckOutcome, lang: PageLang): string {
  const t = DONE[lang];
  const text = outcome === 'parent_too_young' || outcome === 'child_too_young' || outcome === 'child_decides' ? t.failed : t[outcome];
  return page(lang, t.title, `<h1>${esc(t.title)}</h1><p>${esc(text)}</p>`);
}

/** Test server only: stands in for the bank, and says so. */
export function testCheckPage(state: string, purpose: AgeCheckPurpose, lang: PageLang): string {
  const nl = lang === 'nl';
  const warn = nl
    ? 'TEST. Dit is geen echte controle: op de testserver kies je zelf wat de bank zou antwoorden. Echte leden doen dit met hun bank (iDIN of itsme).'
    : "TEST. This isn't a real check: on the test server you choose what the bank would answer. Real members do this with their bank (iDIN or itsme).";
  const whose = purpose === 'member' ? (nl ? 'Geboortedatum volgens de bank' : 'Date of birth, as the bank has it') : nl ? 'Geboortedatum van de ouder, volgens de bank' : "The parent's date of birth, as the bank has it";
  const field = `<label>${whose}<input type="date" name="birthDate" required></label>`;
  const person = `<label>${nl ? 'Testpersoon (dezelfde naam = dezelfde bank)' : 'Test person (same name = same bank login)'}<input name="person" maxlength="40" placeholder="${nl ? 'bijv. anna' : 'e.g. anna'}"></label>`;
  const title = nl ? 'Leeftijd controleren (test)' : 'Age check (test)';
  return page(
    lang,
    title,
    `<h1>${esc(title)}</h1><p class="test">${esc(warn)}</p>
<form method="get" action="/age-check/test/answer">
<input type="hidden" name="state" value="${esc(state)}">
${field}
${person}
<button type="submit">${nl ? 'Doorgaan' : 'Continue'}</button>
</form>`,
  );
}

/** No scripts at all; the test form may submit to this server only. */
export const AGE_CHECK_PAGE_CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');
