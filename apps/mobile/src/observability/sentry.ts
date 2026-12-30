import * as Sentry from '@sentry/react-native';
import Constants from 'expo-constants';
import type { ErrorEvent } from '@sentry/react-native';
import { AppState, Platform } from 'react-native';

import type { UnrecoveredContext } from '@/call/call-interruption';
import type { CallTelemetryEvent } from '@/call/controller';
import type { MobileEnvResult } from '@/config/env';
import { clientErrorMessage } from './scrub';

import { hashUserId, scrubBreadcrumb, scrubEvent } from './scrub';

let enabled = false;

/** True from the moment a call starts closing (ENDING or ENDED) until the next call starts. */
let callClosing = false;

/**
 * A hard crash on iOS is sent by Sentry's native part, past `scrubEvent`, with a trail of every web
 * request's address and query (a sent file's name, the server's address): that trail is off. Read by
 * sentry-cocoa (`initWithDict`, 8.58.0) but missing from the React Native types: check on an upgrade.
 */
const NATIVE_OPTIONS: object = { enableNetworkBreadcrumbs: false };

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
    ...NATIVE_OPTIONS,
    beforeSend: (event) => dropLateNegotiation(scrubEvent(event)),
    beforeBreadcrumb: (breadcrumb) => scrubBreadcrumb(breadcrumb),
  });
  enabled = true;
  return true;
}

/**
 * The same release and dist the build uploads source maps and debug files under:
 * `<applicationId>@<version>+<build>` with dist `<build>` (sentry-cli's default for Android and
 * iOS). The id is per variant (`com.twring.app`, `com.twring.app.staging`), read from the config
 * embedded at build time, as are the version and build number (CI sets CORD_VERSION_CODE and
 * CORD_IOS_BUILD_NUMBER).
 */
export function appRelease(): { release: string; dist: string | undefined } {
  const config = Constants.expoConfig;
  const version = config?.version ?? '0.0.0';
  const android = Platform.OS === 'android';
  const id =
    (android ? config?.android?.package : config?.ios?.bundleIdentifier) ?? 'twring-mobile';
  const dist = android ? config?.android?.versionCode?.toString() : config?.ios?.buildNumber;
  return { release: dist ? `${id}@${version}+${dist}` : `${id}@${version}`, dist };
}

/**
 * TWRING-APP-C: livekit-client rejects a pending negotiation when the room closes under it, which
 * surfaces as an unhandled NegotiationError after the user hung up. Only that exact event, while a
 * call is closing or over, is dropped (left as a breadcrumb); everything else is still reported.
 */
export function dropLateNegotiation<T extends ErrorEvent>(event: T | null): T | null {
  if (event === null || !callClosing) return event;
  const late = event.exception?.values?.some(
    (value) =>
      value.type === 'NegotiationError' && value.mechanism?.type === 'onunhandledrejection',
  );
  if (late !== true) return event;
  Sentry.addBreadcrumb({
    category: 'call',
    level: 'info',
    message: 'livekit_negotiation_after_close',
  });
  return null;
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
  if (to === 'ENDING' || to === 'ENDED') callClosing = true;
  else if (from === 'IDLE' || to === 'PREPARING') callClosing = false;
  if (!enabled) return;
  Sentry.addBreadcrumb({
    category: 'call',
    level: 'info',
    message: 'call_state',
    data: { from, to },
  });
}

export type TeardownStep =
  | 'room_disconnect'
  | 'room_disconnected'
  | 'room_disconnect_failed'
  | 'audio_stop'
  | 'audio_stopped'
  | 'audio_stop_refused';

/**
 * One step of a call's native teardown (LiveKit room disconnect, audio session stop), logged
 * before and after each native call so a crash while WebRTC's audio engine winds down shows
 * which step was running (TWRING-APP-M). Data is counters only.
 */
export function teardownBreadcrumb(step: TeardownStep, data?: Record<string, number>): void {
  if (!enabled) return;
  Sentry.addBreadcrumb({ category: 'call', level: 'info', message: `teardown_${step}`, data });
}

/** Report a client failure: the stage plus the scrubbed native message (no file paths). */
export function reportClientError(stage: string, error: unknown): void {
  if (!enabled) return;
  Sentry.captureException(new Error(`${stage}: ${clientErrorMessage(error)}`), {
    tags: { stage, platform: Platform.OS },
  });
}

/** iOS '!pri' (AVAudioSessionErrorCodeInsufficientPriority): another app holds the audio session. */
const AUDIO_SESSION_BUSY = /(^|\D)561017449(\D|$)/;

/**
 * Resetting the audio mode after a voice note. iOS refuses it while another app (a phone call,
 * music) holds the audio session (TWRING-APP-G): that is expected, so it is a warning, not an error.
 */
export function reportVoiceAudioReset(error: unknown): void {
  if (!enabled) return;
  const message = clientErrorMessage(error);
  if (!AUDIO_SESSION_BUSY.test(message)) {
    reportClientError('voice_audio_reset', error);
    return;
  }
  Sentry.addBreadcrumb({ category: 'voice', level: 'warning', message: 'voice_audio_reset_busy' });
  Sentry.captureMessage('voice_audio_reset_session_busy', {
    level: 'warning',
    fingerprint: ['{{ default }}', 'voice_audio_reset_session_busy'],
    tags: { stage: 'voice_audio_reset', platform: Platform.OS },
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
export function reportInterruptionUnrecovered(context: UnrecoveredContext): void {
  if (!enabled) return;
  Sentry.addBreadcrumb({ category: 'call', level: 'warning', message: 'interruption_unrecovered' });
  Sentry.captureMessage('call_audio_interruption_unrecovered', {
    level: 'warning',
    fingerprint: ['{{ default }}', 'call_audio_interruption_unrecovered'],
    tags: {
      platform: Platform.OS,
      appState: AppState.currentState,
      endedBy: context.endedBy.slice(0, 40),
      otherCallActive: context.otherCallActive,
    },
    extra: { pausedMs: context.pausedMs, reactivateAttempts: context.reactivateAttempts },
  });
}

/** A stuck interruption could not be recovered by reactivating the audio session. No values. */
export function reportInterruptionReactivateFailed(attempts: number, detail: string): void {
  if (!enabled) return;
  Sentry.addBreadcrumb({
    category: 'call',
    level: 'warning',
    message: 'interruption_reactivate_failed',
    data: { attempts, detail: detail.slice(0, 60) },
  });
  Sentry.captureMessage('call_audio_interruption_reactivate_failed', {
    level: 'warning',
    tags: { platform: Platform.OS },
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

/** A billing step at sign-in or sign-out that failed (a step name only: never ids or store text). */
export function billingBreadcrumb(step: string): void {
  if (!enabled) return;
  Sentry.addBreadcrumb({ category: 'billing', level: 'warning', message: `billing_${step}` });
}
