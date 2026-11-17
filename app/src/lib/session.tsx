import { useLocales } from 'expo-localization';
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { AppState, Platform } from 'react-native';
import { ApiError, createApi, type Api, type Gender, type LoginResult, type MemberStatus, type Pricing } from './api';
import { COPY, langFor, type Copy } from './copy';
import type { Lang } from './format';
import { pushToken } from './notifications';
import { readSavedStatus } from './saved-status';
import { load, remove, save } from './storage';

const STORAGE_KEY = 'bolt.session.v1';
/** The language the member chose in the app; when absent, the app follows the phone's language. */
const LANG_KEY = 'bolt.lang.v1';
/**
 * The last status the server sent, kept on the phone so the home screen has numbers the moment the app opens:
 * on a slow line (32 kbit/s) or with no connection, asking the server takes a while or fails. Bump the version
 * when the status gets a field the screens can't do without.
 */
const STATUS_KEY = 'bolt.status.v2';
/** The phone's keychain is for small values: a status that's somehow bigger than this just isn't kept. */
const STATUS_MAX_CHARS = 1800;

export const API_URL = process.env.EXPO_PUBLIC_API_URL ?? 'http://127.0.0.1:3000';

// Release builds on phones talk to BOLT over HTTPS only. Plain HTTP is for development builds, and for the web
// preview against a server on the same computer or local network.
const LOCAL_HTTP = /^http:\/\/(localhost|127\.0\.0\.1|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+)(:\d+)?(\/|$)/;
const webPreview = Platform.OS === 'web' && LOCAL_HTTP.test(API_URL);
if (!__DEV__ && !API_URL.startsWith('https://') && !webPreview) {
  throw new Error('EXPO_PUBLIC_API_URL must use https:// in release builds.');
}

// One member per install, so the token, the saved session and the client live at module level.
const auth = { token: null as string | null, session: null as StoredSession | null };
// Set by the provider: what to do when the server no longer accepts this phone's login.
const hooks = { onUnauthorized: null as (() => void) | null };
const api = createApi(API_URL, () => auth.token, undefined, { onUnauthorized: () => hooks.onUnauthorized?.() });

/** Shown until the server's prices arrive; the backend's defaults. */
const DEFAULT_PRICING: Pricing = { currency: 'EUR', esimPriceCents: 500, premiumPriceCents: 2000, premiumDataMb: 10_000, physicalSimPriceCents: 750, replacementPriceCents: 500, replacementDelayHours: 24 };

/** What the app keeps on the phone between launches. */
export interface StoredSession {
  token: string;
  memberId: string;
  /** Set once the eSIM exists (after the one-time payment). */
  activationCode: string | null;
  esimInstalled: boolean;
}

interface SessionValue {
  ready: boolean;
  session: StoredSession | null;
  status: MemberStatus | null;
  pricing: Pricing;
  api: Api;
  lang: Lang;
  t: Copy;
  signup(birthDate: string, gender: Gender, country: string): Promise<void>;
  login(result: LoginResult): Promise<void>;
  /** Forget the account on this phone (after deleting it). */
  forget(): Promise<void>;
  refresh(): Promise<void>;
  /** The last refresh couldn't reach BOLT: the numbers on screen are the last ones received. */
  offline: boolean;
  /**
   * This phone was signed out by the server: the member logged in on another phone, or the account was deleted
   * (by the member elsewhere, or by a parent withdrawing consent). Shown once on the welcome and login screens.
   */
  signedOut: boolean;
  setStatus(status: MemberStatus): void;
  markEsimInstalled(): Promise<void>;
  /** A recovery code to show the member once (after sign-up, a recovery login or asking for a new one). Never saved. */
  recoveryCode: string | null;
  showRecoveryCode(code: string): void;
  clearRecoveryCode(): void;
  /** Ask for notifications on this phone and register it. Returns whether they're on. */
  enableNotifications(): Promise<boolean>;
  /** The language the member chose in the app, or null to follow the phone. */
  languageChoice: Lang | null;
  setLanguage(choice: Lang | null): Promise<void>;
}

