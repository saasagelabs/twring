import { describe, expect, it } from 'vitest';

import type { Timers } from '../call/timers';
import { isDeepLink, opensFirstRun, rootGate, within } from './root-gate';

const base = {
  loading: false,
  accessPending: false,
  fontsReady: true,
  linkKnown: true,
  member: true,
  firstRunDecided: true,
  deepLink: false,
  slow: false,
  splashUp: true,
  redesign: true,
};

describe('rootGate', () => {
  it('signed out: the app mounts once the session is read', () => {
    expect(rootGate({ ...base, member: false, firstRunDecided: false, loading: true })).toBe(
      'nothing',
    );
    expect(rootGate({ ...base, member: false, firstRunDecided: false })).toBe('app');
  });

  it('cold open signed in, first run seen or a saved list: mounts once decided', () => {
    expect(rootGate({ ...base, firstRunDecided: false })).toBe('nothing');
    expect(rootGate(base)).toBe('app');
  });

  it('first install, then sign-in in the same run: holds the member app until decided', () => {
    expect(rootGate({ ...base, member: false, firstRunDecided: false })).toBe('app');
    expect(rootGate({ ...base, member: true, firstRunDecided: false })).toBe('nothing');
    expect(rootGate({ ...base, member: true, firstRunDecided: true })).toBe('app');
  });

  it('slow path: StartupWait after 3 s, only with the redesign', () => {
    expect(rootGate({ ...base, firstRunDecided: false, slow: true })).toBe('startup-wait');
    expect(rootGate({ ...base, firstRunDecided: false, slow: true, redesign: false })).toBe(
      'nothing',
    );
  });

  it('a deep link cold start does not wait for first run, but waits to know the link', () => {
    expect(rootGate({ ...base, firstRunDecided: false, deepLink: true })).toBe('app');
    expect(rootGate({ ...base, linkKnown: false })).toBe('nothing');
  });
});

describe('isDeepLink', () => {
  it('the start of the app is not a deep link', () => {
    for (const url of [
      null,
      undefined,
      '',
      'twring://',
      'twring:///',
      'exp+twring://expo-development-client/?url=x',
    ])
      expect(isDeepLink(url)).toBe(false);
  });

  it('a screen link is', () => {
    expect(isDeepLink('twring://incoming/abc')).toBe(true);
    expect(isDeepLink('twring:///call?x=1')).toBe(true);
    expect(isDeepLink('https://twring.com/pair?c=1')).toBe(true);
    expect(isDeepLink('https://twring.com/')).toBe(false);
  });
});

describe('sign-in mid-run, after the native splash has gone', () => {
  it('shows StartupWait at once instead of a blank window', () => {
    expect(rootGate({ ...base, firstRunDecided: false, splashUp: false })).toBe('startup-wait');
    expect(rootGate({ ...base, firstRunDecided: false, splashUp: true })).toBe('nothing');
  });
});

describe('within', () => {
  function manualTimers() {
    const pending: Array<() => void> = [];
    const timers: Timers = {
      now: () => 0,
      setTimeout: (run) => {
        pending.push(run);
        return () => pending.splice(pending.indexOf(run), 1);
      },
    };
    return { timers, fire: () => pending.splice(0).forEach((run) => run()) };
  }

  it('gives the fallback when the work never settles', async () => {
    const { timers, fire } = manualTimers();
    const result = within(new Promise<string>(() => undefined), 3000, 'agents', timers);
    fire();
    expect(await result).toBe('agents');
  });

  it('gives the fallback when the work fails, and the value when it is in time', async () => {
    const { timers } = manualTimers();
    expect(await within(Promise.reject(new Error('x')), 1, 'agents', timers)).toBe('agents');
    expect(await within(Promise.resolve('onboarding'), 1, 'agents', timers)).toBe('onboarding');
  });
});

describe('opensFirstRun', () => {
  it('a ring queued while first run was decided wins over first run', () => {
    expect(opensFirstRun('onboarding', false)).toBe(true);
    expect(opensFirstRun('onboarding', true)).toBe(false);
    expect(opensFirstRun('agents', false)).toBe(false);
  });
});
