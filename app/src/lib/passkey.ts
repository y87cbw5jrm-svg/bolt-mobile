import { Passkey, type PasskeyCreateRequest, type PasskeyGetRequest } from 'react-native-passkey';

/**
 * The phone's own passkeys (Face ID, fingerprint or PIN), kept by Apple or Google and synced to
 * a new phone on the same account. Needs a development build with the app's associated domain
 * (iOS) and Digital Asset Links (Android), served by the BOLT server under /.well-known.
 */
export function passkeysSupported(): boolean {
  try {
    return Passkey.isSupported();
  } catch {
    return false;
  }
}

/** Create a passkey from the server's options; returns the answer to send back. */
export async function createPasskey(options: unknown): Promise<unknown> {
  const result = await Passkey.create(options as PasskeyCreateRequest);
  return { ...result, type: result.type ?? 'public-key', clientExtensionResults: result.clientExtensionResults ?? {} };
}

/** Sign in with a passkey this phone has for BOLT; returns the answer to send back. */
export async function getPasskey(options: unknown): Promise<unknown> {
  const result = await Passkey.get(options as PasskeyGetRequest);
  return { ...result, rawId: result.rawId ?? result.id, type: result.type ?? 'public-key', clientExtensionResults: result.clientExtensionResults ?? {} };
}

/** True when the member closed the passkey sheet themselves: not an error worth showing. */
export function passkeyCancelled(err: unknown): boolean {
  const code = (err as { error?: string; name?: string } | null)?.error ?? (err as { name?: string } | null)?.name;
  return code === 'UserCancelled' || code === 'NotAllowedError' || code === 'AbortError';
}
