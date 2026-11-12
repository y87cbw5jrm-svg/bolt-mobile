import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';

/**
 * Small key-value store. On phones it uses the keychain / keystore, because it
 * holds the member's login token. The web build (previews only) falls back to
 * localStorage.
 */
export async function load(key: string): Promise<string | null> {
  if (Platform.OS === 'web') {
    try {
      return globalThis.localStorage?.getItem(key) ?? null;
    } catch {
      return null;
    }
  }
  return SecureStore.getItemAsync(key);
}

export async function remove(key: string): Promise<void> {
  if (Platform.OS === 'web') {
    try {
      globalThis.localStorage?.removeItem(key);
    } catch {
      // Nothing stored.
    }
    return;
  }
  await SecureStore.deleteItemAsync(key);
}

export async function save(key: string, value: string): Promise<void> {
  if (Platform.OS === 'web') {
    try {
      globalThis.localStorage?.setItem(key, value);
    } catch {
      // Private browsing: the session lasts until the tab closes.
    }
    return;
  }
  await SecureStore.setItemAsync(key, value);
}
