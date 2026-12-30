import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MobileEnvResult } from '@/config/env';

const sentry = vi.hoisted(() => ({
  init: vi.fn(),
  captureException: vi.fn(),
  captureMessage: vi.fn(),
  addBreadcrumb: vi.fn(),
}));
vi.mock('@sentry/react-native', () => ({
  init: sentry.init,
  captureException: sentry.captureException,
  captureMessage: sentry.captureMessage,
  addBreadcrumb: sentry.addBreadcrumb,
  wrap: (component: unknown) => component,
}));
const constants = vi.hoisted(() => ({
  expoConfig: {
    version: '1.0.0',
    ios: { buildNumber: '48', bundleIdentifier: 'com.twring.app' },
    android: { versionCode: 50, package: 'com.twring.app' },
  },
}));
vi.mock('expo-constants', () => ({ default: constants }));
const platform = vi.hoisted(() => ({ OS: 'ios' }));
vi.mock('react-native', () => ({
  Platform: platform,
  AppState: { currentState: 'background' },
}));

import {
  appRelease,
  callStateBreadcrumb,
  dropLateNegotiation,
  initSentry,
  routeBreadcrumb,
  reportAudioEvent,
  reportClientError,
  reportInterruptionUnrecovered,
  reportVoiceAudioReset,
} from './sentry';

describe('reportClientError', () => {
  beforeEach(() => sentry.captureException.mockClear());

  it('does nothing before initialization', () => {
    reportClientError('voice_permission', new Error('denied'));
    expect(sentry.captureException).not.toHaveBeenCalled();
  });

  it('tags failures and keeps the native message without paths or emails', () => {
    const env = {
      ok: true,
      env: { SENTRY_DSN: 'https://example.invalid', CORD_ENV: 'development' },
    } as MobileEnvResult;
    initSentry(env);
    reportClientError('voice_prepare', new Error('file:///private/audio.m4a ann@example.com'));
    const [error, options] = sentry.captureException.mock.calls[0] as [
      Error,
      { tags: Record<string, string> },
    ];
    expect(error.message).toBe('voice_prepare: Error: [path] [email]');
    expect(options.tags).toEqual({ stage: 'voice_prepare', platform: 'ios' });
    expect(error.message).not.toContain('audio.m4a');
  });
});

describe('reportVoiceAudioReset (TWRING-APP-G)', () => {
  beforeEach(() => {
    sentry.captureException.mockClear();
    sentry.captureMessage.mockClear();
  });

  it('another app holding the audio session (561017449) is a warning, not a client error', () => {
    reportVoiceAudioReset(
      new Error('The operation couldn’t be completed. (OSStatus error 561017449.)'),
    );
    expect(sentry.captureException).not.toHaveBeenCalled();
    expect(sentry.captureMessage).toHaveBeenCalledWith(
      'voice_audio_reset_session_busy',
      expect.objectContaining({ level: 'warning' }),
    );
  });

  it('other OSStatus codes stay client errors', () => {
    reportVoiceAudioReset(new Error('OSStatus error 560557684'));
    expect(sentry.captureMessage).not.toHaveBeenCalled();
    const [error] = sentry.captureException.mock.calls[0] as [Error];
    expect(error.message).toContain('voice_audio_reset');
  });
});

describe('reportAudioEvent', () => {
  beforeEach(() => {
    initSentry({
      ok: true,
      env: { SENTRY_DSN: 'https://example.invalid', CORD_ENV: 'development' },
    } as MobileEnvResult);
    sentry.captureMessage.mockClear();
    sentry.addBreadcrumb.mockClear();
  });

  it('a Speaker or Phone switch that keeps the call audio is a breadcrumb, not a warning', () => {
    reportAudioEvent({
      kind: 'route',
      reason: 'category_change',
      category: 'AVAudioSessionCategoryPlayAndRecord',
      output: 'Speaker',
    });
    expect(sentry.addBreadcrumb).toHaveBeenCalledOnce();
    expect(sentry.captureMessage).not.toHaveBeenCalled();
  });

  it('a switch that leaves no audio output at all is still reported', () => {
    reportAudioEvent({
      kind: 'route',
      reason: 'category_change',
      category: 'AVAudioSessionCategoryPlayAndRecord',
      output: 'none',
    });
    expect(sentry.captureMessage).toHaveBeenCalledOnce();
  });

  it('a category change that leaves call audio is still reported', () => {
    reportAudioEvent({
      kind: 'route',
      reason: 'category_change',
      category: 'AVAudioSessionCategoryAmbient',
    });
    expect(sentry.captureMessage).toHaveBeenCalledWith(
      'call_audio_route_category_change',
      expect.objectContaining({ level: 'warning' }),
    );
  });

  it('gives each audio message its own fingerprint and tags the app state (TWRING-APP-7)', () => {
    reportAudioEvent({ kind: 'route', reason: 'no_route' });
    expect(sentry.captureMessage).toHaveBeenCalledWith('call_audio_route_no_route', {
      level: 'warning',
      fingerprint: ['{{ default }}', 'call_audio_route_no_route'],
      tags: { platform: 'ios', appState: 'background' },
    });
  });

  it('an interruption is only a breadcrumb; a missing route is still reported', () => {
    reportAudioEvent({ kind: 'interruption', reason: 'began', cause: 'default' });
    expect(sentry.captureMessage).not.toHaveBeenCalled();
    expect(sentry.addBreadcrumb).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'audio_event',
        data: { kind: 'interruption', reason: 'began', cause: 'default', appState: 'background' },
      }),
    );
    reportAudioEvent({ kind: 'route', reason: 'no_route' });
    expect(sentry.captureMessage).toHaveBeenCalledOnce();
  });

  it('reports an interruption the call never recovered from', () => {
    reportInterruptionUnrecovered({
      endedBy: 'LIVEKIT_CONNECT_FAILED',
      pausedMs: 4200,
      reactivateAttempts: 2,
      otherCallActive: 'no',
    });
    expect(sentry.captureMessage).toHaveBeenCalledWith('call_audio_interruption_unrecovered', {
      level: 'warning',
      fingerprint: ['{{ default }}', 'call_audio_interruption_unrecovered'],
      tags: {
        platform: 'ios',
        appState: 'background',
        endedBy: 'LIVEKIT_CONNECT_FAILED',
        otherCallActive: 'no',
      },
      extra: { pausedMs: 4200, reactivateAttempts: 2 },
    });
  });
});

