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
  expoConfig: { version: '1.0.0', ios: { buildNumber: '48' }, android: { versionCode: 50 } },
}));
vi.mock('expo-constants', () => ({ default: constants }));
vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  AppState: { currentState: 'background' },
}));

import {
  appRelease,
  callStateBreadcrumb,
  initSentry,
  routeBreadcrumb,
  reportAudioEvent,
  reportClientError,
  reportInterruptionUnrecovered,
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
    reportInterruptionUnrecovered();
    expect(sentry.captureMessage).toHaveBeenCalledWith('call_audio_interruption_unrecovered', {
      level: 'warning',
      fingerprint: ['{{ default }}', 'call_audio_interruption_unrecovered'],
      tags: { platform: 'ios', appState: 'background' },
    });
  });
});

describe('release and dist', () => {
  it('uses the embedded version and build number, and passes dist to Sentry', () => {
    expect(appRelease()).toEqual({ release: 'cord-mobile@1.0.0+48', dist: '48' });
    sentry.init.mockClear();
    initSentry({
      ok: true,
      env: { SENTRY_DSN: 'https://example.invalid', CORD_ENV: 'development' },
    } as MobileEnvResult);
    expect(sentry.init).toHaveBeenCalledWith(
      expect.objectContaining({ release: 'cord-mobile@1.0.0+48', dist: '48' }),
    );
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
