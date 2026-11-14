export type Connection = 'wifi' | 'mobile' | 'unknown';

/**
 * How the phone is connected, from expo-network's state type ("WIFI", "CELLULAR", ...). Sponsored
 * videos play only on 'wifi'. 'unknown' while the phone hasn't said yet; treat it like mobile data.
 * A VPN could run over either, so it counts as mobile data. The web preview runs on a computer: Wi-Fi.
 */
export function connectionOf(platform: string, type: string | undefined): Connection {
  if (platform === 'web') return 'wifi';
  if (type === 'WIFI' || type === 'ETHERNET') return 'wifi';
  if (type === undefined || type === 'UNKNOWN') return 'unknown';
  return 'mobile';
}
