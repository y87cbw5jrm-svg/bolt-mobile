import { router, useLocalSearchParams } from 'expo-router';
import { useVideoPlayer, VideoView } from 'expo-video';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Button, Txt } from '../components/ui';
import { ApiError, type ViewStart } from '../lib/api';
import { formatDay, formatMb } from '../lib/format';
import { useConnection } from '../lib/lowdata';
import { useSession } from '../lib/session';
import { fonts } from '../lib/theme';

type Phase =
  | { kind: 'loading' }
  | { kind: 'playing'; view: ViewStart }
  | { kind: 'crediting'; view: ViewStart }
  | { kind: 'done'; mb: number; keptMb: number; week: { sponsor: string; endsAt: string } | null }
  | { kind: 'error'; text: string };

const PLACEHOLDER = process.env.EXPO_PUBLIC_PLACEHOLDER_CREATIVES === '1';

/** Keep the newest callback without restarting effects that use it (a playback timer must not reset on re-render). */
function useLatest<T>(value: T) {
  const ref = useRef(value);
  useEffect(() => {
    ref.current = value;
  });
  return ref;
}
const VOLT = '#FFE14D';
const DARK = '#0B0B0C';
const PAPER = '#F2F2EF';

/**
 * Plays one sponsored message. The server decides whether it counts: it issued
 * the view, it checks the full duration has passed, and it credits data once.
 * This screen only reports the end of playback.
 *
 * With an `offer` parameter it plays a brand's message to join their sponsored
 * week; completing it starts the week instead of adding a message's data.
 */
export default function Message() {
  const { t, lang, api, setStatus } = useSession();
  const { offer } = useLocalSearchParams<{ offer?: string }>();
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' });
  const [elapsed, setElapsed] = useState(0);
  // Videos play only on Wi-Fi. Off Wi-Fi the screen waits, and a video that's playing stops (it starts
  // again from the beginning once the phone is back on Wi-Fi).
  const connection = useConnection();
  const onWifi = connection === 'wifi';
  const started = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const errorText = useCallback(
    (err: unknown) => {
      if (!(err instanceof ApiError)) return t.common.genericError;
      if (err.code === 'daily_cap') return t.message.dailyCap;
      if (err.code === 'no_campaign') return t.message.noCampaign;
      if (err.code === 'premium_member') return t.message.premiumNoAds;
      if (err.code === 'offer_unavailable') return t.message.offerGone;
      if (err.code === 'offline') return t.common.offline;
      return t.common.genericError;
    },
    [t],
  );

  // Start the view once, and only on Wi-Fi.
  useEffect(() => {
    if (!onWifi || started.current) return;
    started.current = true;
    (offer ? api.claimOffer(offer) : api.startView())
      .then((view) => mounted.current && setPhase({ kind: 'playing', view }))
      .catch((err: unknown) => mounted.current && setPhase({ kind: 'error', text: errorText(err) }));
  }, [api, errorText, offer, onWifi]);
  const waitingForWifi = !onWifi && (phase.kind === 'loading' || phase.kind === 'playing');

  const finish = useCallback(
    async (view: ViewStart) => {
      setPhase({ kind: 'crediting', view });
      // The phone's clock and the server's can differ by a moment: retry a "too early" briefly.
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          const result = await api.completeView(view.viewId, view.viewToken);
          setStatus(result.status);
          if (result.outcome === 'credited') return setPhase({ kind: 'done', mb: result.mb, keptMb: result.keptMb, week: offer ? result.status.sponsoredWeek : null });
          if (offer) return setPhase({ kind: 'error', text: t.message.offerGone });
          return setPhase({ kind: 'error', text: result.outcome === 'daily_cap' ? t.message.dailyCap : t.message.notCredited });
        } catch (err) {
          if (err instanceof ApiError && err.code === 'too_early' && attempt < 3) {
            await new Promise((r) => setTimeout(r, 1500));
            continue;
          }
          return setPhase({ kind: 'error', text: err instanceof ApiError && err.code === 'offline' ? t.common.offline : t.message.notCredited });
        }
      }
    },
    [api, setStatus, t, offer],
  );

  const view = phase.kind === 'playing' || phase.kind === 'crediting' ? phase.view : null;
  const remaining = view ? Math.max(0, Math.ceil(view.campaign.durationSec - elapsed)) : 0;

  return (
    <SafeAreaView style={styles.root} edges={['top', 'bottom']}>
      <View style={styles.top}>
        <Txt variant="label" style={{ color: PAPER, opacity: 0.75, flex: 1 }}>
          {view ? t.message.sponsored(view.campaign.sponsor) : ' '}
        </Txt>
        <Pressable accessibilityRole="button" accessibilityLabel={t.common.close} onPress={() => router.back()} hitSlop={12}>
          <Txt variant="label" style={{ color: PAPER }}>
            {t.common.close}
          </Txt>
        </Pressable>
      </View>

      <View style={styles.stage}>
        {waitingForWifi ? (
          <Txt style={{ color: PAPER, textAlign: 'center' }}>{connection === 'unknown' ? t.message.loading : t.message.wifiOnly}</Txt>
        ) : null}

        {phase.kind === 'loading' && !waitingForWifi ? <Txt style={{ color: PAPER }}>{t.message.loading}</Txt> : null}

        {phase.kind === 'playing' && !waitingForWifi ? (
          PLACEHOLDER ? (
            <PlaceholderCreative
              durationSec={phase.view.campaign.durationSec}
              label={t.message.placeholder}
              onProgress={setElapsed}
              onFinished={() => void finish(phase.view)}
            />
          ) : phase.view.campaign.videoUrl ? (
            // BOLT's own copy of the video: the phone never contacts the sponsor's server.
            <SponsorVideo
              url={phase.view.campaign.videoUrl}
              durationSec={phase.view.campaign.durationSec}
              onProgress={setElapsed}
              onFinished={() => void finish(phase.view)}
              onFailed={() => setPhase({ kind: 'error', text: t.message.failedToLoad })}
            />
          ) : (
            <Txt style={{ color: PAPER, textAlign: 'center' }}>{t.message.failedToLoad}</Txt>
          )
        ) : null}

        {phase.kind === 'crediting' ? <Txt style={{ color: PAPER }}>{t.message.loading}</Txt> : null}

        {phase.kind === 'done' ? (
          <View style={styles.result}>
            <Txt variant="big" style={{ color: VOLT, textAlign: 'center' }}>
              {phase.week ? t.message.weekStarted(formatMb(phase.mb, lang)) : t.message.credited(phase.mb)}
            </Txt>
            {phase.week ? (
              <Txt style={{ color: PAPER, textAlign: 'center' }}>{t.message.weekStartedNote(phase.week.sponsor, formatDay(phase.week.endsAt, lang))}</Txt>
            ) : null}
            {phase.keptMb > 0 ? <Txt style={{ color: PAPER, textAlign: 'center' }}>{t.common.kept(formatMb(phase.keptMb, lang))}</Txt> : null}
          </View>
        ) : null}

        {phase.kind === 'error' ? (
          <View style={styles.result}>
            <Txt style={{ color: PAPER, textAlign: 'center' }}>{phase.text}</Txt>
          </View>
        ) : null}
      </View>

      <View style={styles.bottom}>
        {view ? (
          <>
            <View style={styles.track}>
              <View style={[styles.fill, { width: `${Math.min(1, elapsed / view.campaign.durationSec) * 100}%` }]} />
            </View>
            <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
              <Txt variant="small" style={{ color: PAPER, opacity: 0.75 }}>
                {offer ? t.message.unlocksWeek(formatMb(view.rewardMb, lang)) : t.message.unlocks(view.rewardMb)}
              </Txt>
              <Txt variant="mono" style={{ color: PAPER, fontFamily: fonts.mono }}>
                {remaining}
              </Txt>
            </View>
          </>
        ) : null}
        {phase.kind === 'done' || phase.kind === 'error' ? <Button label={t.common.close} kind="volt" onPress={() => router.back()} /> : null}
      </View>
    </SafeAreaView>
  );
}

