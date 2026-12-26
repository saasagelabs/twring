import { generateSealKeyPair, INITIAL_CALL_STATE, isActive, userRef } from '@twring/contracts';
import Constants from 'expo-constants';
import { router } from 'expo-router';
import { useEffect } from 'react';
import { Alert, AppState, Platform } from 'react-native';

import { relayUrl } from '@twring/config/mobile';

import { twringApi } from '@/api';
import { createTwringApi, type TwringApi } from '@/api/client';
import { appVersionLabel } from '@/api/app-version';
import { addBeforeSignOut, authController, hostedApiAuth } from '@/auth';
import { installRandomValues } from '@/auth/random-values';
import { mobileEnv } from '@/config/env';
import { getAccessState, subscribeAccess } from '../access/store';
import { createBillingSignIn } from '../billing/sign-in';
import { billingBreadcrumb, reportSealSelfTestFailed } from '@/observability/sentry';
import { purchases } from '../platform/purchases';
import { sealKeys } from '@/platform/seal-keys';
import { onActiveServerChanged } from '@/servers/active';
import { selfhost } from '@/servers/auth';
import { profileStore } from '@/servers/profiles';
import { isSealedPush, openedSealedRoute } from '@/servers/sealed-push';
import { answerWhenReady } from '@/servers/ready';
import { createRingRegistration, selfhostRegistrationDeps } from '@/servers/ring-registration';
import { serverChecked, setServerRingHooks } from '@/servers/switching';
import { openCallScreen } from '@/call/call-screen';
import { callController } from '@/call/session';
import { startCall } from '@/call/start';
import { autoListenTarget } from '@/threads/auto-listen';
import { ringPlatform } from '@/platform/ring';
import { secureStore } from '@/platform/secure-store';

import { flushDeclines } from './declines';
import { forgetMissedSeen } from './missed-seen';
import { hostedSealCalls } from './hosted-seal';
import { expiryOnPhone } from './invite-state';
import { parsePush, type RegisterDeviceRequest, type RingPush } from './protocol';
import { createRingWatch } from './ring-watch';
import { loadDeviceId } from './device-id';
import { HandledRings } from './handled-rings';
import { showsInAppRing } from './in-app-ring';
import { answerSystemRing, type AnsweredRoute, type SystemAnswerDeps } from './system-answer';
import { answeredRing, createSystemCallSync, openedNotificationRoute } from './system-call';

const NOTIFICATIONS_ASKED_KEY = 'cord.ring_notifications_asked';
const PENDING_DEVICE_KEY = 'cord.ring_pending_device';

let deviceIdPromise: Promise<string> | undefined;

/** This install's id (device-id.ts). A failed read is retried on the next call. */
function deviceId(): Promise<string> {
  deviceIdPromise ??= loadDeviceId(secureStore, Platform.OS === 'ios' ? 'ios' : 'android').catch(
    (error: unknown) => {
      deviceIdPromise = undefined;
      throw error;
    },
  );
  return deviceIdPromise;
}

/** This phone's ring registration id for an answer; an unreadable keychain answers without it. */
export function answerDeviceId(): Promise<string | undefined> {
  return deviceId().catch(() => undefined);
}

function appVariant(): RegisterDeviceRequest['app_variant'] {
  const value: unknown = Constants.expoConfig?.extra?.appVariant;
  return value === 'staging' || value === 'production' ? value : 'development';
}

let hostedClient: TwringApi | undefined;
/**
 * Twring's own service, whatever server is active: hosted registration never goes to a
 * self-hosted server.
 */
function hostedApi(): TwringApi | undefined {
  if (hostedClient !== undefined || !mobileEnv.ok) return hostedClient;
  const auth = hostedApiAuth();
  if (auth === undefined) return undefined;
  hostedClient = createTwringApi({
    baseUrl: mobileEnv.env.API_BASE_URL,
    requireSecureMedia: mobileEnv.env.CORD_ENV !== 'development',
    appVersion: appVersionLabel(Constants.expoConfig, Platform.OS),
    auth,
  });
  return hostedClient;
}

