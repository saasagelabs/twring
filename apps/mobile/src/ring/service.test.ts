import { userRef } from '@twring/contracts';
import type * as ReactModule from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { AuthState } from '../auth/controller';

/**
 * The ring coordinator as the root layout drives it, on a stand-in for React's useEffect (it runs
 * again when its deps change, cleanup first) and a ring platform that records the stored ring
 * account: the value the ring gates (Android RingGate, iOS CordRingGate) and the iPhone's
 * notification service extension read.
 */

type Cleanup = (() => void) | undefined;
interface TestState {
  effect: { deps: unknown[]; cleanup: Cleanup } | undefined;
  beforeSignOut: (() => Promise<void>)[];
  auth: AuthState;
  authListeners: Set<() => void>;
  /** Every value written as the stored ring account, in order. */
  account: (string | null)[];
  registered: string[];
  unregistered: string[];
  tokensDeleted: number;
  /** iOS: the ring answered on the system call screen, waiting to be taken. */
  answeredRing: unknown;
}
const t = vi.hoisted((): TestState => ({
  effect: undefined,
  beforeSignOut: [],
  auth: { status: 'loading' },
  authListeners: new Set(),
  account: [],
  registered: [],
  unregistered: [],
  tokensDeleted: 0,
  answeredRing: undefined,
}));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactModule>();
  return {
    ...actual,
    useEffect: (run: () => Cleanup | void, deps: unknown[]) => {
      const last = t.effect;
      if (last !== undefined && deps.every((dep, i) => Object.is(dep, last.deps[i]))) return;
      last?.cleanup?.();
      const cleanup = run();
      t.effect = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
    },
  };
});

