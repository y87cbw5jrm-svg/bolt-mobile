/**
 * App notifications for service events. They carry no sponsor content, and
 * BOLT sends no texts: notifications are free and need no phone number.
 */
export type Lang = 'en' | 'nl';

export type Notice =
  | { kind: 'bucketEmpty' }
  | { kind: 'premiumDataUsed'; gb: string }
  | { kind: 'lineFundLow'; days: number }
  | { kind: 'lineClosed' }
  | { kind: 'paymentFailed' }
  | { kind: 'paymentRecovered' }
  | { kind: 'replacementRequested'; when: string }
  | { kind: 'loggedInElsewhere' };

const TEXT: Record<Lang, (n: Notice) => { title: string; body: string }> = {
  en: (n) => {
    switch (n.kind) {
      case 'bucketEmpty':
        return {
          title: 'Your data is used up',
          body: "You're still online at 32 kbit/s: messages and notifications get through. Answer a quick poll in BOLT to get data again.",
        };
      case 'premiumDataUsed':
        return {
          title: 'Your premium data is used up',
          body: `You've used your ${n.gb} GB at full speed. Until your next payment you're on BOLT free: 1 Mbit/s with any data you have, and polls and messages get you more.`,
        };
      case 'lineFundLow':
        return {
          title: 'Keep your BOLT line',
          body: `Your line pays for itself through the polls and messages you do. It has about ${n.days} days left: answer a poll or watch a message to keep it.`,
        };
      case 'lineClosed':
        return {
          title: 'Your BOLT line is closed',
          body: "It wasn't used for a while, so it stopped paying for itself and was closed. Your account is still here: order a new eSIM in the app to come back.",
        };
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
        return {
          title: 'Je data is op',
          body: 'Je blijft online op 32 kbit/s: chatberichten en meldingen komen gewoon binnen. Vul een korte poll in BOLT in voor nieuwe data.',
        };
      case 'premiumDataUsed':
        return {
          title: 'Je premiumdata is op',
          body: `Je hebt je ${n.gb} GB op volle snelheid gebruikt. Tot je volgende betaling zit je op BOLT free: 1 Mbit/s met de data die je nog hebt. Met polls en video's verdien je extra data.`,
        };
      case 'lineFundLow':
        return {
          title: 'Houd je BOLT-eSIM actief',
          body: `Je eSIM blijft actief zolang je polls invult of video's bekijkt. Je hebt nog ongeveer ${n.days} dagen: vul een poll in of bekijk een video om hem actief te houden.`,
        };
      case 'lineClosed':
        return {
          title: 'Je BOLT-eSIM is gestopt',
          body: 'Je hebt hem een tijd niet gebruikt. Je account bestaat nog: bestel in de app een nieuwe eSIM om weer mee te doen.',
        };
      case 'paymentFailed':
        return { title: 'Je betaling is mislukt', body: 'Tot we die ontvangen, zit je op BOLT free. Zonder extra kosten, en je blijft online.' };
      case 'paymentRecovered':
        return { title: 'Betaling ontvangen', body: 'BOLT premium staat weer aan.' };
      case 'replacementRequested':
        return {
          title: 'Nieuwe eSIM aangevraagd',
          body: `Er is een nieuwe eSIM aangevraagd voor je BOLT-account. Deze eSIM stopt op ${n.when}. Was jij dit niet? Open BOLT, log in met je passkey of herstelcode en stop de aanvraag.`,
        };
      case 'loggedInElsewhere':
        return {
          title: 'Ingelogd op een andere telefoon',
          body: 'Er is op een andere telefoon ingelogd op je BOLT-account. Was jij dit niet? Log opnieuw in met je passkey of herstelcode.',
        };
    }
  },
};

export function noticeText(notice: Notice, lang: Lang): { title: string; body: string } {
  return TEXT[lang](notice);
}