/** This phone's push registration with whichever server is active. */
export const ringRegistration = createRingRegistration({
  active: () => profileStore.active(),
  base: {
    getToken: () => ringPlatform.getPushToken(),
    deviceId,
    setRingAccount: (ref) => ringPlatform.setRingAccount(ref),
    deleteToken: () => ringPlatform.deletePushToken(),
    getPendingDeviceId: () => secureStore.getItemAsync(PENDING_DEVICE_KEY).catch(() => null),
    setPendingDeviceId: async (id) => {
      if (id === null) await secureStore.deleteItemAsync(PENDING_DEVICE_KEY);
      else await secureStore.setItemAsync(PENDING_DEVICE_KEY, id);
    },
    appVariant: appVariant(),
    platform: Platform.OS === 'ios' ? 'ios' : 'android',
    // Android sends the token only with notifications on (no ring could show without them). iOS
    // rings through CallKit, which needs no notification permission.
    notificationsAllowed: () =>
      Platform.OS !== 'android' || ringPlatform.permissions().notifications,
    ...(ringPlatform.getAlertToken !== undefined && {
      getAlertToken: () => ringPlatform.getAlertToken?.() ?? Promise.resolve(null),
    }),
  },
  // Sends this install's seal key; Android then shows the agent and first line of a message.
  hosted: hostedSealCalls({
    register: (id, request) =>
      hostedApi()?.registerDevice(id, request) ?? Promise.resolve(undefined),
    unregister: async (id) => {
      await hostedApi()?.unregisterDevice(id);
    },
    store: secureStore,
    sealKeys,
    keyPair: () => {
      installRandomValues();
      return generateSealKeyPair();
    },
  }),
  selfhost: (profile) =>
    selfhostRegistrationDeps(profile, {
      fetch: (url, init) => fetch(url, init),
      relayUrl: mobileEnv.ok ? relayUrl(mobileEnv.env) : '',
      ready: serverChecked,
      token: () => selfhost.api.token(),
    }),
  sealSelfTest: () => sealKeys.selfTest(),
  reportSealSelfTestFailed,
});

/** The active profile's registration (Settings: forget, rings off). */
export const pushRegistration = {
  forget: () => ringRegistration.current().forget(),
  signedOut: () => ringRegistration.current().signedOut(),
};

onActiveServerChanged(() => ringRegistration.activeChanged());
setServerRingHooks({
  start: (serverId) => ringRegistration.startForServer(serverId),
  stop: (serverId) => ringRegistration.stopForServer(serverId),
});

/** Plans at hosted sign-in: the store account, this phone's free-minutes claim, the trial. */
const billingSignIn = createBillingSignIn({
  purchases,
  api: hostedApi,
  deviceId,
  failed: billingBreadcrumb,
});

// Signing out first removes this phone's registration, while the session can still do it.
addBeforeSignOut(async () => {
  try {
    await pushRegistration.signedOut();
  } finally {
    // The store forgets the account too (never throws).
    await billingSignIn.signedOut();
    // The next account must not inherit this one's seen missed calls.
    await forgetMissedSeen().catch(() => undefined);
  }
});

/** Sends declines tapped on the notification. */
export async function sendQueuedDeclines(): Promise<void> {
  const api = twringApi();
  if (api === undefined) return;
  await flushDeclines(
    {
      take: () => ringPlatform.takePendingDeclines(),
      requeue: (id) => ringPlatform.queueDecline(id),
    },
    (id, request) => api.declineInvite(id, request),
  );
}

/**
 * Ring screens opened before the root navigator has mounted (a ring or notification that started
 * the app) wait here and open once it is ready: expo-router throws on an earlier push. Only the
 * latest incoming ring waits; a newer invite replaces an older one.
 */
let navigatorReady = false;
const queuedRoutes: Array<() => void> = [];
let queuedIncoming: { inviteId: string; open: () => void } | undefined;

function navigate(go: () => void): void {
  if (navigatorReady) go();
  else queuedRoutes.push(go);
}

/** The root layout's navigator has mounted (true) or gone (false). */
export function setRingNavigatorReady(ready: boolean): void {
  navigatorReady = ready;
  if (!ready) return;
  const incoming = queuedIncoming;
  queuedIncoming = undefined;
  incoming?.open();
  queuedRoutes.splice(0).forEach((go) => go());
}

/** A ring screen is waiting for the navigator: the app opens on it, never on first run. */
export function ringRouteQueued(): boolean {
  return queuedIncoming !== undefined || queuedRoutes.length > 0;
}

/** The invite whose incoming-call screen is showing, so a repeat push does not stack another. */
let showing: string | undefined;
export function setShowingInvite(inviteId: string | undefined): void {
  showing = inviteId;
}

/** Invites already answered, declined or cancelled: a late or repeated push stays quiet. */
const handledRings = new HandledRings();
export function markRingHandled(inviteId: string): void {
  handledRings.mark(inviteId);
  if (showing === inviteId) showing = undefined;
  if (queuedIncoming?.inviteId === inviteId) queuedIncoming = undefined;
}

