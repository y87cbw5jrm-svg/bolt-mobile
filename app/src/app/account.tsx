import { Redirect, router, useFocusEffect } from 'expo-router';
import * as WebBrowser from 'expo-web-browser';
import { useCallback, useState } from 'react';
import { Platform, Pressable, Share } from 'react-native';
import { Button, Card, Chips, Input, Notice, Row, Screen, Txt } from '../components/ui';
import { ApiError, type Gender } from '../lib/api';
import { formatDayTime, formatEuros, formatPhone } from '../lib/format';
import { useSession } from '../lib/session';

const OTP_AUTOFILL = Platform.select({ android: 'sms-otp', default: 'one-time-code' } as const);

/** The member's BOLT number and their recovery number. */
export default function Account() {
  const { t, lang, api, session, status, pricing, setStatus, forget, refresh } = useSession();
  useFocusEffect(
    useCallback(() => {
      void refresh();
    }, [refresh]),
  );
  const [replaceBusy, setReplaceBusy] = useState(false);
  const [replaceNote, setReplaceNote] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [dataError, setDataError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [phone, setPhone] = useState('');
  const [challengeId, setChallengeId] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  if (!session) return <Redirect href="/welcome" />;

  function messageFor(err: unknown): string {
    if (!(err instanceof ApiError)) return t.common.genericError;
    if (err.code === 'invalid_phone') return t.login.invalidNumber;
    if (err.code === 'same_as_bolt_number') return t.account.sameAsBolt;
    if (err.code === 'too_many_codes') return t.login.tooManyCodes;
    if (err.code === 'bad_code') return t.login.badCode;
    if (err.code === 'code_expired') return t.login.expired;
    if (err.code === 'too_many_attempts') return t.login.tooManyAttempts;
    if (err.code === 'sms_unavailable') return t.account.smsDown;
    if (err.code === 'offline') return t.common.offline;
    return t.common.genericError;
  }

  async function send() {
    setBusy(true);
    setError(null);
    try {
      setChallengeId((await api.recoveryPhoneStart(phone, lang)).challengeId);
      setCode('');
    } catch (err) {
      setError(messageFor(err));
    } finally {
      setBusy(false);
    }
  }

  async function verify() {
    if (!challengeId) return;
    setBusy(true);
    setError(null);
    try {
      setStatus(await api.recoveryPhoneVerify(challengeId, code));
      setSaved(true);
      setEditing(false);
      setChallengeId(null);
      setPhone('');
    } catch (err) {
      setError(messageFor(err));
    } finally {
      setBusy(false);
    }
  }

  const showForm = editing || !status?.recoveryPhone;

  async function requestReplacement() {
    setReplaceBusy(true);
    setReplaceNote(null);
    try {
      const start = await api.requestReplacement();
      setStatus(start.status);
      if (start.checkoutUrl) {
        await WebBrowser.openBrowserAsync(start.checkoutUrl);
        setReplaceNote(t.account.replaceWaitingPayment);
        for (let i = 0; i < 20; i++) {
          const fresh = await api.me().catch(() => null);
          if (fresh) setStatus(fresh);
          if (fresh?.replacement) break;
          await new Promise((r) => setTimeout(r, 3000));
        }
        setReplaceNote(null);
      }
    } catch (err) {
      setReplaceNote(err instanceof ApiError && err.code === 'offline' ? t.common.offline : t.common.genericError);
    } finally {
      setReplaceBusy(false);
    }
  }

  async function stopReplacement() {
    setReplaceBusy(true);
    try {
      setStatus(await api.cancelReplacement());
      setReplaceNote(t.account.replaceStopped);
    } catch {
      setReplaceNote(t.common.genericError);
    } finally {
      setReplaceBusy(false);
    }
  }

  async function exportData() {
    setDataError(null);
    try {
      const data = await api.exportData();
      await Share.share({ message: JSON.stringify(data, null, 2) });
    } catch (err) {
      setDataError(err instanceof ApiError && err.code === 'offline' ? t.common.offline : t.common.genericError);
    }
  }

  async function deleteAccount() {
    setDeleting(true);
    setDataError(null);
    try {
      await api.deleteAccount();
      await forget();
      router.replace('/welcome');
    } catch {
      setDataError(t.account.deleteFailed);
      setDeleting(false);
    }
  }

  return (
    <Screen>
      <Row style={{ justifyContent: 'space-between' }}>
        <Txt variant="display">{t.account.title}</Txt>
        <Pressable accessibilityRole="button" onPress={() => router.back()} hitSlop={12}>
          <Txt variant="label">{t.common.close}</Txt>
        </Pressable>
      </Row>

      <Card>
        <Txt variant="label" tone="muted">
          {t.account.boltNumber}
        </Txt>
        <Txt variant="title" selectable>
          {status?.boltNumber ? formatPhone(status.boltNumber) : '…'}
        </Txt>
        <Txt variant="small" tone="muted">
          {t.account.boltNumberHint}
        </Txt>
      </Card>

      <Card>
        <Txt variant="label" tone="muted">
          {t.account.recoveryTitle}
        </Txt>
        <Txt variant="small">{status?.recoveryPhone ? t.account.recoveryCurrent(formatPhone(status.recoveryPhone)) : t.account.recoveryNone}</Txt>
        {saved ? <Notice>{t.account.saved}</Notice> : null}

        {showForm ? (
          challengeId === null ? (
            <>
              <Input
                label={t.account.recoveryLabel}
                value={phone}
                onChangeText={setPhone}
                placeholder="06 12345678"
                keyboardType="phone-pad"
                autoComplete="tel"
                textContentType="telephoneNumber"
              />
              <Button label={t.account.send} kind="volt" onPress={send} loading={busy} disabled={phone.trim().length < 8} />
            </>
          ) : (
            <>
              <Input
                label={t.account.codeLabel}
                value={code}
                onChangeText={(v) => setCode(v.replace(/\D/g, ''))}
                placeholder="123456"
                keyboardType="number-pad"
                maxLength={6}
                autoComplete={OTP_AUTOFILL}
                textContentType="oneTimeCode"
                onSubmitEditing={verify}
                style={{ letterSpacing: 6, textAlign: 'center' }}
              />
              <Button label={t.account.verify} kind="volt" onPress={verify} loading={busy} disabled={code.length !== 6} />
            </>
          )
        ) : (
          <Button label={t.account.change} kind="ghost" onPress={() => setEditing(true)} />
        )}
        {error ? <Notice tone="bad">{error}</Notice> : null}
      </Card>

      {status ? (
        <Card>
          <Txt variant="label" tone="muted">
            {t.account.aboutTitle}
          </Txt>
          <Chips
            label={t.welcome.genderLabel}
            options={(['female', 'male', 'other', 'undisclosed'] as const).map((g) => ({ value: g, label: t.about.genders[g] }))}
            value={status.gender}
            onChange={(g: Gender) => {
              void api
                .updateGender(g)
                .then(setStatus)
                .catch(() => undefined);
            }}
          />
          <Txt variant="small">
            {t.welcome.countryLabel}: {t.about.countries[status.country] ?? status.country}
          </Txt>
          <Txt variant="small" tone="muted">
            {t.account.aboutHint}
          </Txt>
        </Card>
      ) : null}

      {status?.boltNumber ? (
        <Card>
          <Txt variant="label" tone="muted">
            {t.account.lostTitle}
          </Txt>
          {status.replacement ? (
            <>
              <Txt variant="small">{t.account.replaceWaiting(formatDayTime(status.replacement.effectiveAt, lang))}</Txt>
              <Button label={t.account.replaceStop} kind="ghost" onPress={stopReplacement} loading={replaceBusy} />
            </>
          ) : (
            <>
              <Txt variant="small">{t.account.lostBody(pricing.replacementDelayHours)}</Txt>
              <Button
                label={pricing.replacementPriceCents > 0 ? t.account.replace(formatEuros(pricing.replacementPriceCents, lang)) : t.account.replaceFree}
                kind="ghost"
                onPress={requestReplacement}
                loading={replaceBusy}
              />
            </>
          )}
          {replaceNote ? <Notice>{replaceNote}</Notice> : null}
        </Card>
      ) : null}

      <Card>
        <Txt variant="label" tone="muted">
          {t.account.dataTitle}
        </Txt>
        <Txt variant="small">{t.account.exportHint}</Txt>
        <Button label={t.account.export} kind="ghost" onPress={exportData} />
        {confirmDelete ? (
          <Notice tone="bad">
            <Txt variant="small">{t.account.deleteConfirm}</Txt>
            <Button label={t.account.deleteYes} onPress={deleteAccount} loading={deleting} />
            <Button label={t.account.deleteNo} kind="ghost" onPress={() => setConfirmDelete(false)} />
          </Notice>
        ) : (
          <Button label={t.account.delete} kind="ghost" onPress={() => setConfirmDelete(true)} />
        )}
        {dataError ? <Notice tone="bad">{dataError}</Notice> : null}
      </Card>
    </Screen>
  );
}
