import * as Clipboard from 'expo-clipboard';
import { Redirect, router } from 'expo-router';
import { useState } from 'react';
import { Linking, Platform, Pressable, View } from 'react-native';
import { QrCode } from '../components/QrCode';
import { Button, Card, Row, Screen, Txt } from '../components/ui';
import { appleEsimInstallUrl, parseLpa } from '../lib/lpa';
import { useSession } from '../lib/session';
import { usePalette } from '../lib/theme';

export default function Esim() {
  const { t, session, markEsimInstalled } = useSession();
  if (!session) return <Redirect href="/welcome" />;
  if (!session.activationCode) return <Redirect href="/order" />;
  const code = session.activationCode;
  const lpa = parseLpa(code);

  async function done() {
    await markEsimInstalled();
    router.replace('/home');
  }

  return (
    <Screen>
      <Txt variant="display">{t.esim.title}</Txt>
      <Txt>{t.esim.intro}</Txt>

      {Platform.OS === 'ios' ? (
        <Button label={t.esim.installOnIphone} kind="volt" onPress={() => void Linking.openURL(appleEsimInstallUrl(code))} />
      ) : null}

      <Card>
        <Txt variant="label" tone="muted">
          {t.esim.manualTitle}
        </Txt>
        <Txt variant="small">{t.esim.manualSteps}</Txt>
        {lpa ? (
          <View style={{ gap: 12, marginTop: 6 }}>
            <CopyField label={t.esim.smdpLabel} value={lpa.smdpAddress} />
            <CopyField label={t.esim.codeLabel} value={lpa.matchingId} />
          </View>
        ) : (
          <CopyField label={t.esim.codeLabel} value={code} />
        )}
      </Card>

      <Card style={{ alignItems: 'center' }}>
        <Txt variant="label" tone="muted" style={{ alignSelf: 'flex-start' }}>
          {t.esim.qrTitle}
        </Txt>
        <View style={{ borderRadius: 12, overflow: 'hidden', marginVertical: 8 }}>
          <QrCode value={code} size={220} />
        </View>
        <Txt variant="small" tone="muted">
          {t.esim.qrHint}
        </Txt>
      </Card>

      <Button label={t.esim.done} onPress={done} />
      <Button label={t.esim.later} kind="ghost" onPress={() => router.replace('/home')} />
      <Txt variant="small" tone="muted">
        {t.esim.noEsim}
      </Txt>
    </Screen>
  );
}

function CopyField({ label, value }: { label: string; value: string }) {
  const { t } = useSession();
  const { colors } = usePalette();
  const [copied, setCopied] = useState(false);
  return (
    <View style={{ gap: 4 }}>
      <Txt variant="small" tone="muted">
        {label}
      </Txt>
      <Row style={{ justifyContent: 'space-between' }}>
        <Txt variant="mono" selectable style={{ flex: 1 }}>
          {value}
        </Txt>
        <Pressable
          accessibilityRole="button"
          onPress={async () => {
            await Clipboard.setStringAsync(value);
            setCopied(true);
            setTimeout(() => setCopied(false), 1800);
          }}
          style={{ borderWidth: 1, borderColor: colors.ink, borderRadius: 999, paddingHorizontal: 12, paddingVertical: 6 }}
        >
          <Txt variant="small">{copied ? t.esim.copied : t.esim.copy}</Txt>
        </Pressable>
      </Row>
    </View>
  );
}
