/**
 * Texts to numbers outside BOLT's network, such as a member's recovery number.
 * Texts to a BOLT SIM go through the MVNE (NetworkGateway.sendServiceSms).
 * An adapter for an SMS provider implements this interface.
 */
export interface SmsSender {
  send(toE164: string, text: string): Promise<void>;
}

/** Records texts instead of sending them. For development and tests. */
export class FakeSms implements SmsSender {
  readonly sent: { to: string; text: string }[] = [];
  down = false;

  async send(to: string, text: string) {
    if (this.down) throw new Error('SMS provider unavailable');
    this.sent.push({ to, text });
  }
}