function SponsorVideo({
  url,
  durationSec,
  onProgress,
  onFinished,
  onFailed,
}: {
  url: string;
  durationSec: number;
  onProgress: (seconds: number) => void;
  onFinished: () => void;
  onFailed: () => void;
}) {
  const progress = useLatest(onProgress);
  const finishedCb = useLatest(onFinished);
  const failed = useLatest(onFailed);
  const player = useVideoPlayer(url, (p) => {
    p.loop = false;
    p.timeUpdateEventInterval = 0.25;
    p.play();
  });

  useEffect(() => {
    let finished = false;
    const end = () => {
      if (finished) return;
      finished = true;
      progress.current(durationSec);
      finishedCb.current();
    };
    const subs = [
      player.addListener('timeUpdate', ({ currentTime }) => {
        progress.current(currentTime);
        if (currentTime >= durationSec) end();
      }),
      player.addListener('playToEnd', end),
      player.addListener('statusChange', ({ status }) => {
        if (status === 'error') failed.current();
      }),
    ];
    return () => subs.forEach((s) => s.remove());
  }, [player, durationSec, progress, finishedCb, failed]);

  return <VideoView player={player} style={{ flex: 1, alignSelf: 'stretch' }} nativeControls={false} contentFit="contain" />;
}

/** Stands in for the sponsor's video during development (EXPO_PUBLIC_PLACEHOLDER_CREATIVES=1). */
function PlaceholderCreative({
  durationSec,
  label,
  onProgress,
  onFinished,
}: {
  durationSec: number;
  label: string;
  onProgress: (seconds: number) => void;
  onFinished: () => void;
}) {
  const progress = useLatest(onProgress);
  const finishedCb = useLatest(onFinished);

  useEffect(() => {
    const started = Date.now();
    let done = false;
    const timer = setInterval(() => {
      const s = (Date.now() - started) / 1000;
      progress.current(Math.min(s, durationSec));
      if (s >= durationSec && !done) {
        done = true;
        clearInterval(timer);
        finishedCb.current();
      }
    }, 250);
    return () => clearInterval(timer);
  }, [durationSec, progress, finishedCb]);

  return (
    <View style={styles.placeholder}>
      <Txt variant="title" tone="onVolt" style={{ textAlign: 'center' }}>
        {label}
      </Txt>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: DARK },
  top: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 20, paddingVertical: 12, gap: 12 },
  stage: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 20 },
  result: { padding: 24, gap: 12 },
  bottom: { paddingHorizontal: 20, paddingBottom: 16, gap: 10 },
  track: { height: 6, borderRadius: 999, backgroundColor: 'rgba(255,255,255,0.18)', overflow: 'hidden' },
  fill: { height: '100%', backgroundColor: VOLT },
  placeholder: { flex: 1, alignSelf: 'stretch', marginVertical: 12, borderRadius: 20, backgroundColor: VOLT, alignItems: 'center', justifyContent: 'center', padding: 24 },
});
