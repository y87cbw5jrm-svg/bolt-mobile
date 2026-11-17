import { router } from 'expo-router';
import { useEffect, useRef, useState, type ComponentRef } from 'react';
import { Pressable, StyleSheet, TextInput, View } from 'react-native';
import { Button, Chips, Logo, Notice, Row, Screen, Txt } from '../components/ui';
import { ApiError, type Gender } from '../lib/api';
import { formatEuros, formatMb, toIsoDate } from '../lib/format';
import { useSession } from '../lib/session';
import { fonts, usePalette } from '../lib/theme';

export default function Welcome() {
  const { t, lang, api, pricing, signup, signedOut, setLanguage } = useSession();
  const [gender, setGender] = useState<Gender>('undisclosed');
  const [countries, setCountries] = useState<string[]>(['NL']);
  const [country, setCountry] = useState('NL');

  useEffect(() => {
    api
      .signupOptions()
      .then((o) => {
        setCountries(o.countries);
        setCountry((c) => (o.countries.includes(c) ? c : (o.countries[0] ?? c)));
      })
      .catch(() => undefined);
  }, [api]);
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
      await signup(birthDate, gender, country);
      // Paid eSIM: order it first. Free eSIM (price 0): it already exists.
      // First the recovery code, shown once, then the eSIM.
      router.replace({ pathname: '/recovery', params: { next: pricing.esimPriceCents > 0 ? '/order' : '/esim' } });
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
      case 'invalid_birth_date':
        return t.welcome.invalidDate;
      case 'esim_unavailable':
        return t.welcome.esimUnavailable;
      case 'country_not_served':
        return t.welcome.countryNotServed;
      case 'offline':
        return t.common.offline;
      default:
        return t.common.genericError;
    }
  }

  const input = [styles.input, { borderColor: colors.line, color: colors.ink, backgroundColor: colors.surface }];

  return (
    <Screen>
      <Row style={{ paddingTop: 12, justifyContent: 'space-between', alignItems: 'flex-start' }}>
        <Logo width={120} />
        {/* The other language, named in itself. Later it's under Account. */}
        <Pressable accessibilityRole="button" hitSlop={12} onPress={() => void setLanguage(lang === 'nl' ? 'en' : 'nl')}>
          <Txt variant="label">{lang === 'nl' ? 'English' : 'Nederlands'}</Txt>
        </Pressable>
      </Row>
      {signedOut ? (
        <Notice>
          <Txt variant="small">{t.welcome.signedOut}</Txt>
          <Button label={t.welcome.login} kind="ghost" onPress={() => router.push('/login')} />
        </Notice>
      ) : null}
      <Txt variant="display">{t.welcome.title}</Txt>
      <View style={{ gap: 10 }}>
        {t.welcome.points(pricing.esimPriceCents > 0 ? formatEuros(pricing.esimPriceCents, lang) : null, formatEuros(pricing.premiumPriceCents, lang), formatMb(pricing.premiumDataMb, lang)).map((point) => (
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

      <View style={{ gap: 8 }}>
        <Txt variant="label" tone="muted">
          {t.welcome.genderLabel}
        </Txt>
        <Chips
          label={t.welcome.genderLabel}
          options={(['female', 'male', 'other', 'undisclosed'] as const).map((g) => ({ value: g, label: t.about.genders[g] }))}
          value={gender}
          onChange={setGender}
        />
        <Txt variant="small" tone="muted">
          {t.welcome.genderHint}
        </Txt>
      </View>

      {countries.length > 1 ? (
        <View style={{ gap: 8 }}>
          <Txt variant="label" tone="muted">
            {t.welcome.countryLabel}
          </Txt>
          <Chips
            label={t.welcome.countryLabel}
            options={countries.map((c) => ({ value: c, label: t.about.countries[c] ?? c }))}
            value={country}
            onChange={setCountry}
          />
        </View>
      ) : null}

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