/** Opens the incoming-call screen (app in the foreground, or opened from the ring). */
export function showIncoming(
  push: Pick<RingPush, 'invite_id'> & Partial<RingPush>,
  now: () => number = Date.now,
): void {
  if (handledRings.has(push.invite_id)) return;
  const call = callController()?.getView().call;
  const inviteId = push.invite_id;
  if (
    !showsInAppRing({
      systemRingScreen: ringPlatform.systemRingScreen === true,
      showing: showing ?? queuedIncoming?.inviteId,
      inviteId,
      inCall: call !== undefined && isActive(call),
    })
  )
    return;
  // The ring's clock starts now, not when a cold start finally opens the screen.
  const receivedAt = now();
  const expiresAt =
    push.expires_at !== undefined && push.server_time !== undefined
      ? expiryOnPhone(push.expires_at, push.server_time, receivedAt)
      : undefined;
  const open = () => {
    // Answered, cancelled or over while it waited: it never opens.
    if (handledRings.has(inviteId) || (expiresAt !== undefined && now() >= expiresAt)) {
      if (showing === inviteId) showing = undefined;
      return;
    }
    try {
      router.push({
        pathname: '/incoming/[inviteId]',
        params: {
          inviteId,
          receivedAt: String(receivedAt),
          ...(push.agent_id !== undefined && { agentId: push.agent_id }),
          ...(push.agent_name !== undefined && { agentName: push.agent_name }),
          ...(push.reason !== undefined && { reason: push.reason }),
          ...(push.expires_at !== undefined && { expiresAt: push.expires_at }),
          ...(push.server_time !== undefined && { serverTime: push.server_time }),
        },
      });
      showing = inviteId;
    } catch {
      if (showing === inviteId) showing = undefined;
    }
  };
  if (navigatorReady) open();
  else queuedIncoming = { inviteId, open };
}

/** iOS: rings being answered from the system call screen, kept off the in-app ring screen. */
const systemAnswering = new Set<string>();
/** iOS: the screen for a ring answered while the app was in the background. */
let routeWhenActive: AnsweredRoute | undefined;

function openAnswered(route: AnsweredRoute): void {
  navigate(() => {
    if (route.pathname === '/call') openCallScreen();
    else router.push(route);
  });
}

function showWhenActive(route: AnsweredRoute): void {
  if (AppState.currentState === 'active') openAnswered(route);
  else routeWhenActive = route;
}

function showRouteWhenActive(): void {
  const route = routeWhenActive;
  routeWhenActive = undefined;
  if (route !== undefined) openAnswered(route);
}

function systemAnswerDeps(): SystemAnswerDeps {
  const api = () => {
    const client = twringApi();
    if (client === undefined) throw new Error('signed out');
    return client;
  };
  return {
    answerInvite: async (inviteId) =>
      api().answerInvite(inviteId, { deviceId: await answerDeviceId() }),
    latestAgentMessage: async (agentId) => {
      const page = await api().listMessages(agentId, { limit: 20 });
      return autoListenTarget(
        [...page.messages].sort((a, b) => a.seq - b.seq),
        true,
      );
    },
    speechSource: (agentId, messageId) => api().messageSpeechUrl(agentId, messageId),
    speakThenEnd: (source) => {
      if (ringPlatform.speakThenEndSystemCall) ringPlatform.speakThenEndSystemCall(source);
      else ringPlatform.endSystemCall?.();
    },
    endSystemCall: () => ringPlatform.endSystemCall?.(),
    joinCall: (target, session) => {
      if (!systemCallSync.answering()) {
        // Ended on the system call screen meanwhile: a call already in the app goes on.
        void callController()?.endOnServer(session.call_id);
        return false;
      }
      startCall(target, session, { open: false });
      return true;
    },
    showWhenActive,
    notify: (title, body) => ringPlatform.notify?.(title, body),
  };
}

/** iOS: a ring answered on the system call screen, also after a cold start. */
function takeAnsweredRing(): void {
  const push = answeredRing(ringPlatform.takeAnsweredRing?.());
  if (push === undefined || systemAnswering.has(push.invite_id)) return;
  systemAnswering.add(push.invite_id);
  systemCallSync.answerStarted();
  // A ring answered at cold start: a self-hosted server's token is released only after its check.
  void answerWhenReady({ active: () => profileStore.active(), ready: serverChecked }, () =>
    answerSystemRing(push, systemAnswerDeps()),
  ).finally(() => {
    systemAnswering.delete(push.invite_id);
    systemCallSync.answerSettled();
  });
}

