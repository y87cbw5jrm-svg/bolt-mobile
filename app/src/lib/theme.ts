import { useColorScheme } from 'react-native';

/** Monochrome like the BOLT wordmark, with one volt-yellow accent. */
const light = {
  bg: '#FFFFFF',
  ink: '#0B0B0C',
  muted: '#5B5C64',
  line: '#E2E2E6',
  surface: '#F3F3F5',
  volt: '#FFE14D',
  onVolt: '#0B0B0C',
  good: '#1D7F47',
  bad: '#B8322A',
};

export type Palette = typeof light;

const dark: Palette = {
  bg: '#0B0B0C',
  ink: '#F2F2EF',
  muted: '#A3A4AB',
  line: '#2A2A2F',
  surface: '#161618',
  volt: '#FFE14D',
  onVolt: '#0B0B0C',
  good: '#4CC38A',
  bad: '#F07163',
};

export const fonts = {
  display: 'Montserrat_800ExtraBold',
  body: 'IBMPlexSans_400Regular',
  bodyMedium: 'IBMPlexSans_500Medium',
  bodyBold: 'IBMPlexSans_600SemiBold',
  mono: 'IBMPlexMono_500Medium',
};

export function usePalette(): { colors: Palette; scheme: 'light' | 'dark' } {
  const scheme = useColorScheme() === 'dark' ? 'dark' : 'light';
  return { colors: scheme === 'dark' ? dark : light, scheme };
}
