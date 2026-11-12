import { useLocales } from 'expo-localization';
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { AppState } from 'react-native';
import { createApi, type Api, type MemberStatus } from './api';
import { COPY, langFor, type Copy } from './copy';
import type { Lang } from './format';
import { load, save } from './storage';

const STORAGE_KEY = 'bolt.session.v1';
export const API_URL = process.env.EXPO_PUBLIC_API_URL ?? 'http://127.0.0.1:3000';

// One member per install, so the token and the client live at module level.
const auth = { token: null as string | null };
const api = createApi(API_URL, () => auth.token);

/** What the app keeps on the phone between launches. */
export interface StoredSession {
  token: string;
  memberId: string;
  activationCode: string;
  esimInstalled: boolean;
}

interface SessionValue {
  ready: boolean;
  session: StoredSession | null;
  status: MemberStatus | null;
  api: Api;
  lang: Lang;
  t: Copy;
  signup(birthDate: string): Promise<void>;
  refresh(): Promise<void>;
  setStatus(status: MemberStatus): void;
  markEsimInstalled(): Promise<void>;
}

const SessionContext = createContext<SessionValue | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);
  const [session, setSession] = useState<StoredSession | null>(null);
  const [status, setStatus] = useState<MemberStatus | null>(null);
  const [locale] = useLocales();
  const lang = langFor(locale?.languageCode);

  const persist = useCallback(async (next: StoredSession) => {
    auth.token = next.token;
    setSession(next);
    await save(STORAGE_KEY, JSON.stringify(next));
  }, []);

  const refresh = useCallback(async () => {
    if (!auth.token) return;
    try {
      setStatus(await api.me());
    } catch {
      // Keep the last known status; screens show their own errors on actions.
    }
  }, []);

  useEffect(() => {
    void (async () => {
      const raw = await load(STORAGE_KEY);
      if (raw) {
        try {
          const stored = JSON.parse(raw) as StoredSession;
          auth.token = stored.token;
          setSession(stored);
        } catch {
          // Unreadable session: start over as a new member.
        }
      }
      setReady(true);
    })();
  }, []);

  // Coming back to the app (after data ran out, or after paying in the browser) shows fresh numbers.
  // Screens also refresh when they come into focus.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') void refresh();
    });
    return () => sub.remove();
  }, [refresh]);

  const signup = useCallback(
    async (birthDate: string) => {
      const result = await api.signup(birthDate);
      await persist({ token: result.token, memberId: result.memberId, activationCode: result.esim.activationCode, esimInstalled: false });
      setStatus(result.status);
    },
    [persist],
  );

  const markEsimInstalled = useCallback(async () => {
    if (session) await persist({ ...session, esimInstalled: true });
  }, [session, persist]);

  const value: SessionValue = {
    ready,
    session,
    status,
    api,
    lang,
    t: COPY[lang],
    signup,
    refresh,
    setStatus,
    markEsimInstalled,
  };
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error('useSession must be used inside SessionProvider');
  return value;
}
