import { registerGlobals } from '@livekit/react-native';
import { useFonts } from 'expo-font';
import * as Linking from 'expo-linking';
import { DarkTheme, Stack, ThemeProvider, usePathname } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { StatusBar } from 'expo-status-bar';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { AppState, LogBox, StyleSheet, View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { useReducedMotion } from 'react-native-reanimated';
import { KeyboardProvider } from 'react-native-keyboard-controller';

import { useAuth } from '@/auth';
import { agentCache } from '@/agents/agent-cache';
import { systemTimers } from '@/call/timers';
import { checkAccess, useAccess, useAccessIdentity } from '@/access/store';
import { twringApi } from '@/api';
import { LaunchCover } from '@/components/LaunchCover';
import { StartupWait } from '@/components/StartupWait';
import {
  consentForUser,
  consentRoute,
  consentSnapshot,
  loadConsent,
  subscribeConsent,
} from '@/consent/state';
import { REDESIGN } from '@/config/redesign';
import { mobileEnv } from '@/config/env';
import { useSlowStart } from '@/hooks/slow-start';
import { setPerfSink, startupDone, startupMark } from '@/observability/perf';
import { initSentry, routeBreadcrumb, setCrashUser, wrapRoot } from '@/observability/sentry';
import {
  decideFirstRunRoute,
  firstRunOpened,
  firstRunOpening,
  firstRunUser,
  openFirstRun,
  subscribeFirstRunOpening,
} from '@/onboarding/state';
import { callBackgroundService } from '@/platform/call-service';
import { useShortcutRouting } from '@/platform/shortcut-routing';
import {
  claimShortcutsOwner,
  clearShortcutsOnAccountChange,
  openedFromShortcut,
} from '@/platform/shortcuts';
import {
  ringRouteQueued,
  ringState,
  setRingNavigatorReady,
  useBillingSignIn,
  useRingCoordinator,
} from '@/ring/service';
import { watchServerIdentity } from '@/servers/switching';
import { appSplash } from '@/startup/app-splash';
import { markAppLaidOut, markFirstScreenDrawn } from '@/startup/first-screen';
import { launchMode, type LaunchMode } from '@/startup/launch';
import {
  isDeepLink,
  OPENING_LINK_CAP_MS,
  opensFirstRun,
  rootGate,
  within,
} from '@/startup/root-gate';
import { FONT_ASSETS } from '@/theme/fonts';
// Demo line store: resets on sign-out and server change, remembers whether the line was on.
import '@/demo/demo-line-wiring';
import { callPalette } from '@/theme/tokens';

/** The navigator's own colours follow the app's, so no screen edge shows the stock black. */
const NAV_THEME = {
  ...DarkTheme,
  colors: {
    ...DarkTheme.colors,
    primary: callPalette.accent,
    background: callPalette.background,
    card: callPalette.surface,
    text: callPalette.textPrimary,
    border: callPalette.border,
    notification: callPalette.dangerFill,
  },
};

/** Back from a screen opened with no history (a notification, a shortcut) lands on the tabs. */
export const unstable_settings = { anchor: '(tabs)' };

// WebRTC globals must exist before any LiveKit code runs.
registerGlobals();

// LiveKit logs expected network churn (drops, retries, closed peers) at error level. The call state
// machine already handles and shows these; in development builds the LogBox toast they raise sat
// on top of the End button. Release builds have no LogBox.
if (__DEV__) {
  LogBox.ignoreLogs([
    /error reading from signal stream/,
    /fetch failed: java\.net\./,
    /could not createOffer with closed peer connection/,
    /ping timeout triggered/,
  ]);
}
initSentry(mobileEnv);
// No call exists at JS startup: clear a call service orphaned by a JS reload (ADR-019).
void callBackgroundService.stop().catch(() => undefined);
// Keep the splash up until the stored session is read and the first screen has laid out, so no
// protected screen flashes (ADR-021) and two screens never show at once (spec 5.1).
void SplashScreen.preventAutoHideAsync().catch(() => undefined);
// Staging and development builds print app-feel timings (adb logcat, ReactNativeJS); production
// keeps them in memory only.
if (!mobileEnv.ok || mobileEnv.env.CORD_ENV !== 'production') {
  setPerfSink((sample) => console.info('[perf]', JSON.stringify(sample)));
}

const savedAgents = agentCache();

/** The launch is decided once per JavaScript run: a return to the app never plays it again. */
let launchDecided = false;

/** Mounted with the navigator, after the startup wait: a shortcut tap can only navigate then. */
function ShortcutRouting() {
  useShortcutRouting();
  return null;
}

/** After the Stack in the tree: ring screens queued at a cold start open once it has mounted. */
function RingNavigatorReady() {
  useEffect(() => {
    setRingNavigatorReady(true);
    return () => setRingNavigatorReady(false);
  }, []);
  return null;
}

/** Leaves a breadcrumb per screen, so a native crash shows where the user was. */
function useRouteBreadcrumbs(): void {
  const pathname = usePathname();
  useEffect(() => routeBreadcrumb(pathname), [pathname]);
}

function RootLayout() {
  useRouteBreadcrumbs();
  const [fontsLoaded, fontError] = useFonts(FONT_ASSETS);
  const [fontsTimedOut, setFontsTimedOut] = useState(false);
  const auth = useAuth();
  const access = useAccess();
  const accessIdentity = useAccessIdentity();
  // Also loading until the saved servers are read (useAuth waits for them).
  const loading = auth.status === 'loading';
  const fontsReady = fontsLoaded || fontError !== null || fontsTimedOut;
  // Sign-in off (development only) lets the app run against an AUTH_MODE=dev gateway.
  const signedIn = auth.status === 'signed_in' || auth.status === 'disabled';
  const sameAccount =
    auth.status === 'disabled' || (auth.status === 'signed_in' && accessIdentity === auth.userId);
  const member = signedIn && sameAccount && access.status === 'member';
  const accessPending =
    signedIn && (!sameAccount || access.status === 'unknown' || access.status === 'checking');
  // Once per account on this phone: where voice, words and files go, before anything else.
  const consentUser = member ? firstRunUser(auth) : undefined;
  const consentLoaded = useSyncExternalStore(subscribeConsent, consentSnapshot);
  const consent = consentRoute({ member, consented: consentForUser(consentLoaded, consentUser) });
  useEffect(() => {
    if (consentUser !== undefined && consent === 'wait') void loadConsent(consentUser);
  }, [consentUser, consent]);
  const inApp = consent === 'app';
  // The link the app was opened with: a screen link skips first run on this cold start.
  const [opened, setOpened] = useState<{ deepLink: boolean } | undefined>(undefined);
  // The launch animation (spec 9) is decided with the opening link, in the same update, so the app
  // is never drawn a frame before the cover; the app waits for the link anyway.
  const reducedMotion = useReducedMotion();
  const [launch, setLaunch] = useState<LaunchMode>('skip');
  useEffect(() => {
    let live = true;
    // Capped: past it there is no link, so a slow read never holds the app.
    void within(Linking.getInitialURL(), OPENING_LINK_CAP_MS, null, systemTimers).then((url) => {
      if (!live) return;
      const deepLink = isDeepLink(url);
      setOpened({ deepLink });
      const firstThisRun = !launchDecided;
      launchDecided = true;
      setLaunch(
        REDESIGN
          ? launchMode({
              firstThisRun,
              // A ring can start the app in the background; iOS may still say inactive at launch.
              active: AppState.currentState !== 'background',
              deepLink,
              ringQueued: ringRouteQueued(),
              shortcut: openedFromShortcut(),
              reducedMotion,
            })
          : 'skip',
      );
    });
    return () => {
      live = false;
    };
    // Read once, on the first open: a later change of reduced motion does not replay it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const launchLaidOut = useCallback(() => appSplash.ready(), []);
  const launchDone = useCallback(() => setLaunch('skip'), []);
  // Only the first account into the app on this cold start goes where the link points.
  const [linkUsed, setLinkUsed] = useState(false);
  const deepLink = opened?.deepLink === true && !linkUsed;

  // First run is decided here before the member app mounts, on every entry into it, so a new
  // person opens straight on first run and Agents is never drawn for them.
  const firstRunFor = inApp ? firstRunUser(auth) : undefined;
  const [decidedFor, setDecidedFor] = useState<string | undefined>(undefined);
  const opening = useSyncExternalStore(subscribeFirstRunOpening, firstRunOpening);
  useEffect(() => {
    if (firstRunFor === undefined || decidedFor === firstRunFor || opened === undefined) return;
    const controller = new AbortController();
    // A screen link, or a ring or notification waiting to open its screen, opens that screen;
    // first run waits for the next open.
    const opensScreen = deepLink || ringRouteQueued();
    const decided = opensScreen
      ? Promise.resolve('agents' as const)
      : decideFirstRunRoute({
          userId: firstRunFor,
          loadSaved: () => savedAgents.load(),
          listAgents: twringApi()?.listAgents.bind(twringApi()),
          signal: controller.signal,
        });
    void decided
      .catch(() => 'agents' as const)
      .then((route) => {
        if (controller.signal.aborted) return;
        if (deepLink) setLinkUsed(true);
        // A ring queued while first run was decided still opens, never replaced by first run.
        if (opensFirstRun(route, ringRouteQueued())) {
          // First run holds the launch by itself; Agents is not the first screen.
          markFirstScreenDrawn();
          openFirstRun(firstRunFor);
        }
        setDecidedFor(firstRunFor);
      });
    return () => controller.abort();
  }, [firstRunFor, decidedFor, opened, deepLink]);

  // A cover opened for another account (or none now) lifts at once.
  useEffect(() => {
    const open = firstRunOpening();
    if (open !== undefined && open !== firstRunFor) firstRunOpened();
  }, [firstRunFor]);

  const gateInput = {
    loading,
    // While the consent answer is read, the app waits as it does for access: no flash of it.
    accessPending: accessPending || consent === 'wait',
    fontsReady,
    linkKnown: opened !== undefined,
    member: inApp,
    firstRunDecided: decidedFor === firstRunFor,
    deepLink,
    splashUp: !appSplash.hidden(),
    redesign: REDESIGN,
  };
  const waiting = rootGate({ ...gateInput, slow: false }) !== 'app';
  // A slow first open shows StartupWait, drawn to match the splash; it hands off when laid out.
  const slow = useSlowStart(waiting);
  const gate = rootGate({ ...gateInput, slow });

  useEffect(() => {
    void checkAccess(auth);
  }, [auth]);

  // A self-hosted server is re-checked at start and on return to the front.
  useEffect(() => watchServerIdentity(), []);

  useEffect(() => {
    // Incoming calls must not wait longer than 1.5 seconds for optional font assets.
    const timeout = setTimeout(() => setFontsTimedOut(true), 1500);
    return () => clearTimeout(timeout);
  }, []);

  useEffect(() => {
    if (fontsReady) startupMark('fonts');
  }, [fontsReady]);
  useEffect(() => {
    if (!loading) startupMark('auth');
  }, [loading]);
  useEffect(() => {
    if (signedIn && !accessPending) startupMark('access');
  }, [signedIn, accessPending]);

  useEffect(() => {
    if (waiting) return;
    startupDone();
    // A screen that never lays out must not keep the splash up for good.
    const fallback = setTimeout(() => appSplash.ready(), 1500);
    return () => clearTimeout(fallback);
  }, [waiting]);

  // Crash reports carry only a hash of the signed-in user.
  const userId = auth.status === 'signed_in' ? auth.userId : undefined;
  useEffect(() => setCrashUser(userId), [userId]);
  const lastUserId = useRef<string | undefined>(undefined);
  useEffect(() => {
    clearShortcutsOnAccountChange(lastUserId.current, userId);
    if (userId !== undefined) {
      lastUserId.current = userId;
      claimShortcutsOwner(userId);
    }
  }, [userId]);

  // Agents can ring this phone while a member is signed in. Signed out or while Twring is full, they
  // cannot; while sign-in or access is still read, the last account stays as it is.
  const full = signedIn && sameAccount && access.status === 'full';
  useRingCoordinator(ringState({ loading, signedIn, member, full }));
  useBillingSignIn();

  const app = (
    <GestureHandlerRootView style={{ flex: 1 }}>
      {/* No preload: it hangs launch for about 2 s (react-native-keyboard-controller issue 1202, TWRING-APP-D). */}
      <KeyboardProvider preload={false}>
        <ThemeProvider value={NAV_THEME}>
          <View
            style={{ flex: 1 }}
            onLayout={() => {
              markAppLaidOut();
              // The launch hands off itself, once its pictures are drawn. Opening on first run: the
              // onboarding screen hands off once it has laid out.
              if (launch === 'skip' && firstRunOpening() === undefined) appSplash.ready();
            }}
          >
            <ShortcutRouting />
            <Stack screenOptions={{ headerShown: false }}>
              {/*
          Every app screen is listed here: a screen left out would be reachable while signed out.
          Signed out, the only screens are Sign in, Pair with your own server and Privacy. Pair is
          also open signed in, so a pair link always lands: it asks to sign out first.
        */}
              <Stack.Protected guard={consent === 'consent'}>
                <Stack.Screen name="consent" options={{ gestureEnabled: false }} />
              </Stack.Protected>
              <Stack.Protected guard={inApp}>
                <Stack.Screen name="(tabs)" />
                {/* Opened straight on first run, it is the first screen: no slide in. */}
                <Stack.Screen
                  name="onboarding"
                  options={{
                    gestureEnabled: false,
                    ...(opening !== undefined && { animation: 'none' }),
                  }}
                />
                <Stack.Screen name="connect" />
                {__DEV__ && <Stack.Screen name="dev-components" />}
                <Stack.Screen name="agents/[id]/index" />
                <Stack.Screen name="agents/[id]/edit" />
                <Stack.Screen name="agents/[id]/connection" />
                <Stack.Screen name="chats/[agentId]" />
                <Stack.Screen name="shortcut" />
                <Stack.Screen name="settings/connected-apps" />
                <Stack.Screen name="settings/feedback" />
                <Stack.Screen name="settings/licences" />
                <Stack.Screen name="settings/ready" />
                <Stack.Screen name="settings/username" />
                <Stack.Screen name="settings/voice-accounts" />
                <Stack.Screen name="language" />
                <Stack.Screen name="plan" />
                <Stack.Screen name="agents/[id]/voice" />
                <Stack.Screen name="agents/[id]/words" />
                <Stack.Screen name="agents/[id]/media" />
                <Stack.Screen name="agents/[id]/starred" />
                <Stack.Screen name="chats/search" />
                <Stack.Screen name="private/pair" />
                <Stack.Screen name="private/devices" />
                <Stack.Screen name="private/recovery" />
                {/*
            The active call resists accidental dismissal: no swipe-to-close. It fades in over a dark
            background (the call is always dark); other pushes keep the platform default.
            The call and the ring are plain cards, never modals: on iPhone the native stack turns
            every screen opened after a modal into a page sheet, so a chat opened during a call
            would sit pushed down the screen.
          */}
                <Stack.Screen
                  name="call"
                  options={{
                    animation: 'fade',
                    gestureEnabled: false,
                    contentStyle: { backgroundColor: callPalette.background },
                  }}
                />
                {/* An agent ringing: over everything, and over the lock screen while it rings. */}
                <Stack.Screen
                  name="incoming/[inviteId]"
                  options={{
                    animation: 'fade',
                    gestureEnabled: false,
                    contentStyle: { backgroundColor: callPalette.background },
                  }}
                />
              </Stack.Protected>
              <Stack.Protected guard={signedIn && !member}>
                <Stack.Screen name="full" options={{ gestureEnabled: false }} />
              </Stack.Protected>
              <Stack.Protected guard={!signedIn}>
                <Stack.Screen name="sign-in" options={{ gestureEnabled: false }} />
                <Stack.Screen name="test-sign-in" />
                <Stack.Screen name="email-sign-in" />
              </Stack.Protected>
              <Stack.Screen name="pair" />
              <Stack.Screen name="privacy" />
            </Stack>
            <RingNavigatorReady />
            {/* Until first run has laid out, the splash picture stays over the app. */}
            {REDESIGN && opening !== undefined && (
              <View style={StyleSheet.absoluteFill}>
                <StartupWait />
              </View>
            )}
          </View>
          <StatusBar style="light" />
        </ThemeProvider>
      </KeyboardProvider>
    </GestureHandlerRootView>
  );

  // Over everything, in one place in the tree, so it never restarts while the app below changes.
  const cover =
    launch === 'skip' ? null : (
      <LaunchCover
        mode={launch}
        mounted={gate === 'app'}
        firstRunOpening={opening !== undefined}
        agentsFirst={inApp}
        slow={slow}
        ringQueued={ringRouteQueued}
        onLaidOut={launchLaidOut}
        onDone={launchDone}
      />
    );
  // One root for every state, so neither the app nor the cover remounts when the other changes.
  return (
    <View style={{ flex: 1 }}>
      {/* While the launch covers it, a screen reader hears the launch only. */}
      <View
        style={{ flex: 1 }}
        accessibilityElementsHidden={launch !== 'skip'}
        importantForAccessibility={launch !== 'skip' ? 'no-hide-descendants' : 'auto'}
      >
        {gate === 'startup-wait' && <StartupWait />}
        {gate === 'app' && app}
      </View>
      {cover}
    </View>
  );
}

export default wrapRoot(RootLayout);
