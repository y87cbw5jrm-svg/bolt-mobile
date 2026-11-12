import type { ReactNode } from 'react';
import {
  ActivityIndicator,
  Image,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type StyleProp,
  type TextStyle,
  type ViewStyle,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { fonts, usePalette, type Palette } from '../lib/theme';

type Variant = 'display' | 'title' | 'body' | 'bodyStrong' | 'small' | 'label' | 'mono' | 'big';
type Tone = 'ink' | 'muted' | 'bad' | 'good' | 'onVolt';

const variants: Record<Variant, TextStyle> = {
  display: { fontFamily: fonts.display, fontSize: 34, lineHeight: 38, letterSpacing: -0.5 },
  big: { fontFamily: fonts.display, fontSize: 40, lineHeight: 44, letterSpacing: -0.5 },
  title: { fontFamily: fonts.display, fontSize: 22, lineHeight: 28 },
  body: { fontFamily: fonts.body, fontSize: 16, lineHeight: 23 },
  bodyStrong: { fontFamily: fonts.bodyBold, fontSize: 16, lineHeight: 23 },
  small: { fontFamily: fonts.body, fontSize: 13.5, lineHeight: 19 },
  label: { fontFamily: fonts.mono, fontSize: 11.5, lineHeight: 16, letterSpacing: 0.9, textTransform: 'uppercase' },
  mono: { fontFamily: fonts.mono, fontSize: 14, lineHeight: 20 },
};

export function Txt({
  variant = 'body',
  tone = 'ink',
  style,
  children,
  selectable,
}: {
  variant?: Variant;
  tone?: Tone;
  style?: StyleProp<TextStyle>;
  children: ReactNode;
  selectable?: boolean;
}) {
  const { colors } = usePalette();
  const color = tone === 'muted' ? colors.muted : tone === 'bad' ? colors.bad : tone === 'good' ? colors.good : tone === 'onVolt' ? colors.onVolt : colors.ink;
  return (
    <Text selectable={selectable} style={[variants[variant], { color }, style]}>
      {children}
    </Text>
  );
}

export function Screen({
  children,
  onRefresh,
  refreshing = false,
}: {
  children: ReactNode;
  onRefresh?: () => void;
  refreshing?: boolean;
}) {
  const { colors } = usePalette();
  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: colors.bg }} edges={['top', 'bottom']}>
      <ScrollView
        contentContainerStyle={styles.screen}
        keyboardShouldPersistTaps="handled"
        refreshControl={onRefresh ? <RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.muted} /> : undefined}
      >
        {children}
      </ScrollView>
    </SafeAreaView>
  );
}

export function Button({
  label,
  onPress,
  kind = 'primary',
  loading = false,
  disabled = false,
}: {
  label: string;
  onPress: () => void;
  kind?: 'primary' | 'volt' | 'ghost';
  loading?: boolean;
  disabled?: boolean;
}) {
  const { colors } = usePalette();
  const look = buttonLook(kind, colors);
  const inactive = disabled || loading;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: inactive, busy: loading }}
      onPress={inactive ? undefined : onPress}
      style={({ pressed }) => [styles.button, look.box, { opacity: inactive ? 0.4 : pressed ? 0.8 : 1 }]}
    >
      {loading ? (
        <ActivityIndicator color={look.text} />
      ) : (
        <Text style={[styles.buttonText, { color: look.text }]}>{label}</Text>
      )}
    </Pressable>
  );
}

function buttonLook(kind: 'primary' | 'volt' | 'ghost', c: Palette): { box: ViewStyle; text: string } {
  if (kind === 'volt') return { box: { backgroundColor: c.volt, borderColor: c.volt }, text: c.onVolt };
  if (kind === 'ghost') return { box: { backgroundColor: 'transparent', borderColor: c.ink }, text: c.ink };
  return { box: { backgroundColor: c.ink, borderColor: c.ink }, text: c.bg };
}

export function Card({ children, style }: { children: ReactNode; style?: StyleProp<ViewStyle> }) {
  const { colors } = usePalette();
  return <View style={[styles.card, { backgroundColor: colors.surface }, style]}>{children}</View>;
}

export function Notice({ children, tone = 'info' }: { children: ReactNode; tone?: 'info' | 'bad' }) {
  const { colors } = usePalette();
  return (
    <View style={[styles.notice, { borderLeftColor: tone === 'bad' ? colors.bad : colors.volt, backgroundColor: colors.surface }]}>
      {typeof children === 'string' ? <Txt variant="small">{children}</Txt> : children}
    </View>
  );
}

export function Meter({ value, max }: { value: number; max: number }) {
  const { colors } = usePalette();
  const pct = max > 0 ? Math.max(0, Math.min(1, value / max)) : 0;
  return (
    <View
      accessibilityRole="progressbar"
      accessibilityValue={{ min: 0, max, now: value }}
      style={[styles.track, { backgroundColor: colors.bg, borderColor: colors.line }]}
    >
      <View style={{ width: `${pct * 100}%`, height: '100%', backgroundColor: colors.ink }} />
    </View>
  );
}

export function Logo({ width = 112 }: { width?: number }) {
  const { scheme } = usePalette();
  const source = scheme === 'dark' ? require('../../assets/logo-paper.png') : require('../../assets/logo-ink.png');
  return <Image source={source} accessibilityLabel="BOLT mobile" style={{ width, height: width * (255 / 480) }} resizeMode="contain" />;
}

export function Row({ children, style }: { children: ReactNode; style?: StyleProp<ViewStyle> }) {
  return <View style={[{ flexDirection: 'row', alignItems: 'center', gap: 10 }, style]}>{children}</View>;
}

const styles = StyleSheet.create({
  screen: { paddingHorizontal: 20, paddingTop: 12, paddingBottom: 40, gap: 18, maxWidth: 560, width: '100%', alignSelf: 'center' },
  button: { minHeight: 52, borderRadius: 14, borderWidth: 2, paddingHorizontal: 16, alignItems: 'center', justifyContent: 'center' },
  buttonText: { fontFamily: fonts.bodyBold, fontSize: 16 },
  card: { borderRadius: 18, padding: 18, gap: 8 },
  notice: { borderLeftWidth: 5, borderRadius: 8, paddingVertical: 12, paddingHorizontal: 14, gap: 8 },
  track: { height: 12, borderRadius: 999, borderWidth: 1, overflow: 'hidden' },
});
