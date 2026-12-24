import { font } from './fonts';

/** Design tokens (docs/DESIGN_SYSTEM.md §3–4). Feature code uses these, never raw values. */
export const space = { xs: 4, sm: 8, md: 12, lg: 16, xl: 24, xxl: 32, xxxl: 48 } as const;
export const radius = {
  xs: 10,
  sm: 12,
  md: 14,
  lg: 18,
  xl: 22,
  /** Cards: settings groups, the hero card, sheets (look v2). */
  card: 24,
  xxl: 28,
  pill: 999,
} as const;

export const type = {
  display: { fontFamily: font.display, fontSize: 36, letterSpacing: -1.2 },
  /** The title at the top of a screen: every tab and page uses this one size. */
  screenTitle: { fontFamily: font.display, fontSize: 37, letterSpacing: -1.2 },
  title: { fontFamily: font.title, fontSize: 24, letterSpacing: -0.5 },
  headline: { fontFamily: font.headline, fontSize: 19, letterSpacing: -0.3 },
  /** The name on the large agent card at the top of Agents. */
  heroName: { fontFamily: font.headline, fontSize: 19, letterSpacing: -0.3 },
  /** The big name beside the photo on Agent details. */
  detailName: { fontFamily: font.display, fontSize: 32, letterSpacing: -0.9 },
  /** The name on a list row. */
  rowTitle: { fontFamily: font.bodyEmphasis, fontSize: 17, letterSpacing: -0.3 },
  /** A row inside a settings card, and the words on a button. */
  rowLabel: { fontFamily: font.bodyEmphasis, fontSize: 16, letterSpacing: -0.2 },
  /** The line under a name, and the value at the end of a row. */
  support: { fontFamily: font.body, fontSize: 14 },
  /** The heading above a group: sentence case, never capitals. */
  sectionLabel: { fontFamily: font.bodyEmphasis, fontSize: 14, letterSpacing: 0 },
  tabLabel: { fontFamily: font.bodyEmphasis, fontSize: 12 },
  body: { fontFamily: font.body, fontSize: 16, lineHeight: 22 },
  bodyEmphasis: { fontFamily: font.bodyEmphasis, fontSize: 16, lineHeight: 22 },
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
  /** Low-emphasis supporting text. The quietest color that text people must read may use (4.5:1 or better on every surface). */
  textTertiary: string;
  /** Disabled controls and decoration only (under 4.5:1): never for text people must read. */
  textMuted: string;
  onAccent: string;
  success: string;
  warning: string;
  danger: string;
  /** The fill behind white on hang up and decline: a fuller red than the words use. */
  dangerFill: string;
  /** The track of a switch that is off. */
  toggleOff: string;
  /** The knob of a switch that is off (white) and on (dark, on the cyan track). */
  toggleKnobOff: string;
  toggleKnobOn: string;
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
  /** Words, links and the quote edge inside the caller's own cyan bubble (11:1 on it). */
  bubbleOwnText: string;
  /** Times, quoted text and voice-note length inside the own bubble (6:1 on it, 4.8:1 on its inset). */
  bubbleOwnTextSecondary: string;
  /** Code blocks inside the own bubble: a slightly darker cyan, never a dark box. */
  bubbleOwnInset: string;
}

const dark: Palette = {
  background: '#060910',
  surface: '#111920',
  surfaceRaised: '#18232C',
  sheet: '#111920',
  textPrimary: '#F6F9FF',
  textSecondary: '#A7AFBC',
  textTertiary: '#939CAA',
  textMuted: '#5B6572',
  border: '#252F37',
  borderStrong: '#34414B',
  borderAccent: 'rgba(25,214,242,0.35)',
  // Twring's own colour: never changes with a redesign (owner rule, 25 December 2026).
  accent: '#19D6F2',
  accentBright: '#5FF2FF',
  accentDim: '#0A8AAA',
  accentTint: '#0C1D26',
  accentTintStrong: '#112F3A',
  inactive: '#3A4650',
  onAccent: '#001620',
  success: '#19D6F2',
  warning: '#FFB547',
  danger: '#F5808F',
  dangerFill: '#FF4D5E',
  toggleOff: '#A3ABBB',
  toggleKnobOff: '#FFFFFF',
  toggleKnobOn: '#060910',
  onDanger: '#FFFFFF',
  listening: '#19D6F2',
  reconnecting: '#FFB547',
  userSpeaking: '#19D6F2',
  speaking: '#E8EAEE',
  working: '#A7AFBC',
  dangerBorder: '#F5808F55',
  dangerBorderStrong: '#F5808F88',
  warningBorder: '#FFB54755',
  scrim: 'rgba(3,5,9,0.76)',
  scrimSoft: 'rgba(3,5,9,0.48)',
  fadeStart: 'rgba(6,9,16,0)',
  fadeEnd: 'rgba(6,9,16,0.9)',
  glass: 'rgba(17,25,32,0.72)',
  glassStrong: 'rgba(17,25,32,0.92)',
  accentFade: 'rgba(25,214,242,0.01)',
  accentRing: 'rgba(25,214,242,0.2)',
  warningRing: 'rgba(255,181,71,0.2)',
  dangerTint: 'rgba(245,128,143,0.1)',
  surfaceSunken: '#111920',
  iconQuiet: '#F6F9FF',
  iconMuted: '#A7AFBC',
  textDisabled: '#6B7582',
  dotOffline: '#4A5662',
  ringOutline: '#E8EAEE',
  bubbleOwn: '#19D6F2',
  bubbleOwnText: '#001620',
  bubbleOwnTextSecondary: '#0B4452',
  bubbleOwnInset: 'rgba(0,22,32,0.12)',
};

/** The call screen shares the app's dark palette. */
export const callPalette: Palette = dark;

export function usePalette(): Palette {
  return dark;
}
