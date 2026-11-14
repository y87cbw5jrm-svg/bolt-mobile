import { Redirect, router, useFocusEffect } from 'expo-router';
import * as WebBrowser from 'expo-web-browser';
import { useCallback, useState } from 'react';
import { Pressable, Share, View } from 'react-native';
import { Button, Notice, Row, Screen, Txt } from '../components/ui';
import { ApiError, type MemberStatus } from '../lib/api';
import { formatEuros } from '../lib/format';
import { useSession } from '../lib/session';
import { usePalette } from '../lib/theme';

/** The one-time eSIM payment, between sign-up and installing the eSIM. */
export default function Order() {
  const { t, lang, api, session, status, pricing, refresh, setStatus } = useSession();
  const { colors } = usePalette();
  const [agreed, setAgreed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);

  const price = formatEuros(status?.esim.priceCents ?? pricing.esimPriceCents, lang);

  const next = useCallback(
    async (fresh: MemberStatus | null) => {
      if (fresh?.esim.state !== 'ready') return false;
      await refresh(); // saves the activation code on the phone
      router.replace('/esim');
      return true;
    },
    [refresh],
  );

  // Coming back from the payment page (or a parent paying elsewhere) moves on by itself.
  useFocusEffect(
    useCallback(() => {
      void api
        .me()
        .then((fresh) => {
          setStatus(fresh);
          return next(fresh);
        })
        .catch(() => undefined);
    }, [api, setStatus, next]),
  );

  if (!session) return <Redirect href="/welcome" />;
  if (session.activationCode) return <Redirect href="/esim" />;

  /** The payment provider tells the backend; then the eSIM is created. Check for a while. */
  async function waitForEsim() {
    setWaiting(true);
    for (let i = 0; i < 20; i++) {
      const fresh = await api.me().catch(() => null);
      if (fresh) setStatus(fresh);
      if (await next(fresh)) return;
      await new Promise((r) => setTimeout(r, 3000));
    }
    setWaiting(false);
  }

  async function startOrder(): Promise<string | null> {
    setError(null);
    try {
      return (await api.orderEsim()).checkoutUrl;
    } catch (err) {
      if (err instanceof ApiError && err.code === 'already_ordered') {
        await waitForEsim();
        return null;
      }
      setError(err instanceof ApiError && err.code === 'offline' ? t.common.offline : t.order.paymentsDown);
      return null;
    }
  }

  async function pay() {
    setBusy(true);
    const url = await startOrder();
    if (url) {
      await WebBrowser.openBrowserAsync(url);
      await waitForEsim();
    }
    setBusy(false);
  }

  /** Under 16: share the parent link. The parent agrees and pays; the eSIM then appears here (see useFocusEffect). */
  async function sendToParent() {
    setBusy(true);
    setError(null);
    try {
      const { url } = await api.parentLink();
      await Share.share({ message: t.order.parentShare(url) });
      setSent(true);
      void waitForEsim();
    } catch (err) {
      setError(err instanceof ApiError && err.code === 'offline' ? t.common.offline : t.common.genericError);
    } finally {
      setBusy(false);
    }
  }

  async function askParent() {
    setBusy(true);
    const url = await startOrder();
    if (url) await Share.share({ message: t.order.shareMessage(price, url) });
    setBusy(false);
  }

  const provisioning = status?.esim.state === 'provisioning';

  return (
    <Screen>
      <Txt variant="display">{t.order.title}</Txt>
      <Txt>{t.order.body(price)}</Txt>
      <View style={{ gap: 10 }}>
        {t.order.included.map((line) => (
          <Row key={line} style={{ alignItems: 'flex-start' }}>
            <View style={{ width: 10, height: 10, borderRadius: 2, marginTop: 7, backgroundColor: colors.volt }} />
            <Txt style={{ flex: 1 }}>{line}</Txt>
          </Row>
        ))}
      </View>

      {status?.lineClosed ? <Notice>{t.order.lineClosed}</Notice> : null}

      {provisioning ? (
        <Notice>{t.order.provisioning}</Notice>
      ) : status?.parentConsent === 'needed' ? (
        <>
          <Notice>{t.order.parentNeeded}</Notice>
          <Button label={t.order.sendToParent} kind="volt" onPress={sendToParent} loading={busy} />
          {sent ? (
            <Txt variant="small" tone="muted">
              {t.order.parentSent}
            </Txt>
          ) : null}
        </>
      ) : (
        <>
          <Pressable
            accessibilityRole="checkbox"
            accessibilityState={{ checked: agreed }}
            onPress={() => setAgreed(!agreed)}
            style={{ flexDirection: 'row', gap: 12, alignItems: 'flex-start' }}
          >
            <View
              style={{
                width: 24,
                height: 24,
                borderRadius: 6,
                borderWidth: 2,
                borderColor: colors.ink,
                backgroundColor: agreed ? colors.ink : 'transparent',
                alignItems: 'center',
                justifyContent: 'center',
                marginTop: 1,
              }}
            >
              {agreed ? <Txt variant="small" style={{ color: colors.bg, lineHeight: 18 }}>✓</Txt> : null}
            </View>
            <Txt variant="small" style={{ flex: 1 }}>
              {t.order.consent}
            </Txt>
          </Pressable>

          <Button label={t.order.pay(price)} kind="volt" onPress={pay} loading={busy} disabled={!agreed} />
          {status?.isMinor ? <Button label={t.order.askParent} kind="ghost" onPress={askParent} disabled={!agreed || busy} /> : null}
          <Txt variant="small" tone="muted">
            {t.order.payHint}
          </Txt>
        </>
      )}

      {waiting && !provisioning ? <Notice>{t.order.waiting}</Notice> : null}
      {error ? <Notice tone="bad">{error}</Notice> : null}
    </Screen>
  );
}
