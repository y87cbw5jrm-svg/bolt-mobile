/**
 * App notifications for service events. They carry no sponsor content, and
 * BOLT sends no texts: notifications are free and need no phone number.
 */
export type Lang = 'en' | 'nl';

export type Notice =
  | { kind: 'bucketEmpty' }
  | { kind: 'fallbackEmpty' }
  | { kind: 'paymentFailed' }
  | { kind: 'paymentRecovered' }
  | { kind: 'replacementRequested'; when: string }
  | { kind: 'loggedInElsewhere' };

const TEXT: Record<Lang, (n: Notice) => { title: string; body: string }> = {
  en: (n) => {
    switch (n.kind) {
      case 'bucketEmpty':
        return { title: 'Your data is used up', body: "You're still online at 128 kbit/s. Open BOLT to get more." };
      case 'fallbackEmpty':
        return { title: "You're on 32 kbit/s now", body: 'Messages and notifications still get through. Answer a quick poll or watch a message in BOLT to get back up to speed.' };
      case 'paymentFailed':
        return { title: "Your payment didn't go through", body: "You're on BOLT free until it does. No fees, and you stay online." };
      case 'paymentRecovered':
        return { title: 'Payment received', body: 'BOLT premium is back on.' };
      case 'replacementRequested':
        return {
          title: 'New eSIM requested',
          body: `A new eSIM was requested for your BOLT account. This eSIM stops working on ${n.when}. Not you? Open BOLT, log in with your passkey or recovery code, and stop it.`,
        };
      case 'loggedInElsewhere':
        return { title: 'BOLT was opened on another phone', body: 'Your account was logged in on another phone. Not you? Log in again with your passkey or recovery code.' };
    }
  },
  nl: (n) => {
    switch (n.kind) {
      case 'bucketEmpty':
        return { title: 'Je data is op', body: 'Je bent nog online met 128 kbit/s. Open BOLT voor meer.' };
      case 'fallbackEmpty':
        return { title: 'Je zit nu op 32 kbit/s', body: 'Berichten en meldingen komen nog door. Beantwoord een korte poll of kijk een bericht in BOLT om weer op snelheid te komen.' };
      case 'paymentFailed':
        return { title: 'Je betaling is niet gelukt', body: 'Tot die binnen is zit je op BOLT free. Zonder extra kosten, en je blijft online.' };
      case 'paymentRecovered':
        return { title: 'Betaling ontvangen', body: 'BOLT premium staat weer aan.' };
      case 'replacementRequested':
        return {
          title: 'Nieuwe eSIM aangevraagd',
          body: `Er is een nieuwe eSIM aangevraagd voor je BOLT-account. Deze eSIM stopt op ${n.when}. Was jij dit niet? Open BOLT, log in met je passkey of herstelcode en stop het.`,
        };
      case 'loggedInElsewhere':
        return { title: 'BOLT is geopend op een andere telefoon', body: 'Er is ingelogd op je account op een andere telefoon. Was jij dit niet? Log opnieuw in met je passkey of herstelcode.' };
    }
  },
};

export function noticeText(notice: Notice, lang: Lang): { title: string; body: string } {
  return TEXT[lang](notice);
}