/** iOS: a tapped message or missed-call notification. */
function takeOpenedNotification(): void {
  const data = ringPlatform.takeOpenedNotification?.();
  if (isSealedPush(data)) {
    // From a self-hosted server: opened with its seal key; one that does not open just opens the app.
    void openedSealedRoute(data, {
      active: () => profileStore.active(),
      secrets: (serverId) => profileStore.secrets(serverId),
      now: () => Date.now(),
    }).then((route) => {
      if (route !== undefined) navigate(() => router.push(route));
    });
    return;
  }
  // Hosted alerts name their account: one for an account no longer signed in here is ignored.
  const state = authController()?.getState();
  const account =
    state?.status === 'signed_in'
      ? userRef(state.userId)
      : state?.status === 'disabled'
        ? undefined
        : null;
  const route = openedNotificationRoute(data, account);
  if (route !== undefined) navigate(() => router.push(route));
}

/** iOS: hang-up and mute on the system call screen drive the app's call, and back. */
const systemCallSync = createSystemCallSync({
  view: () => callController()?.getView() ?? { call: INITIAL_CALL_STATE, muted: false },
  endSystemCall: () => ringPlatform.endSystemCall?.(),
  setSystemCallMuted: (muted) => ringPlatform.setSystemCallMuted?.(muted),
  hangUp: () => void callController()?.hangUp(),
  setMuted: (muted) => void callController()?.setMuted(muted),
});

function syncSystemCall(): () => void {
  const unsubscribe = callController()?.subscribe(() => systemCallSync.changed());
  const ended = ringPlatform.onSystemCallEnded?.((last) => systemCallSync.systemCallEnded(last));
  const muted = ringPlatform.onSystemCallMuted?.((value) => systemCallSync.systemCallMuted(value));
  return () => {
    unsubscribe?.();
    ended?.();
    muted?.();
  };
}

/** iOS: a ring on the system call screen closes when the server says it is over. */
function watchSystemRings(): () => void {
  if (ringPlatform.ringingInvites === undefined || ringPlatform.ringOver === undefined) {
    return () => undefined;
  }
  const listInvites = () => ringPlatform.ringingInvites?.() ?? Promise.resolve([]);
  const ringOver = (inviteId: string, status: string) => ringPlatform.ringOver?.(inviteId, status);
  const watch = createRingWatch({
    ringing: () => listInvites(),
    getStatus: async (inviteId, signal) => {
      const api = twringApi();
      if (api === undefined) throw new Error('signed out');
      return (await api.getInvite(inviteId, signal)).status;
    },
    ringOver: (inviteId, status) => ringOver(inviteId, status),
    setInterval: (run, ms) => setInterval(run, ms),
    clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
  });
  // Rings that showed before JS was listening (a push that woke the app).
  void listInvites().then((ids) => ids.forEach((id) => watch.watch(id)));
  const shown = ringPlatform.onRingShown?.((inviteId) => watch.watch(inviteId));
  return () => {
    shown?.();
    watch.stopAll();
  };
}

/** A ring the push never delivered (or that came while the app was closed) still gets answered. */
async function showPendingInvite(): Promise<void> {
  const invites = await twringApi()
    ?.pendingInvites()
    .catch(() => undefined);
  const invite = invites?.find((pending) => !systemAnswering.has(pending.invite_id));
  if (invite !== undefined) showIncoming(invite);
}

/**
 * Asks once per install, in words, before the system prompt: agents ringing is the reason
 * notifications matter. A "no" is respected; Settings shows how to turn it on later.
 */
async function askForNotificationsOnce(): Promise<void> {
  if (ringPlatform.permissions().notifications) return;
  const asked = await secureStore.getItemAsync(NOTIFICATIONS_ASKED_KEY).catch(() => null);
  if (asked !== null) return;
  await secureStore.setItemAsync(NOTIFICATIONS_ASKED_KEY, '1').catch(() => undefined);
  Alert.alert(
    'Let your agents ring you',
    'When one of your agents needs you, Twring rings this phone like a call. Allow notifications ' +
      'so you hear it, even with the phone locked.',
    [
      { text: 'Not now', style: 'cancel' },
      { text: 'Allow', onPress: () => void allowNotifications() },
    ],
  );
}

/** Asks for notifications; once allowed, this phone is registered so agents can ring it. */
export async function allowNotifications(): Promise<boolean> {
  const granted = await ringPlatform.requestNotifications();
  if (granted) registerSignedIn();
  return granted;
}

