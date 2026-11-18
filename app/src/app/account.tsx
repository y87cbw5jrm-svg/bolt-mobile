import { Redirect, router, useFocusEffect } from 'expo-router';
import * as WebBrowser from 'expo-web-browser';
import { useCallback, useState } from 'react';
import { Pressable, Share } from 'react-native';
import { Button, Card, Chips, Notice, Row, Screen, Txt } from '../components/ui';
import { ApiError, type Gender } from '../lib/api';
import { formatDayTime, formatEuros } from '../lib/format';
import { createPasskey, passkeyCancelled, passkeysSupported } from '../lib/passkey';
import { useSession } from '../lib/session';

/** How the member gets back in on a new phone (passkey, recovery code), notifications, and their data. */
export default function Account() {
  const { t, lang, api, session, status, pricing, setStatus, forget, refresh, showRecoveryCode, enableNotifications, languageChoice, setLanguage } = useSession();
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
  const [busy, setBusy] = useState<'passkey' | 'code' | 'notify' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  /** Turn ads from Google on or off. */
  async function changeGoogleAds(on: boolean) {
    try {
      setStatus(await api.setGoogleAds(on));
    } catch {
      // The switch shows the server's state again on the next refresh.
    }
  }

  if (!session) return <Redirect href="/welcome" />;

  async function addPasskey() {
    setBusy('passkey');
    setError(null);
    setNote(null);
    try {
      const { challengeId, options } = await api.passkeyOptions();
      const answer = await createPasskey(options);
      setStatus((await api.addPasskey(challengeId, answer)).status);
      setNote(t.account.passkeyAdded);
    } catch (err) {
      if (!passkeyCancelled(err)) setError(err instanceof ApiError && err.code === 'offline' ? t.common.offline : t.account.passkeyFailed);
    } finally {
      setBusy(null);
    }
  }

  async function newCode() {
    setBusy('code');
    setError(null);
    try {
      showRecoveryCode((await api.newRecoveryCode()).recoveryCode);
      router.push({ pathname: '/recovery', params: { next: '/account' } });
    } catch (err) {
      setError(err instanceof ApiError && err.code === 'offline' ? t.common.offline : t.common.genericError);
    } finally {
      setBusy(null);
    }
  }

  async function turnOnNotifications() {
    setBusy('notify');
    setNote(null);
    const on = await enableNotifications();
    if (!on) setNote(t.account.notificationsOff);
    setBusy(null);
  }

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
          {t.account.newPhoneTitle}
        </Txt>
        <Txt variant="small">{status && status.passkeys > 0 ? t.account.passkeyOn : t.account.passkeyNone}</Txt>
        {passkeysSupported() && status && status.passkeys === 0 ? (
          <Button label={t.account.addPasskey} kind="volt" onPress={addPasskey} loading={busy === 'passkey'} disabled={busy !== null} />
        ) : null}
        <Txt variant="small" tone="muted">
          {t.account.codeHint}
        </Txt>
        <Button label={t.account.newCode} kind="ghost" onPress={newCode} loading={busy === 'code'} disabled={busy !== null} />
        {note ? <Notice>{note}</Notice> : null}
        {error ? <Notice tone="bad">{error}</Notice> : null}
      </Card>

      <Card>
        <Txt variant="label" tone="muted">
          {t.account.notificationsTitle}
        </Txt>
        <Txt variant="small">{status?.notifications ? t.account.notificationsOn : t.account.notificationsHint}</Txt>
        {status && !status.notifications ? (
          <Button label={t.account.turnOnNotifications} kind="ghost" onPress={turnOnNotifications} loading={busy === 'notify'} disabled={busy !== null} />
        ) : null}
      </Card>

      {status?.googleAds ? (
        // Ads from Google: off unless the member turns them on (under 16 only if a parent allowed them).
        <Card>
          <Txt variant="label" tone="muted">
            {t.account.googleAdsTitle}
          </Txt>
          <Txt variant="small">{t.account.googleAdsBody}</Txt>
          {status.googleAds.allowed ? (
            <Chips
              label={t.account.googleAdsTitle}
              options={[
                { value: 'off', label: t.account.googleAdsOff },
                { value: 'on', label: t.account.googleAdsOn },
              ]}
              value={status.googleAds.on ? 'on' : 'off'}
              onChange={(v: 'on' | 'off') => void changeGoogleAds(v === 'on')}
            />
          ) : (
            <Txt variant="small" tone="muted">
              {t.account.googleAdsParentNo}
            </Txt>
          )}
        </Card>
      ) : null}

      {status ? (
        <Card>
          <Txt variant="label" tone="muted">
            {t.account.supportTitle}
          </Txt>
          <Txt variant="mono" selectable>
            {status.memberId}
          </Txt>
          <Txt variant="small" tone="muted">
            {t.account.supportHint}
          </Txt>
        </Card>
      ) : null}

      <Card>
        <Txt variant="label" tone="muted">
          {t.account.languageTitle}
        </Txt>
        {/* Each language is named in itself, so it can be found whatever language the app is in now. */}
        <Chips
          label={t.account.languageTitle}
          options={[
            { value: 'phone', label: t.account.languagePhone },
            { value: 'en', label: 'English' },
            { value: 'nl', label: 'Nederlands' },
          ]}
          value={languageChoice ?? 'phone'}
          onChange={(v: 'phone' | 'en' | 'nl') => void setLanguage(v === 'phone' ? null : v)}
        />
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

      {status?.esim.state === 'ready' ? (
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