const off = () => () => undefined;
vi.mock('@/platform/ring', () => ({
  ringPlatform: {
    supported: true,
    getPushToken: () => Promise.resolve('fcm-1'),
    deletePushToken: () => {
      t.tokensDeleted += 1;
      return Promise.resolve();
    },
    setRingAccount: (ref: string | null) => t.account.push(ref),
    permissions: () => ({ notifications: true, fullScreen: true, channel: true }),
    requestNotifications: () => Promise.resolve(true),
    takePendingDeclines: () => [],
    queueDecline: () => undefined,
    onRing: off,
    onRingCancel: off,
    onRingDeclined: off,
    onPushToken: off,
    takeAnsweredRing: () => {
      const ring = t.answeredRing;
      t.answeredRing = undefined;
      return ring;
    },
  },
}));
vi.mock('./hosted-seal', () => ({
  hostedSealCalls: () => ({
    register: (id: string) => {
      t.registered.push(id);
      return Promise.resolve();
    },
    unregister: (id: string) => {
      t.unregistered.push(id);
      return Promise.resolve();
    },
  }),
}));
vi.mock('@/auth', () => ({
  addBeforeSignOut: (hook: () => Promise<void>) => t.beforeSignOut.push(hook),
  authController: () => ({
    getState: () => t.auth,
    subscribe: (listener: () => void) => {
      t.authListeners.add(listener);
      return () => t.authListeners.delete(listener);
    },
  }),
  hostedApiAuth: () => undefined,
}));
vi.mock('@/platform/secure-store', () => ({
  secureStore: {
    getItemAsync: (key: string) =>
      Promise.resolve(
        key === 'cord.push_device_id'
          ? 'device-1'
          : key === 'cord.ring_notifications_asked'
            ? '1'
            : null,
      ),
    setItemAsync: () => Promise.resolve(),
    deleteItemAsync: () => Promise.resolve(),
  },
}));
// The real registration (and PushRegistration under it): the '@/' alias only resolves when mocked.
vi.mock('@/servers/ring-registration', () => import('../servers/ring-registration'));
vi.mock('@/servers/profiles', () => ({ profileStore: { active: () => ({ kind: 'hosted' }) } }));
vi.mock('@/servers/auth', () => ({
  selfhost: {
    state: () => ({ status: 'signed_out' }),
    subscribe: off,
    api: { token: () => undefined },
  },
}));
vi.mock('@/servers/active', () => ({ onActiveServerChanged: off }));
vi.mock('@/servers/switching', () => ({
  serverChecked: () => Promise.resolve(),
  setServerRingHooks: () => undefined,
}));
vi.mock('@/servers/sealed-push', () => ({
  isSealedPush: () => false,
  openedSealedRoute: () => Promise.resolve(undefined),
}));
vi.mock('@/servers/ready', () => ({
  answerWhenReady: (_: unknown, run: () => Promise<void>) => run(),
}));
const app = vi.hoisted(() => ({
  currentState: 'active',
  listeners: new Set<(state: string) => void>(),
}));
vi.mock('react-native', () => ({
  Alert: { alert: () => undefined },
  AppState: {
    get currentState() {
      return app.currentState;
    },
    addEventListener: (_: string, listener: (state: string) => void) => {
      app.listeners.add(listener);
      return { remove: () => app.listeners.delete(listener) };
    },
  },
  Platform: { OS: 'android' },
}));
vi.mock('expo-constants', () => ({ default: { expoConfig: { extra: {} } } }));
const nav = vi.hoisted(() => ({ push: vi.fn(), openCallScreen: vi.fn() }));
vi.mock('expo-router', () => ({ router: { push: nav.push } }));
vi.mock('@twring/config/mobile', () => ({ relayUrl: () => '' }));
vi.mock('@/api', () => ({ twringApi: () => undefined }));
vi.mock('../access/store', () => ({
  getAccessState: () => ({ status: 'unknown' }),
  subscribeAccess: () => () => undefined,
}));
vi.mock('@/api/client', () => ({ ApiError: class extends Error {}, createTwringApi: () => ({}) }));
vi.mock('@/api/app-version', () => ({ appVersionLabel: () => 'test' }));
vi.mock('@/auth/random-values', () => ({ installRandomValues: () => undefined }));
vi.mock('@/config/env', () => ({ mobileEnv: { ok: false } }));
vi.mock('@/observability/sentry', () => ({
  reportSealSelfTestFailed: () => undefined,
  billingBreadcrumb: () => undefined,
}));
vi.mock('@/platform/seal-keys', () => ({ sealKeys: { selfTest: () => Promise.resolve(true) } }));
vi.mock('@/call/session', () => ({ callController: () => undefined }));
vi.mock('@/call/start', () => ({ startCall: () => Promise.resolve() }));
vi.mock('@/call/call-screen', () => ({ openCallScreen: nav.openCallScreen }));
vi.mock('@/threads/auto-listen', () => ({ autoListenTarget: () => undefined }));
/** What the answered ring opens. */
const answered = vi.hoisted((): { route: object } => ({ route: { pathname: '/call' } }));
vi.mock('./system-answer', () => ({
  answerSystemRing: async (_: unknown, deps: { showWhenActive: (route: object) => void }) => {
    // The server answers a moment later.
    await Promise.resolve();
    deps.showWhenActive(answered.route);
  },
}));

/** The facts the root layout has on each render (_layout.tsx). */
interface Layout {
  loading: boolean;
  signedIn: boolean;
  member: boolean;
  full: boolean;
}
const COLD_START: Layout = { loading: true, signedIn: false, member: false, full: false };
/** Signed in, access still unknown, being checked, or the check failed (offline). */
const ACCESS_PENDING: Layout = { loading: false, signedIn: true, member: false, full: false };
const MEMBER: Layout = { loading: false, signedIn: true, member: true, full: false };
const FULL: Layout = { loading: false, signedIn: true, member: false, full: true };
const SIGNED_OUT: Layout = { loading: false, signedIn: false, member: false, full: false };

const settle = () => new Promise((done) => setTimeout(done, 0));