/** Registers for the signed-in account of the active server (hosted, or a self-hosted person). */
function registerSignedIn(): void {
  if (profileStore.active().kind === 'selfhost') {
    const state = selfhost.state();
    if (state.status === 'signed_in') void ringRegistration.signedIn(state.userId);
    return;
  }
  const state = authController()?.getState();
  if (state?.status === 'signed_in') void ringRegistration.signedIn(state.userId);
  else if (state?.status === 'disabled') void ringRegistration.signedIn('dev-user');
}

/**
 * Runs the plan work after every hosted sign-in, whether or not notifications are allowed (one
 * free account per phone needs the install id even when push is off). Never blocks sign-in.
 */
export function useBillingSignIn(): void {
  useEffect(() => {
    const check = () => {
      if (profileStore.active().kind !== 'hosted') return;
      const state = authController()?.getState();
      const member = getAccessState().status === 'member';
      if (state?.status === 'signed_in') void billingSignIn.signedIn(state.userId, member);
    };
    check();
    // A step refused or offline is tried again at the next access change or return to the app.
    const unsubscribe = authController()?.subscribe(check);
    const unsubscribeAccess = subscribeAccess(check);
    const appState = AppState.addEventListener('change', (next) => {
      if (next === 'active') check();
    });
    return () => {
      unsubscribe?.();
      unsubscribeAccess();
      appState.remove();
    };
  }, []);
}

/**
 * Whether agents can ring this phone now:
 * - `on`: a member is signed in;
 * - `off`: nobody is signed in, or Twring is full for the account;
 * - `unknown`: sign-in or access is still being read (a cold start, up to 8 seconds offline), or
 *   the access check failed.
 */
export type RingState = 'on' | 'off' | 'unknown';

/** The ring state from the root layout's sign-in and access (`signedIn` includes sign-in off). */
export function ringState(app: {
  loading: boolean;
  signedIn: boolean;
  member: boolean;
  full: boolean;
}): RingState {
  if (app.loading) return 'unknown';
  if (!app.signedIn) return 'off';
  if (app.member) return 'on';
  return app.full ? 'off' : 'unknown';
}

/**
 * Wires the ring into the app while a member is signed in: registers for pushes, opens the
 * incoming-call screen on a ring, and sends declines tapped on the notification. Only a real
 * sign-out or a full answer clears the stored ring account. While the state is unknown it
 * stays as it is: the ring gates and the iPhone's message alerts read it, and clearing it at
 * every cold start silenced rings and hid message text until access was known.
 */
export function useRingCoordinator(state: RingState): void {
  useEffect(() => {
    if (!ringPlatform.supported || state === 'unknown') return;
    if (state === 'off') {
      void pushRegistration.signedOut();
      return;
    }
    const refresh = () => {
      registerSignedIn();
      void sendQueuedDeclines();
      void showPendingInvite();
      takeAnsweredRing();
      showRouteWhenActive();
      takeOpenedNotification();
    };
    refresh();
    void askForNotificationsOnce();
    const subscriptions = [
      authController()?.subscribe(() => {
        // Hosted sign-in changes only move the hosted registration.
        if (profileStore.active().kind !== 'hosted') return;
        const state = authController()?.getState();
        if (state?.status === 'signed_in') void ringRegistration.signedIn(state.userId);
        else if (state?.status === 'signed_out') void pushRegistration.signedOut();
      }),
      selfhost.subscribe(registerSignedIn),
      ringPlatform.onRing((data) => {
        const push = parsePush(data);
        if (push?.type === 'cord.ring') showIncoming(push);
      }),
      ringPlatform.onRingCancel((data) => {
        const push = parsePush({ type: 'cord.ring_cancel', ...(data as object) });
        if (push?.type === 'cord.ring_cancel') markRingHandled(push.invite_id);
      }),
      ringPlatform.onRingDeclined(() => void sendQueuedDeclines()),
      ringPlatform.onPushToken((token) => void ringRegistration.current().tokenRefreshed(token)),
      ringPlatform.onAlertToken?.(() => void ringRegistration.current().alertTokenRefreshed()),
      ringPlatform.onRingAnswered?.(takeAnsweredRing),
      ringPlatform.onNotificationOpened?.(takeOpenedNotification),
      syncSystemCall(),
      watchSystemRings(),
    ];
    const appState = AppState.addEventListener('change', (state) => {
      if (state === 'active') refresh();
    });
    return () => {
      subscriptions.forEach((unsubscribe) => unsubscribe?.());
      appState.remove();
    };
  }, [state]);
}