const SessionContext = createContext<SessionValue | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);
  const [session, setSession] = useState<StoredSession | null>(null);
  const [status, setStatus] = useState<MemberStatus | null>(null);
  const [pricing, setPricing] = useState<Pricing>(DEFAULT_PRICING);
  const [recoveryCode, setRecoveryCode] = useState<string | null>(null);
  const [offline, setOffline] = useState(false);
  const [signedOut, setSignedOut] = useState(false);
  const [locale] = useLocales();
  const [languageChoice, setLanguageChoice] = useState<Lang | null>(null);
  const lang = languageChoice ?? langFor(locale?.languageCode);

  // Keep the latest status on the phone (see STATUS_KEY). Only written when it changed.
  const lastSaved = useRef<string | null>(null);
  useEffect(() => {
    if (!status || !auth.token) return;
    const text = JSON.stringify(status);
    if (text === lastSaved.current || text.length > STATUS_MAX_CHARS) return;
    lastSaved.current = text;
    void save(STATUS_KEY, text).catch(() => undefined);
  }, [status]);

  const persist = useCallback(async (next: StoredSession) => {
    auth.token = next.token;
    auth.session = next;
    setSession(next);
    await save(STORAGE_KEY, JSON.stringify(next));
  }, []);

  const refresh = useCallback(async () => {
    if (!auth.token) return;
    try {
      const fresh = await api.me();
      setStatus(fresh);
      setOffline(false);
      // The activation code appears once the paid eSIM exists, and changes after a replacement:
      // keep it on the phone, and a new code still has to be installed.
      const code = fresh.esim.activationCode;
      if (code && auth.session && auth.session.activationCode !== code) {
        const replaced = auth.session.activationCode !== null;
        await persist({ ...auth.session, activationCode: code, esimInstalled: replaced ? false : auth.session.esimInstalled });
      }
    } catch (err) {
      // Keep the last known status; screens show their own errors on actions.
      if (err instanceof ApiError && err.code === 'offline') setOffline(true);
    }
  }, [persist]);

  useEffect(() => {
    void (async () => {
      const chosen = await load(LANG_KEY).catch(() => null);
      if (chosen === 'en' || chosen === 'nl') setLanguageChoice(chosen);
      const raw = await load(STORAGE_KEY);
      if (raw) {
        try {
          const stored = JSON.parse(raw) as StoredSession;
          auth.token = stored.token;
          auth.session = stored;
          setSession(stored);
          // The last numbers, until fresh ones arrive.
          const saved = readSavedStatus(await load(STATUS_KEY).catch(() => null), stored.memberId);
          if (saved) setStatus((current) => current ?? saved);
        } catch {
          // Unreadable session: start over as a new member.
        }
      }
      setReady(true);
    })();
    api
      .pricing()
      .then(setPricing)
      .catch(() => {
        // Offline: keep the defaults. The checkout page always shows the real amount.
      });
  }, []);

  // Once the saved login is loaded: check it still works and get fresh numbers, whichever screen the app opens on.
  // (A login that no longer works signs this phone out; see onUnauthorized below.)
  const checkedAtStart = useRef(false);
  useEffect(() => {
    if (!ready || checkedAtStart.current) return;
    checkedAtStart.current = true;
    void refresh();
  }, [ready, refresh]);

  // Coming back to the app (after data ran out, or after paying in the browser) shows fresh numbers.
  // Screens also refresh when they come into focus.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') void refresh();
    });
    return () => sub.remove();
  }, [refresh]);

  const signup = useCallback(
    async (birthDate: string, gender: Gender, country: string) => {
      const result = await api.signup(birthDate, gender, country);
      await persist({ token: result.token, memberId: result.memberId, activationCode: result.esim?.activationCode ?? null, esimInstalled: false });
      setSignedOut(false);
      setStatus(result.status);
      setRecoveryCode(result.recoveryCode);
    },
    [persist],
  );

  const login = useCallback(
    async (result: LoginResult) => {
      const { esim } = result.status;
      // Logging back in: an eSIM that exists is already on a phone.
      await persist({ token: result.token, memberId: result.memberId, activationCode: esim.activationCode, esimInstalled: esim.state === 'ready' });
      setSignedOut(false);
      setStatus(result.status);
      if (result.recoveryCode) setRecoveryCode(result.recoveryCode);
    },
    [persist],
  );

  const forget = useCallback(async () => {
    auth.token = null;
    auth.session = null;
    setSession(null);
    setStatus(null);
    lastSaved.current = null;
    await remove(STORAGE_KEY);
    await remove(STATUS_KEY).catch(() => undefined);
  }, []);

  // The server refused this phone's login: forget it here too, and say why on the next screen. Without this the
  // app would keep showing old numbers while every action failed.
  useEffect(() => {
    hooks.onUnauthorized = () => {
      if (!auth.token) return;
      setSignedOut(true);
      void forget();
    };
    return () => {
      hooks.onUnauthorized = null;
    };
  }, [forget]);

  const markEsimInstalled = useCallback(async () => {
    if (session) await persist({ ...session, esimInstalled: true });
  }, [session, persist]);

  const enableNotifications = useCallback(
    async (inLang: Lang = lang) => {
      try {
        const token = await pushToken();
        if (!token) return false;
        setStatus(await api.setPushToken(token, inLang));
        return true;
      } catch {
        return false;
      }
    },
    [lang],
  );

  const setLanguage = useCallback(
    async (choice: Lang | null) => {
      setLanguageChoice(choice);
      if (choice) await save(LANG_KEY, choice).catch(() => undefined);
      else await remove(LANG_KEY).catch(() => undefined);
      // Notifications come in the app's language: tell BOLT about the new one.
      if (status?.notifications) void enableNotifications(choice ?? langFor(locale?.languageCode));
    },
    [status?.notifications, enableNotifications, locale?.languageCode],
  );

  const value: SessionValue = {
    ready,
    session,
    status,
    pricing,
    api,
    lang,
    t: COPY[lang],
    signup,
    login,
    forget,
    refresh,
    offline,
    signedOut,
    setStatus,
    markEsimInstalled,
    recoveryCode,
    showRecoveryCode: setRecoveryCode,
    clearRecoveryCode: () => setRecoveryCode(null),
    enableNotifications: () => enableNotifications(),
    languageChoice,
    setLanguage,
  };
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error('useSession must be used inside SessionProvider');
  return value;
}
