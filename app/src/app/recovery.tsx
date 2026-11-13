import * as Clipboard from 'expo-clipboard';
import { Redirect, router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { Button, Card, Choice, Screen, Txt } from '../components/ui';
import { useSession } from '../lib/session';

/**
 * Shows a recovery code once: after sign-up, after logging in with the old one, or when the member
 * asks for a new one. It's the way back in on a new phone without a passkey, and BOLT can't show
 * it again (only its hash is kept).
 */
export default function Recovery() {
  const { t, recoveryCode, clearRecoveryCode } = useSession();
  const { next } = useLocalSearchParams<{ next?: string }>();
  const [copied, setCopied] = useState(false);
  const [saved, setSaved] = useState(false);

  if (!recoveryCode) return <Redirect href="/" />;

  return (
    <Screen>
      <Txt variant="display">{t.recovery.title}</Txt>
      <Txt>{t.recovery.body}</Txt>
      <Card>
        <Txt variant="mono" selectable style={{ textAlign: 'center', fontSize: 19 }}>
          {recoveryCode}
        </Txt>
      </Card>
      <Button
        label={copied ? t.recovery.copied : t.recovery.copy}
        kind="ghost"
        onPress={() => {
          void Clipboard.setStringAsync(recoveryCode).then(() => setCopied(true));
        }}
      />
      <Txt variant="small" tone="muted">
        {t.recovery.where}
      </Txt>
      <Choice title={t.recovery.confirm} selected={saved} onPress={() => setSaved(!saved)} />
      <Button
        label={t.recovery.continue}
        kind="volt"
        disabled={!saved}
        onPress={() => {
          clearRecoveryCode();
          router.replace((next as '/order' | '/esim' | '/' | '/account' | undefined) ?? '/');
        }}
      />
    </Screen>
  );
}