describe('release and dist', () => {
  it('uses the embedded version and build number, and passes dist to Sentry', () => {
    expect(appRelease()).toEqual({ release: 'com.twring.app@1.0.0+48', dist: '48' });
    sentry.init.mockClear();
    initSentry({
      ok: true,
      env: { SENTRY_DSN: 'https://example.invalid', CORD_ENV: 'development' },
    } as MobileEnvResult);
    expect(sentry.init).toHaveBeenCalledWith(
      expect.objectContaining({ release: 'com.twring.app@1.0.0+48', dist: '48' }),
    );
  });

  it('matches the Android upload name, staging id included', () => {
    platform.OS = 'android';
    try {
      expect(appRelease()).toEqual({ release: 'com.twring.app@1.0.0+50', dist: '50' });
      constants.expoConfig.android.package = 'com.twring.app.staging';
      expect(appRelease().release).toBe('com.twring.app.staging@1.0.0+50');
    } finally {
      platform.OS = 'ios';
      constants.expoConfig.android.package = 'com.twring.app';
    }
  });

  it('uses the staging bundle id on iOS', () => {
    constants.expoConfig.ios.bundleIdentifier = 'com.twring.app.staging';
    try {
      expect(appRelease().release).toBe('com.twring.app.staging@1.0.0+48');
    } finally {
      constants.expoConfig.ios.bundleIdentifier = 'com.twring.app';
    }
  });
});

describe('screen and call-state breadcrumbs', () => {
  it('records the route without its query and call status changes', () => {
    sentry.addBreadcrumb.mockClear();
    routeBreadcrumb('/chats/agt_1?q=secret');
    callStateBreadcrumb('idle', 'connecting');
    expect(sentry.addBreadcrumb).toHaveBeenNthCalledWith(1, {
      category: 'navigation',
      level: 'info',
      message: '/chats/agt_1',
    });
    expect(sentry.addBreadcrumb).toHaveBeenNthCalledWith(2, {
      category: 'call',
      level: 'info',
      message: 'call_state',
      data: { from: 'idle', to: 'connecting' },
    });
  });
});

describe('NegotiationError after a call closes (TWRING-APP-C)', () => {
  const event = (type: string, mechanism = 'onunhandledrejection') =>
    ({
      exception: { values: [{ type, mechanism: { type: mechanism, handled: false } }] },
    }) as never;

  beforeEach(() => {
    callStateBreadcrumb('ENDED', 'IDLE');
    callStateBreadcrumb('IDLE', 'PREPARING');
    sentry.addBreadcrumb.mockClear();
  });

  it('is kept during an active call', () => {
    callStateBreadcrumb('PREPARING', 'ACTIVE');
    const e = event('NegotiationError');
    expect(dropLateNegotiation(e)).toBe(e);
  });

  it('is dropped while the call is closing and after it ended, leaving a breadcrumb', () => {
    callStateBreadcrumb('ACTIVE', 'ENDING');
    expect(dropLateNegotiation(event('NegotiationError'))).toBeNull();
    callStateBreadcrumb('ENDING', 'ENDED');
    expect(dropLateNegotiation(event('NegotiationError'))).toBeNull();
    expect(sentry.addBreadcrumb).toHaveBeenCalledWith({
      category: 'call',
      level: 'info',
      message: 'livekit_negotiation_after_close',
    });
  });

  it('keeps other errors and other mechanisms while closing', () => {
    callStateBreadcrumb('ACTIVE', 'ENDING');
    const other = event('TypeError');
    const handled = event('NegotiationError', 'generic');
    expect(dropLateNegotiation(other)).toBe(other);
    expect(dropLateNegotiation(handled)).toBe(handled);
  });

  it('is reported again once the next call starts', () => {
    callStateBreadcrumb('ACTIVE', 'ENDED');
    callStateBreadcrumb('ENDED', 'IDLE');
    expect(dropLateNegotiation(event('NegotiationError'))).toBeNull();
    callStateBreadcrumb('IDLE', 'PREPARING');
    const e = event('NegotiationError');
    expect(dropLateNegotiation(e)).toBe(e);
  });
});

describe('initSentry', () => {
  it('keeps web addresses out of the reports iOS sends by itself after a hard crash', () => {
    initSentry({
      ok: true,
      env: { SENTRY_DSN: 'https://example.invalid', CORD_ENV: 'development' },
    } as MobileEnvResult);
    expect(sentry.init).toHaveBeenCalledWith(
      expect.objectContaining({ enableNetworkBreadcrumbs: false, sendDefaultPii: false }),
    );
  });
});
