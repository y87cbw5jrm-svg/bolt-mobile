/**
 * App notifications. Free to send, unlike texts, and they reach whichever phone
 * is logged in to the account. An adapter per push service implements this.
 */
export interface PushSender {
  send(token: string, message: { title: string; body: string }): Promise<void>;
}

/** Records notifications instead of sending them. For development and tests. */
export class FakePush implements PushSender {
  readonly sent: { token: string; title: string; body: string }[] = [];
  down = false;

  async send(token: string, message: { title: string; body: string }) {
    if (this.down) throw new Error('Push service unavailable');
    this.sent.push({ token, ...message });
  }
}

/** A device the push service says no longer exists: the token should be forgotten. */
export class DeviceGoneError extends Error {}

/**
 * Expo's push service (free; it forwards to Apple and Google). The app gets an
 * ExponentPushToken from expo-notifications and registers it with BOLT.
 * https://docs.expo.dev/push-notifications/sending-notifications/
 */
export class ExpoPush implements PushSender {
  constructor(private readonly opts: { accessToken?: string; fetchImpl?: typeof fetch } = {}) {}

  async send(token: string, message: { title: string; body: string }) {
    const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json' };
    if (this.opts.accessToken) headers.authorization = `Bearer ${this.opts.accessToken}`;
    const res = await (this.opts.fetchImpl ?? fetch)('https://exp.host/--/api/v2/push/send', {
      method: 'POST',
      headers,
      body: JSON.stringify({ to: token, title: message.title, body: message.body, sound: 'default' }),
    });
    if (!res.ok) throw new Error(`Expo push: HTTP ${res.status}`);
    const body = (await res.json()) as { data?: { status: string; message?: string; details?: { error?: string } } };
    if (body.data?.status !== 'ok') {
      if (body.data?.details?.error === 'DeviceNotRegistered') throw new DeviceGoneError('Device no longer registered');
      throw new Error(`Expo push: ${body.data?.message ?? 'not accepted'}`);
    }
  }
}

/** Expo push tokens look like ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]. */
export const EXPO_TOKEN = /^Expo(nent)?PushToken\[[A-Za-z0-9_-]{10,100}\]$/;
