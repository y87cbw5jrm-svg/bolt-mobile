import { router } from 'expo-router';
import { useState } from 'react';
import { Platform, View } from 'react-native';
import { Button, Choice, Input, Notice, Screen, Txt } from '../components/ui';
import { ApiError } from '../lib/api';
import { useSession } from '../lib/session';

const OTP_AUTOFILL = Platform.select({ android: 'sms-otp', default: 'one-time-code' } as const);

/** Log back in with the BOLT number and a texted code (new phone, reinstalled app). */
export default function Login() {
  const { t, lang, api, login } = useSession();
  const [number, setNumber] = useState('');
  const [via, setVia] = useState<'bolt' | 'recovery'>('bolt');
  const [challengeId, setChallengeId] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function messageFor(err: unknown): string {
    if (!(err instanceof ApiError)) return t.common.genericError;
    switch (err.code) {
      case 'invalid_phone':
        return t.login.invalidNumber;
      case 'too_many_codes':
        return t.login.tooManyCodes;
      case 'bad_code':
        return t.login.badCode;
      case 'code_expired':
        return t.login.expired;
      case 'too_many_attempts':
        return t.login.tooManyAttempts;
      case 'offline':
        return t.common.offline;
      default:
        return t.common.genericError;
    }
  }

  async function send() {
    setBusy(true);
    setError(null);
    try {
      const sent = await api.loginStart(number, via, lang);
      setChallengeId(sent.challengeId);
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
      await login(await api.loginVerify(challengeId, code));
      router.replace('/');
    } catch (err) {
      setError(messageFor(err));
      setBusy(false);
    }
  }

  return (
    <Screen>
      <Txt variant="display">{t.login.title}</Txt>
      <Txt>{t.login.intro}</Txt>

      {challengeId === null ? (
        <>
          <Input
            label={t.login.numberLabel}
            value={number}
            onChangeText={setNumber}
            placeholder={t.login.numberPlaceholder}
            keyboardType="phone-pad"
            autoComplete="tel"
            textContentType="telephoneNumber"
          />
          <View style={{ gap: 8 }}>
            <Txt variant="label" tone="muted">
              {t.login.sendTo}
            </Txt>
            <Choice title={t.login.viaBolt} hint={t.login.viaBoltHint} selected={via === 'bolt'} onPress={() => setVia('bolt')} />
            <Choice title={t.login.viaRecovery} hint={t.login.viaRecoveryHint} selected={via === 'recovery'} onPress={() => setVia('recovery')} />
          </View>
          {error ? <Notice tone="bad">{error}</Notice> : null}
          <Button label={t.login.send} kind="volt" onPress={send} loading={busy} disabled={number.trim().length < 8} />
        </>
      ) : (
        <>
          <Notice>{t.login.sent}</Notice>
          <Input
            label={t.login.codeLabel}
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
          {error ? <Notice tone="bad">{error}</Notice> : null}
          <Button label={t.login.verify} kind="volt" onPress={verify} loading={busy} disabled={code.length !== 6} />
          <Button label={t.login.resend} kind="ghost" onPress={() => setChallengeId(null)} />
        </>
      )}

      <Txt variant="small" tone="muted">
        {t.login.otherDevice}
      </Txt>
      <Button label={t.login.newMember} kind="ghost" onPress={() => router.replace('/welcome')} />
    </Screen>
  );
}
