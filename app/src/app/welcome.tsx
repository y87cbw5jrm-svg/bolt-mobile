import { router } from 'expo-router';
import { useRef, useState, type ComponentRef } from 'react';
import { StyleSheet, TextInput, View } from 'react-native';
import { Button, Logo, Notice, Row, Screen, Txt } from '../components/ui';
import { ApiError } from '../lib/api';
import { formatEuros, toIsoDate } from '../lib/format';
import { useSession } from '../lib/session';
import { fonts, usePalette } from '../lib/theme';

export default function Welcome() {
  const { t, lang, pricing, signup } = useSession();
  const { colors } = usePalette();
  const [day, setDay] = useState('');
  const [month, setMonth] = useState('');
  const [year, setYear] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const monthRef = useRef<ComponentRef<typeof TextInput>>(null);
  const yearRef = useRef<ComponentRef<typeof TextInput>>(null);

  async function submit() {
    const birthDate = toIsoDate(day, month, year);
    if (!birthDate) return setError(t.welcome.invalidDate);
    setError(null);
    setBusy(true);
    try {
      await signup(birthDate);
      // Paid eSIM: order it first. Free eSIM (price 0): it already exists.
      router.replace(pricing.esimPriceCents > 0 ? '/order' : '/esim');
    } catch (err) {
      setError(messageFor(err));
    } finally {
      setBusy(false);
    }
  }

  function messageFor(err: unknown): string {
    if (!(err instanceof ApiError)) return t.common.genericError;
    switch (err.code) {
      case 'below_min_age':
        return t.welcome.belowMinAge;
      case 'parental_consent_required':
        return t.welcome.consentRequired;
      case 'invalid_birth_date':
        return t.welcome.invalidDate;
      case 'esim_unavailable':
        return t.welcome.esimUnavailable;
      case 'offline':
        return t.common.offline;
      default:
        return t.common.genericError;
    }
  }

  const input = [styles.input, { borderColor: colors.line, color: colors.ink, backgroundColor: colors.surface }];

  return (
    <Screen>
      <View style={{ paddingTop: 12 }}>
        <Logo width={120} />
      </View>
      <Txt variant="display">{t.welcome.title}</Txt>
      <View style={{ gap: 10 }}>
        {t.welcome.points(formatEuros(pricing.esimPriceCents, lang), formatEuros(pricing.premiumPriceCents, lang)).map((point) => (
          <Row key={point} style={{ alignItems: 'flex-start' }}>
            <View style={[styles.dot, { backgroundColor: colors.volt }]} />
            <Txt style={{ flex: 1 }}>{point}</Txt>
          </Row>
        ))}
      </View>

      <View style={{ gap: 8, marginTop: 8 }}>
        <Txt variant="label" tone="muted">
          {t.welcome.birthLabel}
        </Txt>
        <Row>
          <TextInput
            accessibilityLabel={`${t.welcome.birthLabel}: ${t.welcome.day}`}
            value={day}
            onChangeText={(v) => {
              setDay(v.replace(/\D/g, ''));
              if (v.length === 2) monthRef.current?.focus();
            }}
            placeholder={t.welcome.day}
            placeholderTextColor={colors.muted}
            keyboardType="number-pad"
            maxLength={2}
            style={[input, { flex: 1, minWidth: 0 }]}
          />
          <TextInput
            ref={monthRef}
            accessibilityLabel={`${t.welcome.birthLabel}: ${t.welcome.month}`}
            value={month}
            onChangeText={(v) => {
              setMonth(v.replace(/\D/g, ''));
              if (v.length === 2) yearRef.current?.focus();
            }}
            placeholder={t.welcome.month}
            placeholderTextColor={colors.muted}
            keyboardType="number-pad"
            maxLength={2}
            style={[input, { flex: 1, minWidth: 0 }]}
          />
          <TextInput
            ref={yearRef}
            accessibilityLabel={`${t.welcome.birthLabel}: ${t.welcome.year}`}
            value={year}
            onChangeText={(v) => setYear(v.replace(/\D/g, ''))}
            placeholder={t.welcome.year}
            placeholderTextColor={colors.muted}
            keyboardType="number-pad"
            maxLength={4}
            onSubmitEditing={submit}
            style={[input, { flex: 1.6, minWidth: 0 }]}
          />
        </Row>
      </View>

      {error ? <Notice tone="bad">{error}</Notice> : null}
      <Button label={t.welcome.cta} kind="volt" onPress={submit} loading={busy} />
      <Txt variant="small" tone="muted">
        {t.welcome.terms}
      </Txt>
      <Button label={t.welcome.login} kind="ghost" onPress={() => router.push('/login')} />
    </Screen>
  );
}

const styles = StyleSheet.create({
  dot: { width: 10, height: 10, borderRadius: 2, marginTop: 7 },
  input: { borderWidth: 1, borderRadius: 12, paddingHorizontal: 14, paddingVertical: 12, fontFamily: fonts.mono, fontSize: 18, textAlign: 'center' },
});
