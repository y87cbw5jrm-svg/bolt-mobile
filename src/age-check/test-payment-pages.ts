import type { TestCheckout } from '../gateways/payments.js';
import { esc, page, type PageLang } from './pages.js';

/** Test server only: stands in for the payment provider's page, and says so. */
export function testPaymentPage(token: string, c: TestCheckout, lang: PageLang): string {
  const nl = lang === 'nl';
  const amount = `€${c.amountCents % 100 === 0 ? c.amountCents / 100 : (c.amountCents / 100).toFixed(2).replace('.', nl ? ',' : '.')}`;
  const what = c.kind === 'premium' ? (nl ? 'BOLT premium, per maand' : 'BOLT premium, per month') : nl ? 'BOLT-eSIM' : 'BOLT eSIM';
  const title = nl ? 'Betalen (test)' : 'Payment (test)';
  const warn = nl
    ? 'TEST. Dit is geen echte betaling: op de testserver gaat er geen geld over. In de echte app betaal je met iDEAL via Mollie.'
    : 'TEST. This is not a real payment: no money moves on the test server. In the real app you pay with iDEAL through Mollie.';
  const button = (result: 'paid' | 'cancelled', label: string) =>
    `<form method="get" action="/pay/test/answer"><input type="hidden" name="t" value="${esc(token)}"><input type="hidden" name="result" value="${result}"><button type="submit">${esc(label)}</button></form>`;
  return page(
    lang,
    title,
    `<h1>${esc(title)}</h1><p class="test">${esc(warn)}</p><p>${esc(what)}: <b>${esc(amount)}</b></p>` +
      button('paid', nl ? `${amount} betalen (test)` : `Pay ${amount} (test)`) +
      button('cancelled', nl ? 'Annuleren' : 'Cancel'),
  );
}

export function testPaymentDonePage(paid: boolean, lang: PageLang): string {
  const nl = lang === 'nl';
  const title = nl ? 'Betalen (test)' : 'Payment (test)';
  const text = paid
    ? nl
      ? 'Betaald (test). Ga terug naar de BOLT-app.'
      : 'Paid (test). Go back to the BOLT app.'
    : nl
      ? 'Geannuleerd. Ga terug naar de BOLT-app om het opnieuw te proberen.'
      : 'Cancelled. Go back to the BOLT app to try again.';
  return page(lang, title, `<h1>${esc(title)}</h1><p>${esc(text)}</p>`);
}
