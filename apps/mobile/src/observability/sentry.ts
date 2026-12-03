import * as Sentry from '@sentry/react-native';
import Constants from 'expo-constants';
import { AppState, Platform } from 'react-native';

import type { CallTelemetryEvent } from '@/call/controller';
import type { MobileEnvResult } from '@/config/env';
import { clientErrorMessage } from './scrub';

import { hashUserId, scrubBreadcrumb, scrubEvent } from './scrub';

let enabled = false;

/**
 * Crash reporting. Off without EXPO_PUBLIC_SENTRY_DSN. Never sends PII, audio, or transcript
 * content: every event and breadcrumb passes `scrubEvent` (no tokens, no emails), and the user is
 * only a hash. Call breadcrumbs carry only state names, codes, timings, and the opaque call ID.
 */
export function initSentry(result: MobileEnvResult): boolean {
  if (!result.ok || result.env.SENTRY_DSN === undefined) return false;
  const { release, dist } = appRelease();
  Sentry.init({
    dsn: result.env.SENTRY_DSN,
    environment: result.env.CORD_ENV,
    release,
    ...(dist !== undefined && { dist }),
    sendDefaultPii: false,
    tracesSampleRate: 0,
    beforeSend: (event) => scrubEvent(event),
    beforeBreadcrumb: (breadcrumb) => scrubBreadcrumb(breadcrumb),
  });
  enabled = true;
  return true;
}

/**
 * The installed app's version and build number (Android versionCode, iOS build number), from the
 * config embedded at build time (CI sets CORD_VERSION_CODE and CORD_IOS_BUILD_NUMBER), so every
 * store build is told apart.
 */
export function appRelease(): { release: string; dist: string | undefined } {
  const config = Constants.expoConfig;
  const version = config?.version ?? '0.0.0';
  const androidBuild: number | undefined = config?.android?.versionCode;
  const iosBuild: string | undefined = config?.ios?.buildNumber;
  const configBuild = Platform.OS === 'android' ? androidBuild?.toString() : iosBuild;
  const dist = configBuild;
  return { release: dist ? `cord-mobile@${version}+${dist}` : `cord-mobile@${version}`, dist };
}

/** Tags reports with a hash of the signed-in user (never the id itself); undefined clears it. */
export function setCrashUser(userId: string | undefined): void {
  if (!enabled) return;
  Sentry.setUser(userId === undefined ? null : { id: hashUserId(userId) });
}

export function callBreadcrumb(event: CallTelemetryEvent): void {
  Sentry.addBreadcrumb({
    category: 'call',
    level: 'info',
    message: event.event,
    data: { ...event },
  });
}

/** The screen the user moved to (route path only: no query, so no ids or text from links). */
export function routeBreadcrumb(pathname: string): void {
  if (!enabled) return;
  Sentry.addBreadcrumb({
    category: 'navigation',
    level: 'info',
    message: pathname.split('?')[0].slice(0, 80),
  });
}

/** A call status change (a state name only), so a native crash shows whether a call was on. */
export function callStateBreadcrumb(from: string, to: string): void {
  if (!enabled) return;
  Sentry.addBreadcrumb({
    category: 'call',
    level: 'info',
    message: 'call_state',
    data: { from, to },
  });
}

/** Report a client failure: the stage plus the scrubbed native message (no file paths). */
export function reportClientError(stage: string, error: unknown): void {
  if (!enabled) return;
  Sentry.captureException(new Error(`${stage}: ${clientErrorMessage(error)}`), {
    tags: { stage, platform: Platform.OS },
  });
}

/** iOS's name for the session category a call uses (`.playAndRecord`, CordRing.swift). */
const CALL_AUDIO_CATEGORY = 'AVAudioSessionCategoryPlayAndRecord';

/**
 * iOS: an audio route change or interruption during a call. Each becomes a breadcrumb; the kinds
 * that can silence a call are also reported: no route, and a category change that leaves the call's
 * play-and-record session or leaves no output (a plain Speaker or Phone switch keeps both, so it is
 * only a breadcrumb). An interruption is only a breadcrumb: most recover, and one the call never
 * recovered from is reported by reportInterruptionUnrecovered.
 */
export function reportAudioEvent(event: Record<string, unknown>): void {
  if (!enabled) return;
  const data: Record<string, string> = {};
  for (const [key, value] of Object.entries(event)) {
    if (typeof value === 'string') data[key] = value.slice(0, 60);
  }
  // Background events after a call (the session handed back) can then be told from live ones.
  data.appState = AppState.currentState;
  Sentry.addBreadcrumb({ category: 'call', level: 'info', message: 'audio_event', data });
  const silencing =
    (data.reason === 'category_change' &&
      (data.category !== CALL_AUDIO_CATEGORY || data.output === 'none')) ||
    data.reason === 'no_route';
  if (silencing) {
    const message = `call_audio_${data.kind ?? 'event'}_${data.reason ?? 'unknown'}`;
    // One issue per kind of message (TWRING-APP-7), not one for every audio warning.
    Sentry.captureMessage(message, {
      level: 'warning',
      fingerprint: ['{{ default }}', message],
      tags: {
        platform: Platform.OS,
        appState: data.appState,
        ...(data.output !== undefined && { output: data.output }),
      },
    });
  }
}

/** A call ended while still paused by an interruption that never ended or recovered. No user data. */
export function reportInterruptionUnrecovered(): void {
  if (!enabled) return;
  Sentry.addBreadcrumb({ category: 'call', level: 'warning', message: 'interruption_unrecovered' });
  Sentry.captureMessage('call_audio_interruption_unrecovered', {
    level: 'warning',
    fingerprint: ['{{ default }}', 'call_audio_interruption_unrecovered'],
    tags: { platform: Platform.OS, appState: AppState.currentState },
  });
}

/** This phone's native seal code failed its self-test (sealed rings cannot open). No values. */
export function reportSealSelfTestFailed(): void {
  if (!enabled) return;
  Sentry.addBreadcrumb({ category: 'ring', level: 'error', message: 'seal_self_test_failed' });
  Sentry.captureMessage('seal_self_test_failed', {
    level: 'error',
    tags: { platform: Platform.OS },
  });
}

export const wrapRoot = Sentry.wrap;