/** A fresh app start: the service module (and its registration) loaded anew. */
async function start(): Promise<(layout: Layout) => void> {
  vi.resetModules();
  t.effect = undefined;
  t.beforeSignOut = [];
  t.auth = { status: 'loading' };
  t.authListeners.clear();
  t.account = [];
  t.registered = [];
  t.unregistered = [];
  t.tokensDeleted = 0;
  const { ringState, useRingCoordinator } = await import('./service');
  return (layout) => useRingCoordinator(ringState(layout));
}

describe('the stored ring account across sign-in, access and sign-out', () => {
  let render: (layout: Layout) => void;
  beforeEach(async () => {
    render = await start();
  });

  it('is left alone while sign-in is still loading at a cold start', async () => {
    render(COLD_START);
    await settle();

    expect(t.account).toEqual([]);
    expect(t.unregistered).toEqual([]);
    expect(t.tokensDeleted).toBe(0);
  });

  it('is left alone while access is checked (or could not be checked) for the account', async () => {
    t.auth = { status: 'signed_in', userId: 'user-1' };
    render(COLD_START);
    render(ACCESS_PENDING);
    await settle();

    expect(t.account).toEqual([]);
    expect(t.registered).toEqual([]);
  });

  it('is cleared when the cold start finds nobody signed in (a session that ended while closed)', async () => {
    render(COLD_START);
    t.auth = { status: 'signed_out' };
    render(SIGNED_OUT);
    await settle();

    expect(t.account).toEqual([null]);
  });

  it('names a member once access is known, and is cleared on a real sign-out', async () => {
    t.auth = { status: 'signed_in', userId: 'user-1' };
    render(COLD_START);
    render(ACCESS_PENDING);
    render(MEMBER);
    await settle();
    expect(t.account).toEqual([userRef('user-1')]);
    expect(t.registered).toEqual(['device-1']);

    // The session ended: the auth listener stops the rings, then the layout re-renders signed out.
    t.auth = { status: 'signed_out' };
    t.authListeners.forEach((listener) => listener());
    render(SIGNED_OUT);
    await settle();

    expect(t.account.at(-1)).toBeNull();
    expect(t.unregistered).toEqual(['device-1']);
    expect(t.tokensDeleted).toBe(1);
  });

  it('is cleared before signing out from the app, while the session still works', async () => {
    t.auth = { status: 'signed_in', userId: 'user-1' };
    render(MEMBER);
    await settle();

    expect(t.beforeSignOut).toHaveLength(1);
    await t.beforeSignOut[0]();

    expect(t.account).toEqual([userRef('user-1'), null]);
    expect(t.unregistered).toEqual(['device-1']);
  });

  it('is cleared for an account when Twring is full, which is not rung', async () => {
    t.auth = { status: 'signed_in', userId: 'user-1' };
    render(COLD_START);
    render(ACCESS_PENDING);
    render(FULL);
    await settle();

    expect(t.account).toEqual([null]);
    expect(t.registered).toEqual([]);
  });

  it('keeps a member registered while access is checked again', async () => {
    t.auth = { status: 'signed_in', userId: 'user-1' };
    render(MEMBER);
    await settle();
    render(ACCESS_PENDING);
    await settle();

    expect(t.account).toEqual([userRef('user-1')]);
    expect(t.unregistered).toEqual([]);
    expect(t.tokensDeleted).toBe(0);
  });
});

