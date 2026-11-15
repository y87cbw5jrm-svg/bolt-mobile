import { Redirect, router, useFocusEffect } from 'expo-router';
import * as WebBrowser from 'expo-web-browser';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Offer, PollList } from '../lib/api';
import { Linking, Platform, Pressable, View } from 'react-native';
import { Button, Card, Logo, Meter, Notice, Row, Screen, Txt } from '../components/ui';
import { adsAvailable, showRewardedAd } from '../lib/ads';
import { formatDay, formatDayTime, formatEuros, formatList, formatMb } from '../lib/format';
import { useConnection, useLowData } from '../lib/lowdata';
import { useSession } from '../lib/session';
import { usePalette } from '../lib/theme';

export default function Home() {
  const { t, lang, session, status, pricing, refresh, api, enableNotifications, setStatus } = useSession();
  const { colors } = usePalette();
  const [refreshing, setRefreshing] = useState(false);
  const [offers, setOffers] = useState<Offer[]>([]);
  const [polls, setPolls] = useState<PollList>({ leftToday: 0, blocked: false, blockedUntil: null, polls: [] });
  const [adBusy, setAdBusy] = useState(false);
  const [adNote, setAdNote] = useState<string | null>(null);
  /** The survey company being opened, 'off' while surveys are being turned off, or null. */
  const [surveyBusy, setSurveyBusy] = useState<string | null>(null);
  const [surveyNote, setSurveyNote] = useState<string | null>(null);

  const signedIn = Boolean(session?.activationCode);
  // At 32 kbit/s on mobile data: polls only, nothing heavy.
  const lowData = useLowData();
  // Videos (ads, messages, sponsored-week offers) only on Wi-Fi: on mobile data one can cost more data than it earns.
  const videos = useConnection() === 'wifi';
  const statusLoaded = status !== null;
  const loadOffers = useCallback(async () => {
    if (!signedIn) return;
    // Offers and polls are a bonus: if they don't load, the next visit tries again. Offers (sponsored
    // weeks) start with a video, so they're only fetched on Wi-Fi.
    const [o, p] = await Promise.allSettled([videos ? api.offers() : Promise.resolve([]), api.polls()]);
    if (o.status === 'fulfilled') setOffers(o.value);
    if (p.status === 'fulfilled') setPolls(p.value);
  }, [api, signedIn, videos]);

  // Every visit: fresh numbers. Offers and polls wait until the status is known, so that at 32 kbit/s
  // nothing is fetched that low-data mode would skip; they reload when low-data mode turns on or off.
  useFocusEffect(
    useCallback(() => {
      void refresh();
    }, [refresh]),
  );
  useFocusEffect(
    useCallback(() => {
      if (statusLoaded) void loadOffers();
    }, [statusLoaded, loadOffers]),
  );

  // Once the eSIM is in, ask for notifications (data used up, payments, a new eSIM requested). Once per launch.
  const askedNotifications = useRef(false);
  useEffect(() => {
    if (askedNotifications.current || !session?.esimInstalled || !status || status.notifications) return;
    askedNotifications.current = true;
    void enableNotifications();
  }, [session?.esimInstalled, status, enableNotifications]);

  /** Android's own ad settings, where the advertising ID can be deleted. Falls back to the app's settings. */
  async function openAdSettings() {
    try {
      await Linking.sendIntent('com.google.android.gms.settings.ADS_PRIVACY');
    } catch {
      await Linking.openSettings().catch(() => undefined);
    }
  }

  /** Show an ad-network ad. Google tells BOLT's server when it was watched; the data follows a moment later. */
  async function watchAd() {
    if (!session || !status) return;
    setAdBusy(true);
    setAdNote(null);
    const before = status.bucketMb;
    const ticket = await api.adTicket().catch(() => null);
    const outcome = ticket ? await showRewardedAd(ticket.ticket, status.adAge) : 'unavailable';
    if (outcome === 'earned') {
      setAdNote(t.home.adPending);
      for (let i = 0; i < 6; i++) {
        await new Promise((r) => setTimeout(r, 2000));
        const fresh = await api.me().catch(() => null);
        if (fresh) setStatus(fresh);
        if (fresh && fresh.bucketMb > before) {
          setAdNote(t.message.credited(fresh.bucketMb - before));
          break;
        }
      }
    } else if (outcome === 'unavailable') {
      setAdNote(t.message.noCampaign);
    }
    setAdBusy(false);
  }

  /** Open a company's survey wall in the in-app browser (the first time turns surveys on). Data follows each finished survey. */
  async function openSurveys(company: string) {
    setSurveyBusy(company);
    setSurveyNote(null);
    try {
      const { url } = await api.openSurveys(company);
      await WebBrowser.openBrowserAsync(url);
      setSurveyNote(t.home.surveysDone);
      await refresh();
    } catch {
      setSurveyNote(t.common.genericError);
    } finally {
      setSurveyBusy(null);
    }
  }

  async function closeSurveys() {
    setSurveyBusy('off');
    setSurveyNote(null);
    try {
      setStatus(await api.closeSurveys());
    } catch {
      setSurveyNote(t.common.genericError);
    } finally {
      setSurveyBusy(null);
    }
  }

  const pull = useCallback(async () => {
    setRefreshing(true);
    await Promise.all([refresh(), loadOffers()]);
    setRefreshing(false);
  }, [refresh, loadOffers]);

  if (!session) return <Redirect href="/welcome" />;
  if (!session.activationCode) return <Redirect href="/order" />;

  const premium = status?.plan === 'premium';
  // Full speed on this month's premium data: no sponsored messages or polls until it's used.
  const onPremiumData = status?.profile === 'PREMIUM_MAX';
  const week = status?.sponsoredWeek ?? null;
  const profile = status ? t.home.profiles[status.profile] : null;
  // What the next message gives: it depends on what its sponsor pays. 0 when there's none right now.
  // BOLT's own sponsored messages first; otherwise an ad from the ad network (AdMob), which finds the advertisers.
  const direct = status?.rewardMbPerMessage ?? 0;
  const useAdNetwork = direct === 0 && adsAvailable() && (status?.adRewardMb ?? 0) > 0;
  const reward = useAdNetwork ? (status?.adRewardMb ?? 0) : direct;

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
      {status && status.esim.state === 'ready' && status.passkeys === 0 ? (
        <Notice>
          <Txt variant="small">{t.home.addPasskey}</Txt>
          <Button label={t.home.addPasskeyCta} kind="ghost" onPress={() => router.push('/account')} />
        </Notice>
      ) : null}

      {week ? (
        <View style={{ backgroundColor: colors.volt, borderRadius: 20, padding: 18, gap: 4 }}>
          <Txt variant="bodyStrong" tone="onVolt">
            {t.home.weekFrom(week.sponsor)}
          </Txt>
          <Txt variant="small" tone="onVolt">
            {t.home.weekUntil(formatDay(week.endsAt, lang))}
          </Txt>
        </View>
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

      {status && premium && status.premiumDataMb !== null ? (
        <View style={{ gap: 8 }}>
          <Row style={{ justifyContent: 'space-between' }}>
            <Txt variant="small">{t.home.premiumDataLeft}</Txt>
            <Txt variant="mono">{formatMb(status.premiumDataMb, lang)}</Txt>
          </Row>
          <Meter value={status.premiumDataMb} max={pricing.premiumDataMb} />
          <Txt variant="small" tone="muted">
            {t.home.premiumDataNote}
          </Txt>
        </View>
      ) : null}

      {status && !onPremiumData ? (
        <View style={{ gap: 8 }}>
          <Row style={{ justifyContent: 'space-between' }}>
            <Txt variant="small">{t.home.dataLeft}</Txt>
            <Txt variant="mono">{formatMb(status.bucketMb, lang)}</Txt>
          </Row>
          <Meter value={status.bucketMb} max={Math.max(status.bucketMb, 200)} />
          {status.floorOwedMb > 0 ? (
            <Txt variant="small" tone="muted">
              {t.home.floorOwed(formatMb(status.floorOwedMb, lang))}
            </Txt>
          ) : null}
        </View>
      ) : null}

      {status && !onPremiumData && !week && videos
        ? offers.slice(0, 2).map((offer) => (
            <View key={offer.id} style={{ borderWidth: 2, borderColor: colors.volt, borderRadius: 20, padding: 18, gap: 10 }}>
              <Txt variant="label" tone="muted">
                {t.message.sponsored(offer.sponsor)}
              </Txt>
              <Txt variant="title">{t.home.offerTitle(offer.sponsor)}</Txt>
              <Txt variant="small">{t.home.offerBody(formatMb(offer.mb, lang), offer.days, offer.durationSec)}</Txt>
              <Button
                label={t.home.offerCta(formatMb(offer.mb, lang))}
                kind="volt"
                onPress={() => router.push({ pathname: '/message', params: { offer: offer.id } })}
              />
            </View>
          ))
        : null}

      {status && !onPremiumData && polls.polls.length > 0 ? (
        <View style={{ gap: 10 }}>
          <Txt variant="label" tone="muted">
            {t.home.pollsTitle}
          </Txt>
          {lowData ? <Txt variant="small">{t.home.lowDataPolls}</Txt> : null}
          <Txt variant="small" tone="muted">
            {t.home.pollRule}
          </Txt>
          {polls.leftToday > 0 ? (
            polls.polls.slice(0, 3).map((poll) => (
              <Card key={poll.id}>
                <Txt variant="bodyStrong">{t.home.pollCard(poll.sponsor, poll.questions)}</Txt>
                <Txt variant="small" tone="muted">
                  {t.home.pollBody}
                </Txt>
                <Button
                  label={t.home.pollCta(formatMb(poll.rewardMb, lang))}
                  kind="volt"
                  onPress={() => router.push({ pathname: '/poll', params: { id: poll.id } })}
                />
              </Card>
            ))
          ) : (
            <Txt variant="small" tone="muted">
              {t.home.pollsDone}
            </Txt>
          )}
        </View>
      ) : null}

      {status?.line?.warn ? <Notice tone="bad">{t.home.lineLow(status.line.daysLeft)}</Notice> : null}

      {status && !onPremiumData && polls.blocked ? (
        <Notice tone="bad">{t.poll.blocked(polls.blockedUntil ? formatDayTime(polls.blockedUntil, lang) : null)}</Notice>
      ) : null}

      {status && !onPremiumData && !videos ? <Notice>{t.home.videosWifiOnly}</Notice> : null}

      {status && !onPremiumData && videos ? (
        <View style={{ gap: 8 }}>
          <Button
            label={reward > 0 ? t.home.watch(reward) : t.home.watchPlain}
            kind="volt"
            disabled={status.messagesLeftToday <= 0}
            loading={adBusy}
            onPress={() => (useAdNetwork ? void watchAd() : router.push('/message'))}
          />
          <Txt variant="small" tone="muted" style={{ textAlign: 'center' }}>
            {status.messagesLeftToday > 0 ? t.home.messagesLeft(status.messagesLeftToday) : t.home.capReached}
          </Txt>
          {adNote ? <Notice>{adNote}</Notice> : null}
          {useAdNetwork && Platform.OS === 'android' ? (
            <Notice>
              <Txt variant="small">{t.home.androidAdId}</Txt>
              <Pressable accessibilityRole="link" hitSlop={8} onPress={() => void openAdSettings()}>
                <Txt variant="small" style={{ textDecorationLine: 'underline', marginTop: 6 }}>
                  {t.home.adSettings}
                </Txt>
              </Pressable>
            </Notice>
          ) : null}
        </View>
      ) : null}

      {status?.surveys ? (
        <Card>
          <Txt variant="label" tone="muted">
            {t.home.surveysTitle}
          </Txt>
          {status.surveys.off ? (
            <Txt variant="small">{status.surveys.off === 'reversals' ? t.home.surveysStopped : t.home.surveysPaused}</Txt>
          ) : (
            <>
              <Txt variant="small">{t.home.surveysWho(formatList(status.surveys.companies.map((c) => c.name), lang), status.surveys.companies.length)}</Txt>
              <Txt variant="small" tone="muted">
                {t.home.surveysPay}
              </Txt>
              {lowData ? (
                <Txt variant="small" tone="muted">
                  {t.home.surveysLowData}
                </Txt>
              ) : (
                // One button per company this member may use: a company only gets a random id once its button is pressed.
                status.surveys.companies.map((company) => (
                  <Button
                    key={company.id}
                    label={t.home.surveysFrom(company.name)}
                    kind={status.surveys?.on ? 'volt' : 'ghost'}
                    loading={surveyBusy === company.id}
                    disabled={!status.esim.activationCode || surveyBusy !== null}
                    onPress={() => void openSurveys(company.id)}
                  />
                ))
              )}
            </>
          )}
          {status.surveys.owedMb > 0 ? (
            <Txt variant="small" tone="muted">
              {t.home.surveysOwed(formatMb(status.surveys.owedMb, lang))}
            </Txt>
          ) : null}
          {surveyNote ? <Notice>{surveyNote}</Notice> : null}
          {status.surveys.on ? (
            <Pressable accessibilityRole="button" hitSlop={8} disabled={surveyBusy !== null} onPress={() => void closeSurveys()}>
              <Txt variant="small" style={{ textDecorationLine: 'underline' }}>
                {t.home.surveysOff}
              </Txt>
              <Txt variant="small" tone="muted">
                {t.home.surveysOffNote}
              </Txt>
            </Pressable>
          ) : null}
        </Card>
      ) : null}

      <Button label={premium ? t.home.managePremium : t.home.goPremium(formatEuros(pricing.premiumPriceCents, lang))} kind="ghost" onPress={() => router.push('/premium')} />

      <Txt variant="small" tone="muted">
        {t.home.promise}
      </Txt>
    </Screen>
  );
}
