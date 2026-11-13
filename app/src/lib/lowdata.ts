import { NetworkStateType, useNetworkState } from 'expo-network';
import { useSession } from './session';

/**
 * Low-data mode: the line is at the 32 kbit/s floor and the phone is on mobile data. Then the app
 * shows only quick polls (a few kilobytes each) to get data again, and loads nothing heavy: no
 * videos, no sponsored-month offers. On Wi-Fi everything works as usual.
 */
export function useLowData(): boolean {
  const { status } = useSession();
  const net = useNetworkState();
  const onWifi = net.type === NetworkStateType.WIFI || net.type === NetworkStateType.ETHERNET;
  return status?.profile === 'FLOOR_32K' && !onWifi;
}
