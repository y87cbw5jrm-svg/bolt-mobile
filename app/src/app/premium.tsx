import * as Clipboard from 'expo-clipboard';
import { router } from 'expo-router';
import * as WebBrowser from 'expo-web-browser';
import { useState } from 'react';
import { Pressable, Share, View } from 'react-native';
import { Button, Card, Notice, Row, Screen, Txt } from '../components/ui';
import { ApiError, type PremiumStart } from '../lib/api';
import { formatDay, formatEuros, formatMb } from '../lib/format';
import { useSession } from '../lib/session';
import { usePalette } from '../lib/theme';

export default function Premium() {
  const { t, lang, api, status, pricing, refresh, setStatus } = useSession();
  const { colors } = usePalette();
  const [busy, setBusy] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [parentLink, setParentLink] = useState<PremiumStart | null>(null);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const premium = status?.plan === 'premium';
  const until = status?.premiumUntil ? formatDay(status.premiumUntil, lang) : null;
  const price = formatEuros(pricing.premiumPriceCents, lang);

  async function pay() {
    setBusy(true);
    setMessage(null);
    try {
      const start = await api.startPremium();
      if (start.payer === 'parent') {
        setParentLink(start);
        return;
      }
      await WebBrowser.openBrowserAsync(start.checkoutUrl);
      await waitForPremium();
    } catch (err) {
      setMessage(err instanceof ApiError && err.code === 'offline' ? t.common.offline : t.common.genericError);
    } finally {
      setBusy(false);
    }
  }

  /** The payment provider tells the backend; give it a little while after the browser closes. */
  async function waitForPremium() {
    setWaiting(true);
    for (let i = 0; i < 10; i++) {
      const fresh = await api.me().catch(() => null);
      if (fresh) setStatus(fresh);
      if (fresh?.plan === 'premium') break;
      await new Promise((r) => setTimeout(r, 3000));
    }
    setWaiting(false);
  }

  async function cancel() {
    setBusy(true);
    try {
      const next = await api.cancelPremium();
      setStatus(next);
      setConfirmCancel(false);
      setMessage(next.premiumUntil ? t.premium.cancelled(formatDay(next.premiumUntil, lang)) : null);
    } catch {
      setMessage(t.common.genericError);
    } finally {
      setBusy(false);
      void refresh();
    }
  }

  return (
    <Screen>
      <Row style={{ justifyContent: 'space-between' }}>
        <Txt variant="display">{t.premium.title}</Txt>
        <Pressable accessibilityRole="button" onPress={() => router.back()} hitSlop={12}>
          <Txt variant="label">{t.common.close}</Txt>
        </Pressable>
      </Row>

      {premium ? (
        <>
          <Card>
            <Txt variant="title">{until ? t.premium.activeUntil(until) : t.premium.title}</Txt>
            {status?.subscription === 'active' && until ? (
              <Txt variant="small" tone="muted">
                {t.premium.renews(until)}
              </Txt>
            ) : null}
          </Card>
          {message ? <Notice>{message}</Notice> : null}
          {status?.subscription === 'active' || status?.subscription === 'past_due' ? (
            confirmCancel ? (
              <Notice tone="bad">
                <Txt variant="small">{t.premium.cancelConfirm(until ?? '')}</Txt>
                <Button label={t.premium.cancelYes} onPress={cancel} loading={busy} />
                <Button label={t.premium.cancelNo} kind="ghost" onPress={() => setConfirmCancel(false)} />
              </Notice>
            ) : (
              <Button label={t.premium.cancel} kind="ghost" onPress={() => setConfirmCancel(true)} />
            )
          ) : null}
        </>
      ) : (
        <>
          {status?.subscription === 'past_due' ? <Notice tone="bad">{t.premium.pastDue}</Notice> : null}
          <Txt variant="title">{t.premium.price(price)}</Txt>
          <View style={{ gap: 10 }}>
            {t.premium.points(formatMb(pricing.premiumDataMb, lang)).map((point) => (
              <Row key={point} style={{ alignItems: 'flex-start' }}>
                <View style={{ width: 10, height: 10, borderRadius: 2, marginTop: 7, backgroundColor: colors.volt }} />
                <Txt style={{ flex: 1 }}>{point}</Txt>
              </Row>
            ))}
          </View>

          {parentLink ? (
            <Card>
              <Txt variant="bodyStrong">{t.premium.parentTitle}</Txt>
              <Txt variant="small">{t.premium.parentBody}</Txt>
              <Txt variant="mono" selectable>
                {parentLink.checkoutUrl}
              </Txt>
              <Button label={t.premium.share} kind="volt" onPress={() => void Share.share({ message: t.premium.shareMessage(price, parentLink.checkoutUrl) })} />
              <Button
                label={copied ? t.premium.copied : t.premium.copyLink}
                kind="ghost"
                onPress={async () => {
                  await Clipboard.setStringAsync(parentLink.checkoutUrl);
                  setCopied(true);
                }}
              />
            </Card>
          ) : (
            <Button label={t.premium.continue} kind="volt" onPress={pay} loading={busy} />
          )}

          {waiting ? <Notice>{t.premium.waiting}</Notice> : null}
          {message ? <Notice tone="bad">{message}</Notice> : null}
        </>
      )}
    </Screen>
  );
}
