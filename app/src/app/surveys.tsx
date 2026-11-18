import { Redirect, router } from 'expo-router';
import * as WebBrowser from 'expo-web-browser';
import { useState } from 'react';
import { Pressable } from 'react-native';
import { Button, Card, Notice, Row, Screen, Txt } from '../components/ui';
import { formatList, formatMb } from '../lib/format';
import { useLowData } from '../lib/lowdata';
import { useSession } from '../lib/session';

/** Where a survey company is based, in the app's language. */
function seatIn(seat: string, lang: 'en' | 'nl'): string {
  const words: [RegExp, string, string][] = [
    [/United States/g, 'the United States', 'de Verenigde Staten'],
    [/Germany/g, 'Germany', 'Duitsland'],
    [/Sweden/g, 'Sweden', 'Zweden'],
    [/owned by/g, 'owned by', 'eigendom van'],
  ];
  return words.reduce((s, [re, en, nl]) => s.replace(re, lang === 'nl' ? nl : en), seat);
}

/** How often, and how long apart, the app looks for a survey's data after the member comes back from it. */
const CHECKS = 5;
const CHECK_EVERY_MS = 3000;

/**
 * Surveys from survey companies: who runs them and what they see, then one button per company this member may
 * use (it depends on their age). A company only gets a random id for the member once its button is pressed.
 */
export default function Surveys() {
  const { t, lang, session, status, api, setStatus } = useSession();
  /** The survey company being opened, 'off' while surveys are being turned off, or null. */
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const lowData = useLowData();

  if (!session) return <Redirect href="/welcome" />;
  const surveys = status?.surveys ?? null;

  /** Open a company's survey wall in the in-app browser (the first time turns surveys on). Data follows each finished survey. */
  async function open(company: string) {
    if (!status) return;
    setBusy(company);
    setNote(null);
    const before = status.earnedTodayMb;
    try {
      const { url } = await api.openSurveys(company);
      await WebBrowser.openBrowserAsync(url);
      // Back from the survey: the company tells BOLT a moment later, so look a few times before giving up.
      setNote(t.home.surveysDone);
      for (let i = 0; i < CHECKS; i++) {
        const fresh = await api.me().catch(() => null);
        if (fresh) setStatus(fresh);
        if (fresh && fresh.earnedTodayMb > before) {
          setNote(t.home.surveysCredited(formatMb(fresh.earnedTodayMb - before, lang)));
          break;
        }
        if (i < CHECKS - 1) await new Promise((r) => setTimeout(r, CHECK_EVERY_MS));
      }
    } catch {
      setNote(t.common.genericError);
    } finally {
      setBusy(null);
    }
  }

  /** Say yes to one company, or stop with it (BOLT then asks it to delete what it holds). */
  async function choose(company: string, yes: boolean) {
    setBusy(company);
    setNote(null);
    try {
      setStatus(yes ? await api.optInSurveys(company) : await api.optOutSurveys(company));
    } catch {
      setNote(t.common.genericError);
    } finally {
      setBusy(null);
    }
  }

  async function turnOff() {
    setBusy('off');
    setNote(null);
    try {
      setStatus(await api.closeSurveys());
    } catch {
      setNote(t.common.genericError);
    } finally {
      setBusy(null);
    }
  }

  return (
    <Screen>
      <Row style={{ justifyContent: 'space-between' }}>
        <Txt variant="display">{t.home.surveysTitle}</Txt>
        <Pressable accessibilityRole="button" accessibilityLabel={t.common.close} onPress={() => router.back()} hitSlop={12}>
          <Txt variant="label">{t.common.close}</Txt>
        </Pressable>
      </Row>

      {/* What just happened comes first: back from a survey, this is what the member looks for. */}
      {note ? <Notice>{note}</Notice> : null}
      {surveys && surveys.owedMb > 0 ? <Notice>{t.home.surveysOwed(formatMb(surveys.owedMb, lang))}</Notice> : null}

      {!surveys ? <Txt tone="muted">{status ? t.common.genericError : '…'}</Txt> : null}

      {surveys?.off ? <Notice tone="bad">{surveys.off === 'reversals' ? t.home.surveysStopped : t.home.surveysPaused}</Notice> : null}

      {surveys && !surveys.off ? (
        <>
          <Notice>{t.home.surveysWho(formatList(surveys.companies.map((c) => c.name), lang), surveys.companies.length)}</Notice>
          <Txt variant="small" tone="muted">
            {t.home.surveysPay}
          </Txt>
          {lowData ? <Notice>{t.home.surveysLowData}</Notice> : null}
          {/* One card per company: who it is, where it's based, what it sees. Only a yes opens it. */}
          {surveys.companies.map((company) => (
            <Card key={company.id}>
              <Txt variant="bodyStrong">{company.name}</Txt>
              <Txt variant="small" tone="muted">
                {[
                  t.home.surveysSeat(seatIn(company.seat, lang)),
                  t.home.surveysSees,
                  company.seat.startsWith('United States') ? t.home.surveysOutsideEu : null,
                ]
                  .filter(Boolean)
                  .join(' ')}
              </Txt>
              {company.optedIn ? (
                <>
                  {!lowData ? (
                    <Button
                      label={t.home.surveysFrom(company.name)}
                      kind="volt"
                      loading={busy === company.id}
                      disabled={!status?.esim.activationCode || busy !== null}
                      onPress={() => void open(company.id)}
                    />
                  ) : null}
                  <Pressable accessibilityRole="button" hitSlop={8} disabled={busy !== null} onPress={() => void choose(company.id, false)} style={{ gap: 2 }}>
                    <Txt variant="small" style={{ textDecorationLine: 'underline' }}>
                      {t.home.surveysOptOut(company.name)}
                    </Txt>
                    <Txt variant="small" tone="muted">
                      {t.home.surveysOptOutNote}
                    </Txt>
                  </Pressable>
                </>
              ) : (
                <Button
                  label={t.home.surveysOptIn(company.name)}
                  kind="ghost"
                  loading={busy === company.id}
                  disabled={!status?.esim.activationCode || busy !== null}
                  onPress={() => void choose(company.id, true)}
                />
              )}
            </Card>
          ))}
        </>
      ) : null}

      {surveys?.on ? (
        <Card>
          <Pressable accessibilityRole="button" hitSlop={8} disabled={busy !== null} onPress={() => void turnOff()} style={{ gap: 4 }}>
            <Txt variant="bodyStrong" style={{ textDecorationLine: 'underline' }}>
              {t.home.surveysOff}
            </Txt>
            <Txt variant="small" tone="muted">
              {t.home.surveysOffNote}
            </Txt>
          </Pressable>
        </Card>
      ) : null}
    </Screen>
  );
}
