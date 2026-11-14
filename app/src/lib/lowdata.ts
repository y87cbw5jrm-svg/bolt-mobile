import { useNetworkState } from 'expo-network';
import { Platform } from 'react-native';
import { connectionOf, type Connection } from './connection';
import { useSession } from './session';

/**
 * How the phone is connected. Sponsored videos (ad-network ads, BOLT's own messages and the message
 * that starts a sponsored month) play only on Wi-Fi: a video can take more data to watch than it
 * earns, so on mobile data the app offers polls, which take a few kilobytes.
 */
export function useConnection(): Connection {
  const net = useNetworkState();
  return connectionOf(Platform.OS, net.type);
}

/**
 * Low-data mode: the line is at the 32 kbit/s floor and the phone isn't on Wi-Fi. Then the app
 * fetches as little as it can: quick polls only, and poll answers come back in brief.
 */
export function useLowData(): boolean {
  const { status } = useSession();
  const connection = useConnection();
  return status?.profile === 'FLOOR_32K' && connection !== 'wifi';
}
