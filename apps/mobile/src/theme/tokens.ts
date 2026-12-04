import { font } from './fonts';

/** Design tokens (docs/DESIGN_SYSTEM.md §3–4). Feature code uses these, never raw values. */
export const space = { xs: 4, sm: 8, md: 12, lg: 16, xl: 24, xxl: 32, xxxl: 48 } as const;
export const radius = { xs: 10, sm: 12, md: 14, lg: 18, xl: 22, xxl: 28, pill: 999 } as const;

export const type = {
  display: { fontFamily: font.display, fontSize: 34, letterSpacing: -1.2 },
  /** The title at the top of a screen: every tab and page uses this one size. */
  screenTitle: { fontFamily: font.display, fontSize: 30, letterSpacing: -0.8 },
  title: { fontFamily: font.title, fontSize: 24, letterSpacing: -0.6 },
  headline: { fontFamily: font.headline, fontSize: 19, letterSpacing: -0.3 },
  body: { fontFamily: font.body, fontSize: 15, lineHeight: 22 },
  bodyEmphasis: { fontFamily: font.bodyEmphasis, fontSize: 15, lineHeight: 22 },
  caption: { fontFamily: font.caption, fontSize: 13 },
  mono: { fontFamily: font.mono, fontSize: 13, letterSpacing: 0.5 },
  microLabel: { fontFamily: font.microLabel, fontSize: 11, letterSpacing: 1.4 },
  /** The one big name on the incoming ring and the welcome title. */
  hero: { fontFamily: font.display, fontSize: 38, letterSpacing: -1.3 },
  /** A pairing code, read digit by digit. */
  code: { fontFamily: font.display, fontSize: 40, letterSpacing: 4 },
} as const;

/** Glows (box-shadow). Glow means live: only the call ring, speaking, online and ringing use these. */
export const glow = {
  accent: '0 0 24px rgba(25,214,242,0.6)',
  accentSoft: '0 0 32px rgba(25,214,242,0.2)',
  online: '0 0 12px rgba(25,214,242,0.27)',
  danger: '0 0 18px rgba(255,77,94,0.33)',
  scan: '0 0 10px #19D6F2',
  accentFaint: '0 0 12px #19D6F222',
} as const;

export interface Palette {
  background: string;
  surface: string;
  /** Cards and controls that sit on a surface (call controls, grouped rows). */
  surfaceRaised: string;
  /** Dark sheet behind raised content. */
  sheet: string;
  textPrimary: string;
  textSecondary: string;
  border: string;
  /** Higher-contrast hairline for emphasized edges. */
  borderStrong: string;
  /** Cyan hairline for active edges. */
  borderAccent: string;
  accent: string;
  /** Brighter cyan for glow highlights. */
  accentBright: string;
  /** Dimmer cyan for subdued accents. */
  accentDim: string;
  /** Faint cyan fill behind selected or accented rows and chips. */
  accentTint: string;
  /** Stronger cyan fill for active controls and the caller's own bubble. */
  accentTintStrong: string;
  /** Inactive dots, handles and tracks: decoration only, never text. */
  inactive: string;
  /** Low-emphasis supporting text. The quietest color that text people must read may use (6:1 on black). */
  textTertiary: string;
  /** Disabled controls and decoration only (2.3:1 on black): never for text people must read. */
  textMuted: string;
  onAccent: string;
  success: string;
  warning: string;
  danger: string;
  onDanger: string;
  listening: string;
  reconnecting: string;
  /** The caller has the floor. */
  userSpeaking: string;
  /** The agent's voice: distinct from accent so "who is talking" reads at a glance. */
  speaking: string;
  /** The agent is thinking or acting: quiet, never mistaken for speech. */
  working: string;
  /** A faint red edge on an error notice. */
  dangerBorder: string;
  /** A stronger red edge on a destructive outline button. */
  dangerBorderStrong: string;
  /** A faint amber edge on the reconnecting pill. */
  warningBorder: string;
  scrim: string;
  scrimSoft: string;
  fadeStart: string;
  fadeEnd: string;
  glass: string;
  glassStrong: string;
  accentFade: string;
  accentRing: string;
  warningRing: string;
  dangerTint: string;
  surfaceSunken: string;
  iconQuiet: string;
  iconMuted: string;
  textDisabled: string;
  dotOffline: string;
  ringOutline: string;
  bubbleOwn: string;
}

const dark: Palette = {
  background: '#000000',
  surface: 'rgba(255,255,255,0.04)',
  surfaceRaised: 'rgba(255,255,255,0.07)',
  sheet: '#0A0C10',
  textPrimary: '#FFFFFF',
  textSecondary: 'rgba(255,255,255,0.62)',
  textTertiary: 'rgba(255,255,255,0.54)',
  textMuted: 'rgba(255,255,255,0.28)',
  border: 'rgba(255,255,255,0.08)',
  borderStrong: 'rgba(255,255,255,0.14)',
  borderAccent: 'rgba(25,214,242,0.35)',
  accent: '#19D6F2',
  accentBright: '#5FF2FF',
  accentDim: '#0A8AAA',
  accentTint: 'rgba(25,214,242,0.07)',
  accentTintStrong: 'rgba(25,214,242,0.12)',
  inactive: 'rgba(255,255,255,0.2)',
  onAccent: '#001620',
  success: '#19D6F2',
  warning: '#FFB547',
  danger: '#FF4D5E',
  onDanger: '#FFFFFF',
  listening: '#19D6F2',
  reconnecting: '#FFB547',
  userSpeaking: '#19D6F2',
  speaking: '#E8EAEE',
  working: 'rgba(255,255,255,0.42)',
  dangerBorder: '#FF4D5E55',
  dangerBorderStrong: '#FF4D5E88',
  warningBorder: '#FFB54755',
  scrim: 'rgba(0,0,0,0.7)',
  scrimSoft: 'rgba(0,0,0,0.4)',
  fadeStart: 'rgba(0,0,0,0)',
  fadeEnd: 'rgba(0,0,0,0.85)',
  glass: 'rgba(10,12,16,0.6)',
  glassStrong: 'rgba(10,12,16,0.82)',
  accentFade: 'rgba(25,214,242,0.01)',
  accentRing: 'rgba(25,214,242,0.2)',
  warningRing: 'rgba(255,181,71,0.2)',
  dangerTint: 'rgba(255,77,94,0.08)',
  surfaceSunken: 'rgba(255,255,255,0.03)',
  iconQuiet: 'rgba(255,255,255,0.85)',
  iconMuted: 'rgba(255,255,255,0.7)',
  textDisabled: '#6B7078',
  dotOffline: '#3A3D42',
  ringOutline: '#E8EAEE',
  bubbleOwn: '#07303A',
};

/** The call screen shares the app's dark palette. */
export const callPalette: Palette = dark;

export function usePalette(): Palette {
  return dark;
}
