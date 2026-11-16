import { router, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { Pressable, View } from 'react-native';
import { Button, Choice, Notice, Row, Screen, Txt } from '../components/ui';
import { ApiError, type PollStart } from '../lib/api';
import { formatDayTime, formatMb } from '../lib/format';
import { useLowData } from '../lib/lowdata';
import { useSession } from '../lib/session';

type Phase =
  | { kind: 'loading' }
  | { kind: 'answering'; poll: PollStart; startedAt: number }
  | { kind: 'done'; mb: number; keptMb: number }
  | { kind: 'failed'; blockedUntil: string | null; strikesLeft: number }
  | { kind: 'error'; text: string };

/**
 * A sponsored poll: a few multiple-choice questions. The server gave out the poll and checks
 * the answers; they're added to totals the brand sees only after the poll closes, never with
 * the member's name, number or other answers.
 */
export default function Poll() {
  const { t, lang, api, status, setStatus } = useSession();
  const lowData = useLowData();
  const { id } = useLocalSearchParams<{ id: string }>();
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' });
  const [answers, setAnswers] = useState<(number | null)[]>([]);
  const [sending, setSending] = useState(false);
  // The clock, ticked by the timer below (reading it during render isn't allowed).
  const [now, setNow] = useState(0);

  const errorText = useCallback(
    (err: unknown) => {
      if (!(err instanceof ApiError)) return t.common.genericError;
      if (err.code === 'daily_cap') return t.poll.dailyCap;
      if (err.code === 'polls_blocked') return t.poll.blocked(null);
      if (err.code === 'poll_unavailable' || err.code === 'already_completed') return t.poll.gone;
      if (err.code === 'offline') return t.common.offline;
      return t.common.genericError;
    },
    [t],
  );

  useEffect(() => {
    let alive = true;
    if (!id) return;
    api
      .startPoll(id, lang)
      .then((poll) => {
        if (!alive) return;
        setAnswers(poll.questions.map(() => null));
        setPhase({ kind: 'answering', poll, startedAt: Date.now() });
      })
      .catch((err: unknown) => alive && setPhase({ kind: 'error', text: errorText(err) }));
    return () => {
      alive = false;
    };
  }, [api, id, errorText, lang]);

  // A short wait before sending, so the questions get read; the server checks it too.
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, []);

  const send = useCallback(async () => {
    if (phase.kind !== 'answering' || answers.some((a) => a === null)) return;
    setSending(true);
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const { viewId, viewToken } = phase.poll;
        let outcome: string;
        let mb: number;
        let keptMb: number;
        let strikesLeft: number;
        let blockedUntil: string | null;
        if (lowData && status) {
          // At 32 kbit/s: only what changed comes back, not the whole status.
          const brief = await api.answerPollBrief(viewId, viewToken, answers as number[]);
          ({ outcome, mb, keptMb, strikesLeft, blockedUntil } = brief);
          setStatus({
            ...status,
            profile: brief.profile,
            bucketMb: brief.bucketMb,
            floorOwedMb: brief.floorOwedMb,
            polls: { strikesLeft: brief.strikesLeft, blocked: brief.blockedUntil !== null, blockedUntil: brief.blockedUntil },
          });
        } else {
          const result = await api.answerPoll(viewId, viewToken, answers as number[]);
          ({ outcome, mb, keptMb, strikesLeft, blockedUntil } = result);
          setStatus(result.status);
        }
        if (outcome === 'credited') setPhase({ kind: 'done', mb, keptMb });
        else if (outcome === 'failed_check' || outcome === 'polls_blocked') setPhase({ kind: 'failed', blockedUntil, strikesLeft });
        else setPhase({ kind: 'error', text: t.poll.notCredited });
        break;
      } catch (err) {
        // The phone's clock and the server's can differ by a moment.
        if (err instanceof ApiError && err.code === 'too_early' && attempt < 3) {
          await new Promise((r) => setTimeout(r, 1500));
          continue;
        }
        setPhase({ kind: 'error', text: errorText(err) });
        break;
      }
    }
    setSending(false);
  }, [phase, answers, api, status, setStatus, t, errorText, lowData]);

  const sponsor = phase.kind === 'answering' ? phase.poll.sponsor : null;
  const waitSec = phase.kind === 'answering' ? Math.max(0, Math.ceil(phase.poll.minSeconds - (now - phase.startedAt) / 1000)) : 0;
  const complete = answers.length > 0 && answers.every((a) => a !== null);

  return (
    <Screen>
      <Row style={{ justifyContent: 'space-between' }}>
        <Txt variant="label" tone="muted" style={{ flex: 1 }}>
          {sponsor ? t.poll.label(sponsor) : ' '}
        </Txt>
        <Pressable accessibilityRole="button" accessibilityLabel={t.common.close} onPress={() => router.back()} hitSlop={12}>
          <Txt variant="label">{t.common.close}</Txt>
        </Pressable>
      </Row>

      {phase.kind === 'loading' ? <Txt tone="muted">{t.poll.loading}</Txt> : null}

      {phase.kind === 'answering' ? (
        <>
          <Notice>{t.poll.anonymous(phase.poll.sponsor)}</Notice>
          <Notice>{t.poll.honest(status?.polls.strikesLeft ?? 3)}</Notice>
          {phase.poll.questions.map((q, qi) => (
            <View key={qi} style={{ gap: 10 }} accessibilityRole="radiogroup">
              <Txt variant="title">{`${qi + 1}. ${q.text}`}</Txt>
              {q.options.map((option, oi) => (
                <Choice
                  key={oi}
                  title={option}
                  selected={answers[qi] === oi}
                  onPress={() => setAnswers((prev) => prev.map((a, i) => (i === qi ? oi : a)))}
                />
              ))}
            </View>
          ))}
          <Button
            label={t.poll.send(formatMb(phase.poll.rewardMb, lang))}
            kind="volt"
            disabled={!complete || waitSec > 0}
            loading={sending}
            onPress={() => void send()}
          />
          {!complete ? (
            <Txt variant="small" tone="muted" style={{ textAlign: 'center' }}>
              {t.poll.answerAll(phase.poll.questions.length)}
            </Txt>
          ) : null}
          {complete && waitSec > 0 ? (
            <Txt variant="small" tone="muted" style={{ textAlign: 'center' }}>
              {t.poll.readFirst(waitSec)}
            </Txt>
          ) : null}
        </>
      ) : null}

      {phase.kind === 'done' ? (
        <View style={{ gap: 12, paddingTop: 40 }}>
          <Txt variant="big" style={{ textAlign: 'center' }}>
            {t.poll.credited(formatMb(phase.mb, lang))}
          </Txt>
          {phase.keptMb > 0 ? (
            <Txt tone="muted" style={{ textAlign: 'center' }}>
              {t.common.kept(formatMb(phase.keptMb, lang))}
            </Txt>
          ) : null}
          <Txt tone="muted" style={{ textAlign: 'center' }}>
            {t.poll.thanks}
          </Txt>
          <Button label={t.common.close} kind="volt" onPress={() => router.back()} />
        </View>
      ) : null}

      {phase.kind === 'failed' ? (
        <View style={{ gap: 12, paddingTop: 40 }}>
          <Txt style={{ textAlign: 'center' }}>
            {phase.blockedUntil ? t.poll.blocked(formatDayTime(phase.blockedUntil, lang)) : t.poll.failedCheck(phase.strikesLeft)}
          </Txt>
          <Button label={t.common.close} kind="volt" onPress={() => router.back()} />
        </View>
      ) : null}

      {phase.kind === 'error' ? (
        <View style={{ gap: 12, paddingTop: 40 }}>
          <Txt style={{ textAlign: 'center' }}>{phase.text}</Txt>
          <Button label={t.common.close} kind="volt" onPress={() => router.back()} />
        </View>
      ) : null}
    </Screen>
  );
}
