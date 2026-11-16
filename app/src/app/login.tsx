import { router } from 'expo-router';
import { useState } from 'react';
import { View } from 'react-native';
import { Button, Input, Notice, Screen, Txt } from '../components/ui';
import { ApiError } from '../lib/api';
import { getPasskey, passkeyCancelled, passkeysSupported } from '../lib/passkey';
import { useSession } from '../lib/session';

/** Log back in on a new phone or after reinstalling: with a passkey, or the recovery code saved at sign-up. No texts. */
export default function Login() {
  const { t, api, login, signedOut } = useSession();
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState<'passkey' | 'code' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const canPasskey = passkeysSupported();

  function messageFor(err: unknown): string {
    if (!(err instanceof ApiError)) return t.login.passkeyFailed;
    switch (err.code) {
      case 'bad_recovery_code':
        return t.login.badCode;
      case 'unknown_passkey':
        return t.login.unknownPasskey;
      case 'rate_limited':
        return t.login.tooManyTries;
      case 'offline':
        return t.common.offline;
      default:
        return t.common.genericError;
    }
  }

  async function withPasskey() {
    setBusy('passkey');
    setError(null);
    try {
      const { challengeId, options } = await api.loginPasskeyOptions();
      const answer = await getPasskey(options);
      await login(await api.loginPasskey(challengeId, answer));
      router.replace('/');
    } catch (err) {
      if (!passkeyCancelled(err)) setError(messageFor(err));
      setBusy(null);
    }
  }

  async function withCode() {
    setBusy('code');
    setError(null);
    try {
      await login(await api.loginRecoveryCode(code));
      // The code is used up: show the new one before going on.
      router.replace({ pathname: '/recovery', params: { next: '/' } });
    } catch (err) {
      setError(messageFor(err));
      setBusy(null);
    }
  }

  return (
    <Screen>
      <Txt variant="display">{t.login.title}</Txt>
      {signedOut ? <Notice>{t.welcome.signedOut}</Notice> : null}
      <Txt>{t.login.intro}</Txt>

      {canPasskey ? (
        <View style={{ gap: 8 }}>
          <Button label={t.login.passkey} kind="volt" onPress={withPasskey} loading={busy === 'passkey'} disabled={busy !== null} />
          <Txt variant="small" tone="muted">
            {t.login.passkeyHint}
          </Txt>
        </View>
      ) : null}

      <View style={{ gap: 8 }}>
        <Input
          label={t.login.codeLabel}
          value={code}
          onChangeText={setCode}
          placeholder="XXXXX-XXXXX-XXXXX-XXXXX"
          autoCapitalize="characters"
          autoCorrect={false}
          autoComplete="off"
          onSubmitEditing={withCode}
        />
        <Button
          label={t.login.withCode}
          kind={canPasskey ? 'ghost' : 'volt'}
          onPress={withCode}
          loading={busy === 'code'}
          disabled={busy !== null || code.replace(/[^0-9a-z]/gi, '').length < 20}
        />
      </View>

      {error ? <Notice tone="bad">{error}</Notice> : null}
      <Txt variant="small" tone="muted">
        {t.login.otherDevice}
      </Txt>
      <Button label={t.login.newMember} kind="ghost" onPress={() => router.replace('/welcome')} />
    </Screen>
  );
}
