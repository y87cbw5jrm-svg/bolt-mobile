import { Redirect, router, useFocusEffect } from 'expo-router';
import { useCallback, useState } from 'react';
import { Pressable, View } from 'react-native';
import { Button, Card, Logo, Meter, Notice, Row, Screen, Txt } from '../components/ui';
import { formatDayTime, formatEuros, formatMb } from '../lib/format';
import { useSession } from '../lib/session';
import { usePalette } from '../lib/theme';

export default function Home() {
  const { t, lang, session, status, pricing, refresh } = useSession();
  const { colors } = usePalette();
  const [refreshing, setRefreshing] = useState(false);

  useFocusEffect(
    useCallback(() => {
      void refresh();
    }, [refresh]),
  );

  const pull = useCallback(async () => {
    setRefreshing(true);
    await refresh();
    setRefreshing(false);
  }, [refresh]);

  if (!session) return <Redirect href="/welcome" />;
  if (!session.activationCode) return <Redirect href="/order" />;

  const premium = status?.plan === 'premium';
  const profile = status ? t.home.profiles[status.profile] : null;
  const reward = status?.rewardMbPerMessage ?? 50;

  return (
    <Screen onRefresh={pull} refreshing={refreshing}>
      <Row style={{ justifyContent: 'space-between', paddingTop: 4 }}>
        <Logo width={84} />
        <Row>
          <View style={{ backgroundColor: premium ? colors.volt : colors.surface, borderRadius: 999, paddingHorizontal: 12, paddingVertical: 5 }}>
            <Txt variant="label" tone={premium ? 'onVolt' : 'ink'}>
              {premium ? 'BOLT premium' : 'BOLT free'}
            </Txt>
          </View>
          <Pressable accessibilityRole="button" onPress={() => router.push('/account')} hitSlop={10}>
            <Txt variant="label">{t.home.account}</Txt>
          </Pressable>
        </Row>
      </Row>

      {!session.esimInstalled ? (
        <Notice>
          <Txt variant="small">{t.home.installEsim}</Txt>
          <Button label={t.esim.title} kind="ghost" onPress={() => router.push('/esim')} />
        </Notice>
      ) : null}

      {status?.subscription === 'past_due' ? (
        <Notice tone="bad">
          <Txt variant="small">{t.home.pastDue}</Txt>
          <Button label={t.home.payNow} kind="ghost" onPress={() => router.push('/premium')} />
        </Notice>
      ) : null}
      {status?.renewalPending ? <Notice>{t.home.renewalPending}</Notice> : null}
      {status?.replacement ? <Notice>{t.home.replacementWaiting(formatDayTime(status.replacement.effectiveAt, lang))}</Notice> : null}
      {status && status.boltNumber && !status.recoveryPhone ? (
        <Notice>
          <Txt variant="small">{t.home.addRecovery}</Txt>
          <Button label={t.home.addRecoveryCta} kind="ghost" onPress={() => router.push('/account')} />
        </Notice>
      ) : null}

      <Card>
        <Txt variant="label" tone="muted">
          {t.home.speedNow}
        </Txt>
        <Txt variant="big">{profile?.speed ?? '…'}</Txt>
        <Txt variant="small" tone="muted">
          {profile?.note ?? ' '}
        </Txt>
        {status && !status.networkSynced ? (
          <Txt variant="small" tone="muted">
            {t.home.syncing}
          </Txt>
        ) : null}
      </Card>

      {status && !premium ? (
        <View style={{ gap: 8 }}>
          <Row style={{ justifyContent: 'space-between' }}>
            <Txt variant="small">{t.home.dataLeft}</Txt>
            <Txt variant="mono">{formatMb(status.bucketMb, lang)}</Txt>
          </Row>
          <Meter value={status.bucketMb} max={Math.max(status.bucketMb, reward * 4)} />
        </View>
      ) : null}

      {status && !premium ? (
        <View style={{ gap: 8 }}>
          <Button
            label={t.home.watch(reward)}
            kind="volt"
            disabled={status.messagesLeftToday <= 0}
            onPress={() => router.push('/message')}
          />
          <Txt variant="small" tone="muted" style={{ textAlign: 'center' }}>
            {status.messagesLeftToday > 0 ? t.home.messagesLeft(status.messagesLeftToday) : t.home.capReached}
          </Txt>
        </View>
      ) : null}

      <Button label={premium ? t.home.managePremium : t.home.goPremium(formatEuros(pricing.premiumPriceCents, lang))} kind="ghost" onPress={() => router.push('/premium')} />

      <Txt variant="small" tone="muted">
        {t.home.promise}
      </Txt>
    </Screen>
  );
}