describe('a ring screen opened before the navigator has mounted', () => {
  beforeEach(() => nav.push.mockReset());

  it('waits for the navigator, opens once, and counts as the opening screen', async () => {
    vi.resetModules();
    const ring = await import('./service');
    ring.showIncoming({ invite_id: 'inv1' });
    ring.showIncoming({ invite_id: 'inv1' });
    expect(nav.push).not.toHaveBeenCalled();
    expect(ring.ringRouteQueued()).toBe(true);
    ring.setRingNavigatorReady(true);
    expect(nav.push).toHaveBeenCalledTimes(1);
    expect(ring.ringRouteQueued()).toBe(false);
  });

  it('a push that throws frees the invite, so the next ring can show', async () => {
    vi.resetModules();
    const ring = await import('./service');
    ring.setRingNavigatorReady(true);
    nav.push.mockImplementationOnce(() => {
      throw new Error('not mounted');
    });
    ring.showIncoming({ invite_id: 'inv1' });
    ring.showIncoming({ invite_id: 'inv1' });
    expect(nav.push).toHaveBeenCalledTimes(2);
  });

  it('a ring answered or cancelled while it waited never opens', async () => {
    vi.resetModules();
    const ring = await import('./service');
    ring.showIncoming({ invite_id: 'inv1' });
    ring.markRingHandled('inv1');
    ring.setRingNavigatorReady(true);
    expect(nav.push).not.toHaveBeenCalled();
  });

  it('a ring that expired while it waited never opens, and frees the invite', async () => {
    vi.resetModules();
    const ring = await import('./service');
    let clock = 1_000;
    ring.showIncoming(
      {
        invite_id: 'inv1',
        expires_at: '2026-01-01T00:00:30Z',
        server_time: '2026-01-01T00:00:00Z',
      },
      () => clock,
    );
    clock += 31_000;
    ring.setRingNavigatorReady(true);
    expect(nav.push).not.toHaveBeenCalled();
    ring.showIncoming({ invite_id: 'inv1' });
    expect(nav.push).toHaveBeenCalledTimes(1);
  });

  it('a newer ring replaces an older one waiting, and carries its receipt time', async () => {
    vi.resetModules();
    const ring = await import('./service');
    ring.showIncoming({ invite_id: 'old' }, () => 10);
    ring.showIncoming({ invite_id: 'new' }, () => 20);
    ring.setRingNavigatorReady(true);
    expect(nav.push).toHaveBeenCalledTimes(1);
    expect(nav.push.mock.calls[0]?.[0]).toMatchObject({
      params: { inviteId: 'new', receivedAt: '20' },
    });
  });
});

describe('the screen of a ring answered on the system call screen (iPhone)', () => {
  const answerRing = async () => {
    const render = await start();
    const ring = await import('./service');
    ring.setRingNavigatorReady(true);
    t.auth = { status: 'signed_in', userId: 'user-1' };
    t.answeredRing = {
      type: 'cord.ring',
      invite_id: 'inv1',
      agent_id: 'agt_1',
      agent_name: 'Hermes',
      reason: 'Build done',
      expires_at: '2026-01-01T00:00:30Z',
      server_time: '2026-01-01T00:00:00Z',
    };
    render(MEMBER);
    await settle();
  };
  beforeEach(() => {
    nav.push.mockReset();
    nav.openCallScreen.mockReset();
    app.currentState = 'active';
    app.listeners.clear();
    answered.route = { pathname: '/call' };
  });

  it('opens the one call screen, at once when the app is in front', async () => {
    await answerRing();
    expect(nav.openCallScreen.mock.calls).toEqual([[]]);
    expect(nav.push).not.toHaveBeenCalled();
  });

  it('opens the one call screen when the app comes to the front', async () => {
    app.currentState = 'background';
    await answerRing();
    expect(nav.openCallScreen).not.toHaveBeenCalled();
    app.currentState = 'active';
    app.listeners.forEach((listener) => listener('active'));
    expect(nav.openCallScreen.mock.calls).toEqual([[]]);
    app.listeners.forEach((listener) => listener('active'));
    expect(nav.openCallScreen).toHaveBeenCalledTimes(1);
  });

  it('opens a chat as before', async () => {
    answered.route = { pathname: '/chats/[agentId]', params: { agentId: 'agt_1' } };
    await answerRing();
    expect(nav.push.mock.calls).toEqual([[answered.route]]);
    expect(nav.openCallScreen).not.toHaveBeenCalled();
  });
});
