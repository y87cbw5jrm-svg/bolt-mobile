import { Redirect } from 'expo-router';
import { useSession } from '../lib/session';

/** Send the member to the right first screen. */
export default function Index() {
  const { ready, session } = useSession();
  if (!ready) return null;
  if (!session) return <Redirect href="/welcome" />;
  if (!session.activationCode) return <Redirect href="/order" />;
  if (!session.esimInstalled) return <Redirect href="/esim" />;
  return <Redirect href="/home" />;
}
