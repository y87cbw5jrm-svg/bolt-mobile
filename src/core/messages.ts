/**
 * Service texts. They carry no sponsor content: marketing by SMS needs prior
 * opt-in (Telecommunicatiewet art. 11.7), so sponsored messages stay in the app.
 */
export const SMS = {
  bucketEmpty: "BOLT: Your data is used up. You're still online at 128 kbit/s. Open the BOLT app to get more.",
  paymentFailed: "BOLT: Your payment didn't go through. You're on BOLT free until it does. No fees, and you stay online.",
  paymentRecovered: 'BOLT: Payment received. BOLT premium is back on.',
  recoveryPhoneAdded: 'BOLT: A recovery number was added to your BOLT account. Not you? Contact BOLT.',
} as const;

/** Sent to the current eSIM when a new one is requested, so the real owner can stop a SIM swap. */
export function replacementRequestedSms(when: string): string {
  return `BOLT: A new eSIM was requested for your number. This eSIM stops working on ${when}. Not you? Open the BOLT app, log in with a code sent to this number and stop it.`;
}

export type Lang = 'en' | 'nl';

export function loginCodeSms(code: string, lang: Lang): string {
  return lang === 'nl'
    ? `BOLT: Je inlogcode is ${code}. Hij werkt 10 minuten. Niet aangevraagd? Negeer dit bericht.`
    : `BOLT: Your login code is ${code}. It works for 10 minutes. Didn't ask for it? Ignore this message.`;
}

export function recoveryCodeSms(code: string, lang: Lang): string {
  return lang === 'nl'
    ? `BOLT: Je code om dit nummer als herstelnummer toe te voegen is ${code}. Hij werkt 10 minuten.`
    : `BOLT: Your code to add this number as a recovery number is ${code}. It works for 10 minutes.`;
}
