import { Redirect, router, useFocusEffect } from 'expo-router';
import * as WebBrowser from 'expo-web-browser';
import { useCallback, useState } from 'react';
import { Platform, Pressable, Share, View } from 'react-native';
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
  const [checking, setChecking] = useState(false);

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

  /**
   * The payment provider tells the backend; then comes the bank check of age (from 16), or the eSIM. Check for a
   * while: on a phone the payment page has closed by now; on the web it's in another tab, so check longer.
   */
  async function waitForEsim() {
    setWaiting(true);
    const rounds = Platform.OS === 'web' ? 200 : 20;
    for (let i = 0; i < rounds; i++) {
      const fresh = await api.me().catch(() => null);
      if (fresh) setStatus(fresh);
      if (await next(fresh)) return;
      // Paid: the screen now shows the bank check.
      if (fresh?.esim.state === 'age_check') break;
      await new Promise((r) => setTimeout(r, 3000));
    }
    setWaiting(false);
  }

  /**
   * From 16, after paying: the member shows their age with their bank. On a phone the bank's page opens in an
   * in-app browser and this continues when it's closed; on the web it opens in a new tab, so keep checking longer.
   */
  async function checkAge() {
    setBusy(true);
    setError(null);
    let url: string;
    try {
      url = (await api.startAgeCheck()).url;
    } catch (err) {
      const code = err instanceof ApiError ? err.code : '';
      setError(
        code === 'offline' ? t.common.offline : code === 'age_check_limit' ? t.order.ageCheckLimit : code === 'age_check_unavailable' ? t.order.ageCheckDown : t.common.genericError,
      );
      setBusy(false);
      return;
    }
    await WebBrowser.openBrowserAsync(url);
    setBusy(false);
    setChecking(true);
    const rounds = Platform.OS === 'web' ? 200 : 20;
    for (let i = 0; i < rounds; i++) {
      const fresh = await api.me().catch(() => null);
      if (fresh) setStatus(fresh);
      if (await next(fresh)) return;
      // The check ended another way (a parent is needed, or too young): the screen shows what's next.
      if (fresh && fresh.esim.state !== 'age_check' && fresh.esim.state !== 'provisioning') break;
      await new Promise((r) => setTimeout(r, 3000));
    }
    setChecking(false);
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
  const ageCheck = status?.esim.state === 'age_check';
  const tooYoung = status?.esim.state === 'too_young';

  return (
    <Screen>
      <Txt variant="display">{t.order.title}</Txt>
      <Txt>{(status?.esim.priceCents ?? pricing.esimPriceCents) > 0 ? t.order.body(price) : t.order.bodyFree}</Txt>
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
      ) : tooYoung ? (
        <Notice tone="bad">{t.order.tooYoung}</Notice>
      ) : ageCheck && status ? (
        <>
          <Txt variant="title">{t.order.ageCheckTitle}</Txt>
          <Txt>{t.order.ageCheckBody(status.esim.priceCents > 0)}</Txt>
          <Button label={t.order.ageCheckButton} kind="volt" onPress={checkAge} loading={busy} disabled={status.ageCheck.triesLeft === 0} />
          {status.ageCheck.triesLeft === 0 ? (
            <Notice tone="bad">{t.order.ageCheckLimit}</Notice>
          ) : status.ageCheck.triesLeft < 3 ? (
            <Txt variant="small" tone="muted">
              {t.order.ageCheckTries(status.ageCheck.triesLeft)}
            </Txt>
          ) : null}
          {checking ? <Notice>{t.order.ageCheckWaiting}</Notice> : null}
        </>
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

      {waiting && !provisioning && !ageCheck ? <Notice>{t.order.waiting}</Notice> : null}
      {error ? <Notice tone="bad">{error}</Notice> : null}
    </Screen>
  );
}
