import {
  DEMO_AGENT_ID,
  isActive,
  type Agent,
  type AgentProtocol,
  type CallState,
} from '@twring/contracts';
import { LinearGradient } from 'expo-linear-gradient';
import { router, useIsFocused } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  AppState,
  BackHandler,
  KeyboardAvoidingView,
  type LayoutRectangle,
  type TextLayoutEvent,
  Linking,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from 'react-native';
import Animated, {
  Easing,
  FadeIn,
  FadeInUp,
  LinearTransition,
  useReducedMotion,
  useSharedValue,
} from 'react-native-reanimated';

import { AI_CALL_CAPTION } from '@/call/ai-caption';
import { routeFailureText, routeLabel, type AudioOutput } from '@/call/audio-routes';
import { twringApi } from '@/api';
import { useAuth } from '@/auth';
import {
  againTarget,
  callScreenFocused,
  callScreenMounted,
  leavesIdleCallScreen,
} from '@/call/call-screen';
import type { CallView } from '@/call/controller';
import { readableReply } from '@/call/captions';
import {
  endedByLimit,
  INBOUND_STALE_MS,
  activityText,
  formatDuration,
  noticeText,
  statusLabel,
} from '@/call/labels';
import {
  audioRoutes,
  audioRoutesWatched,
  callController,
  useAudioRoutes,
  useCallInterruption,
  useCallView,
} from '@/call/session';
import { INTERRUPTION_NOTICE } from '@/call/call-interruption';
import { callTitle, lostCall, RECONNECTING_DETAIL } from '@/call/live-copy';
import { goodCall } from '@/call/planned-ring';
import { usePlannedRing } from '@/call/use-planned-ring';
import { finishedActions, finishedCallExit, type FinishedAction } from '@/call/finished-actions';
import { createFeedbackSender } from '@/call/feedback-draft';
import {
  activeWave,
  callWords,
  linePitch,
  lineRoom,
  microphoneProblem,
  ringKey,
  wholeLines,
} from '@/call/portrait';
import { callLook, waveIntensity } from '@/call/wave';
import { ApprovalCard } from '@/components/ApprovalCard';
import { useLiveWords } from '@/call/live-words';
import { ReplyWords } from '@/components/call/ReplyWords';
import { statusLineCount, statusLineMinHeight } from '@/components/call/status-height';
import { Avatar } from '@/components/Avatar';
import { CallControl } from '@/components/CallControl';
import { routeIcon } from '@/components/call/AudioMenu';
import {
  audioMenuAllowed,
  audioMenuLayout,
  CONTROLS_PAD,
} from '@/components/call/audio-menu-layout';
import { CallBackButton } from '@/components/call/CallBackButton';
import { CallScreenFrame, useCallFramePadding } from '@/components/call/CallScreenFrame';
import { CallFeedback } from '@/components/call/CallFeedback';
import { CallWork } from '@/components/call/CallWork';
import { RouteMenu } from '@/components/call/RouteMenu';
import { HearingLine } from '@/components/call/HearingLine';
import { PLANNED_RING_WINDOW_MS, PlannedRingCard } from '@/components/call/PlannedRingCard';
import { RingMeWhenDone } from '@/components/call/RingMeWhenDone';
import { WordsSwitch } from '@/components/call/WordsSwitch';
import { TranscriptToChat } from '@/components/call/TranscriptToChat';
import { UsedUpBuy, UsedUpChoices, useUsedUp } from '@/components/call/UsedUp';
import { playCallFeedback } from '@/platform/haptics';
import { GhostButton } from '@/components/GhostButton';
import { NoticeLine } from '@/components/NoticeLine';
import { englishName } from '@/language/language';
import { OfflineHelp } from '@/components/OfflineHelp';
import { PrimaryButton } from '@/components/PrimaryButton';
import { ReportSheet } from '@/components/ReportSheet';
import { TextButton } from '@/components/TextButton';
import { REPORT_COPY, type ReportTarget } from '@/report/note';
import { useActiveServer } from '@/servers/active';
import { Waveform } from '@/components/Waveform';
import {
  clearDemoFromFirstRun,
  connectParamsAfterDemo,
  demoFromFirstRun,
} from '@/onboarding/first-run';
import { firstRunUser, rememberOnboardingSeen } from '@/onboarding/state';
import { ringPlatform } from '@/platform/ring';
import { publishRecentShortcuts, shortcutsGeneration } from '@/platform/shortcuts';
import { font } from '@/theme/fonts';
import { callPalette as palette, space, type } from '@/theme/tokens';
import { useTimeLeftNotice } from '@/usage/useTimeLeftNotice';

function useNow(enabled: boolean, ms = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    const handle = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(handle);
  }, [enabled, ms]);
  return now;
}

function detailText(state: CallState): string | undefined {
  if (state.status === 'RECONNECTING') return RECONNECTING_DETAIL;
  return activityText(state);
}

function close() {
  callController()?.reset();
  ringPlatform.setShowWhenLocked(false);
  if (router.canGoBack()) router.back();
  else router.replace('/');
}

function closeToAgents() {
  callController()?.reset();
  ringPlatform.setShowWhenLocked(false);
  clearDemoFromFirstRun();
  router.replace('/');
}

function minimize() {
  if (router.canGoBack()) router.back();
  else router.replace('/');
}

/** Says so when no sound from the phone reaches Twring. Quiet while all is well. */
function MicrophoneLine({ view, mutedSaid }: { view: CallView; mutedSaid: boolean }) {
  const now = useNow(true);
  // The first sound takes a moment after connecting: that is not a problem yet.
  const heardAt = view.inbound?.at ?? view.connectedAt;
  const fresh = heardAt !== undefined && now - heardAt < INBOUND_STALE_MS;
  const problem = microphoneProblem({ muted: view.muted, mutedSaid, fresh });
  return (
    <Text
      accessibilityLiveRegion="polite"
      accessibilityLabel={problem === undefined ? undefined : `Microphone at Twring: ${problem}`}
      style={[type.caption, styles.hearing]}
    >
      {problem ?? ' '}
    </Text>
  );
}

/** Under the name: that this is an AI, and how long the call has run. */
function CallMeta({ connectedAt }: { connectedAt: number | undefined }) {
  const now = useNow(connectedAt !== undefined);
  const time = connectedAt === undefined ? undefined : formatDuration(now - connectedAt);
  return (
    <Text
      numberOfLines={1}
      accessibilityLabel={
        time === undefined ? AI_CALL_CAPTION : `${AI_CALL_CAPTION}. Call time ${time}`
      }
      style={[type.support, styles.meta]}
    >
      {time === undefined ? AI_CALL_CAPTION : `${AI_CALL_CAPTION}  ·  ${time}`}
    </Text>
  );
}

const LINE_GLIDE = LinearTransition.duration(220).easing(Easing.bezier(0.23, 1, 0.32, 1));

const ROUTE_POLL_MS = 2000;
const ROUTE_FAILURE_MS = 4000;

/**
 * The line for a route switch that did not land: shown for 4 s or until that route does land,
 * with the error haptic and the same words for the screen reader.
 */
function useRouteFailure(): string | undefined {
  const [shown, setShown] = useState<{ target: AudioOutput; at: number }>();
  useEffect(
    () =>
      audioRoutes.subscribe(() => {
        const { current, failed } = audioRoutes.getState();
        if (failed === undefined) {
          setShown((line) => (line !== undefined && current === line.target ? undefined : line));
          return;
        }
        setShown({ target: failed, at: Date.now() });
        playCallFeedback('error');
        AccessibilityInfo.announceForAccessibility(routeFailureText(failed));
      }),
    [],
  );
  useEffect(() => {
    if (shown === undefined) return;
    const timer = setTimeout(() => setShown(undefined), ROUTE_FAILURE_MS);
    return () => clearTimeout(timer);
  }, [shown]);
  return shown === undefined ? undefined : routeFailureText(shown.target);
}
/**
 * The words keep a fixed height (lines × the most a line can take at the phone's text size): text
 * growing, clearing or being measured must not re-center the panels and tilt the screen. They start at the top, and
 * once the area is full the earlier lines roll up and off it like captions. A short window (under
 * 700 dp, the same cut as the smaller avatar) gets one reply line fewer to keep the controls on
 * screen at large text sizes.
 */
const REPLY_LINES = 4;
const REPLY_LINES_COMPACT = 3;
const WORDS_LINE_HEIGHT = type.callWords.lineHeight;
/**
 * Never seen: its lines tell how far apart the phone draws them. Only these are measured, never the
 * words: a line with Tamil or an emoji reports its letters at another height, and looks further
 * apart than it is drawn.
 */
const RULER = 'x\nx\nx';
const MEASURE_WAIT_MS = 400;
/** How far the line above the words can be touched beyond itself, each way. */
const NOTICE_TOUCH = 12;
const STATUS_SIZE = 17;

/** The call behind the open audio menu: a screen reader must not wander into it. */
const HIDDEN_FROM_READERS = {
  importantForAccessibility: 'no-hide-descendants',
  accessibilityElementsHidden: true,
} as const;

function ActiveCall({
  view,
  title,
  agentId,
  avatarVersion,
}: {
  view: CallView;
  title: string;
  agentId?: string;
  avatarVersion?: number;
}) {
  const { fontScale, scale, height: windowHeight, width: windowWidth } = useWindowDimensions();
  const frame = useCallFramePadding(space.xl);
  const compact = windowHeight < 700;
  // The room is reserved from the setting and stays; only the frame inside it follows the drawn
  // lines, so nothing on the screen moves when they are measured.
  const mostLines = compact ? REPLY_LINES_COMPACT : REPLY_LINES;
  const oneLine = lineRoom(WORDS_LINE_HEIGHT, fontScale, scale);
  const wordsHeight = mostLines * oneLine;
  const [wordsRoom, setWordsRoom] = useState<number>();
  const textSize = `${fontScale}:${scale}`;
  const [drawn, setDrawn] = useState<{ pitch: number; textSize: string }>();
  const pitch = drawn?.textSize === textSize ? drawn.pitch : undefined;
  const measureLines = (event: TextLayoutEvent) => {
    const next = linePitch(event.nativeEvent.lines);
    if (next !== undefined && (pitch === undefined || Math.abs(next - pitch) > 0.1))
      setDrawn({ pitch: next, textSize });
  };
  // Words must never stay hidden: with no measurement by now, the size the setting gives is used.
  useEffect(() => {
    if (pitch !== undefined) return;
    const timer = setTimeout(() => setDrawn({ pitch: oneLine, textSize }), MEASURE_WAIT_MS);
    return () => clearTimeout(timer);
  }, [pitch, oneLine, textSize]);
  const words = callWords(view);
  const liveWords = useLiveWords();
  const avatarSize = compact ? 80 : windowHeight < 780 ? 104 : 120;
  const waveHeight = compact ? 56 : 78;
  const connected = view.connectedAt !== undefined;
  const clockNow = useNow(connected);
  const timeLeft = useTimeLeftNotice(view.connectedAt, clockNow);
  const routes = useAudioRoutes();
  const routeFailure = useRouteFailure();
  const [routesOpen, setRoutesOpen] = useState(false);
  const closeRoutes = useCallback(() => setRoutesOpen(false), []);
  const [controlsAt, setControlsAt] = useState<LayoutRectangle>();
  const audioRef = useRef<View>(null);
  const [audioAt, setAudioAt] = useState<LayoutRectangle>();
  const [waveWidth, setWaveWidth] = useState(0);
  const agentIntensity = useSharedValue(0.18);
  const youIntensity = useSharedValue(0.18);
  const reducedMotion = useReducedMotion();
  const status = view.call.status;
  const ending = status === 'ENDING';
  const polling = connected && !ending;
  const menuAllowed = audioMenuAllowed({
    connected,
    measured: controlsAt !== undefined && audioAt !== undefined,
    status,
    approval: view.approval !== undefined,
  });
  if (routesOpen && !menuAllowed) setRoutesOpen(false);
  const behindMenu = routesOpen ? HIDDEN_FROM_READERS : undefined;
  const detail = detailText(view.call);
  const look = callLook(status, view.muted, detail !== undefined);
  const ringColor = palette[ringKey(look)];
  const wave = activeWave(look);
  const live = look.orb !== 'connecting' && look.orb !== 'reconnecting';
  const { paused } = useCallInterruption();
  const showMuted = view.muted && status !== 'RECONNECTING';
  const statusText = paused
    ? INTERRUPTION_NOTICE
    : showMuted
      ? 'You are muted'
      : statusLabel(view.call, view.connectedAt);
  const statusColor = showMuted
    ? palette.textSecondary
    : look.orb === 'idle' || look.orb === 'connecting'
      ? palette.textPrimary
      : ringColor;

  useEffect(() => {
    if (!polling) return;
    let poll: ReturnType<typeof setInterval> | undefined;
    const resume = () => {
      void audioRoutes.refresh();
      // Route events arrive natively (screen off too); polling is only the fallback.
      if (audioRoutesWatched) return;
      poll ??= setInterval(() => void audioRoutes.refresh(), ROUTE_POLL_MS);
    };
    const pause = () => {
      if (poll !== undefined) clearInterval(poll);
      poll = undefined;
    };
    if (AppState.currentState !== 'background') resume();
    const appState = AppState.addEventListener('change', (state) => {
      if (state === 'active') resume();
      else if (state === 'background') pause();
    });
    return () => {
      pause();
      appState.remove();
    };
  }, [polling]);

  useEffect(() => {
    const levels = callController()?.levels;
    const apply = () => {
      const sample = levels?.getLevels();
      agentIntensity.value = look.who === 'agent' ? waveIntensity(sample?.remote ?? 0) : 0.18;
      youIntensity.value =
        look.who === 'you' && !view.muted ? waveIntensity(sample?.local ?? 0) : 0.18;
    };
    apply();
    return levels?.subscribe(apply);
  }, [agentIntensity, youIntensity, look.who, view.muted]);

  const audioLabel =
    routes.current !== undefined ? `Audio output, ${routeLabel(routes.current)}` : 'Audio output';
  const audioIcon = routeIcon(routes.current);
  const chooseAudio = () => setRoutesOpen((open) => !open);
  const toggleMute = () => void callController()?.setMuted(!view.muted);

  return (
    <>
      <View {...behindMenu} style={styles.topBar}>
        <CallBackButton onPress={minimize} hint="The call keeps going" showLabel />
        <WordsSwitch on={liveWords.on} onToggle={liveWords.toggle} />
      </View>
      <View {...behindMenu} style={styles.body}>
        <View style={styles.portrait}>
          <View
            style={[
              styles.ring,
              {
                width: avatarSize + 12,
                height: avatarSize + 12,
                borderRadius: (avatarSize + 12) / 2,
                borderColor: ringColor,
                // Hex colours only: the working and connecting greys are rgba and never glow.
                boxShadow:
                  live && !reducedMotion && status !== 'RECONNECTING' && ringColor.startsWith('#')
                    ? `0 0 24px ${ringColor}55`
                    : undefined,
              },
            ]}
          >
            <Avatar
              id={agentId ?? title}
              name={title}
              avatarVersion={avatarVersion}
              size={avatarSize}
            />
          </View>
          <Text numberOfLines={1} style={[type.callName, styles.name]}>
            {title}
          </Text>
          <CallMeta connectedAt={view.connectedAt} />
        </View>

        <View accessibilityLiveRegion="polite" style={styles.statusBlock}>
          <Text
            numberOfLines={statusLineCount(fontScale)}
            style={[
              styles.statusLabel,
              { color: statusColor, minHeight: statusLineMinHeight(STATUS_SIZE, fontScale) },
            ]}
          >
            {statusText || ' '}
          </Text>
          <Text
            numberOfLines={statusLineCount(fontScale)}
            style={[type.caption, styles.detail, { minHeight: statusLineMinHeight(13, fontScale) }]}
          >
            {detail ?? ' '}
          </Text>
          {timeLeft !== undefined && <Text style={[type.caption, styles.detail]}>{timeLeft}</Text>}
        </View>

        <View
          style={[styles.waveFrame, { height: waveHeight }]}
          onLayout={(event) => setWaveWidth(event.nativeEvent.layout.width)}
        >
          {waveWidth > 0 && (
            <Waveform
              color={
                wave.who === 'agent'
                  ? palette.speaking
                  : wave.who === 'you'
                    ? palette.userSpeaking
                    : palette.textTertiary
              }
              intensity={wave.who === 'you' ? youIntensity : agentIntensity}
              width={waveWidth}
              height={waveHeight}
              mode={wave.mode}
              animated={status !== 'RECONNECTING'}
            />
          )}
        </View>

        <View
          pointerEvents="box-none"
          style={[
            styles.notices,
            view.approval === undefined && styles.overWords,
            { minHeight: 24 * fontScale + 2 * NOTICE_TOUCH },
          ]}
        >
          {view.notice !== undefined ? (
            <NoticeLine text={noticeText(view.notice, view.noticeReason)} tone="warning" />
          ) : (
            view.hearing !== undefined &&
            view.approval === undefined &&
            polling &&
            status !== 'RECONNECTING' && (
              <HearingLine
                language={englishName(view.hearing)}
                onWrong={() => callController()?.wrongLanguage()}
              />
            )
          )}
        </View>

        {/* One place for words: the reply as it is heard, otherwise what the caller last said. */}
        {liveWords.on && (
          <View
            accessibilityLiveRegion="polite"
            onLayout={(event) => setWordsRoom(event.nativeEvent.layout.height)}
            style={[
              styles.words,
              { height: wordsHeight, minHeight: oneLine },
              // They would show through the question's card.
              view.approval !== undefined && styles.unmeasured,
            ]}
          >
            <Text
              // Another text size is measured anew.
              key={textSize}
              {...HIDDEN_FROM_READERS}
              onTextLayout={measureLines}
              style={[styles.reply, styles.ruler]}
            >
              {RULER}
            </Text>
            <View
              style={[
                styles.wholeLines,
                { height: wholeLines(wordsRoom ?? wordsHeight, pitch ?? oneLine, mostLines) },
                // A moment at most: words are not shown in a frame that could cut one of them.
                pitch === undefined && styles.unmeasured,
              ]}
            >
              {/* As tall as its frame at least, and pinned to the bottom: short words stay at the top,
              and a long reply keeps its newest line in view while the frame clips the oldest. */}
              <Animated.View
                testID="call-words"
                // A new line glides the others up instead of making them jump.
                layout={reducedMotion ? undefined : LINE_GLIDE}
                style={styles.rollUp}
              >
                {words?.who === 'agent' && (
                  <ReplyWords
                    // Another width or text size breaks the lines anew.
                    key={`${words.id}:${windowWidth}:${fontScale}`}
                    text={words.text}
                    already={words.already}
                    ownLine={words.ownLine}
                    label={replyLabel(words, status === 'AGENT_SPEAKING')}
                    style={styles.reply}
                  />
                )}
                {words?.who === 'you' && (
                  <ReplyWords
                    key={`${words.id}:${windowWidth}:${fontScale}`}
                    text={words.text}
                    quoted={words.final ? 'whole' : 'open'}
                    already={words.already}
                    label={`You: ${words.text}`}
                    ink={palette.textTertiary}
                    style={styles.own}
                  />
                )}
              </Animated.View>
            </View>
          </View>
        )}
      </View>

      <View
        {...behindMenu}
        onLayout={(event) => setControlsAt(event.nativeEvent.layout)}
        style={styles.controls}
      >
        {connected ? (
          <View
            accessible
            accessibilityRole="switch"
            accessibilityLabel="Mute microphone"
            accessibilityHint={view.muted ? 'Twring cannot hear you' : undefined}
            accessibilityState={{ checked: view.muted, disabled: ending }}
            onAccessibilityTap={() => {
              if (!ending) toggleMute();
            }}
            style={styles.sideSlot}
          >
            <CallControl
              icon={view.muted ? 'micOff' : 'mic'}
              label={view.muted ? 'Muted' : 'Mute'}
              accessibilityLabel="Mute microphone"
              variant={view.muted ? 'active' : 'default'}
              onPress={() => {
                if (!ending) toggleMute();
              }}
            />
          </View>
        ) : (
          <View style={styles.sideSlot} />
        )}
        <View
          accessible
          accessibilityRole="button"
          accessibilityLabel="End call"
          accessibilityState={{ disabled: ending }}
          onAccessibilityTap={() => {
            if (!ending) void callController()?.hangUp();
          }}
        >
          <CallControl
            icon="phoneDown"
            label="End"
            accessibilityLabel="End call"
            variant="danger"
            size="large"
            onPress={() => {
              if (!ending) void callController()?.hangUp();
            }}
          />
        </View>
        {connected ? (
          <View
            accessible
            accessibilityRole="button"
            accessibilityLabel={audioLabel}
            accessibilityHint="Choose speaker, phone, or headset"
            accessibilityState={{
              disabled: ending,
              expanded: routesOpen,
            }}
            onAccessibilityTap={() => {
              if (!ending) chooseAudio();
            }}
            ref={audioRef}
            onLayout={(event) => setAudioAt(event.nativeEvent.layout)}
            style={styles.sideSlot}
          >
            <CallControl
              icon={audioIcon}
              label="Audio"
              accessibilityLabel={audioLabel}
              onPress={() => {
                if (!ending) chooseAudio();
              }}
            />
          </View>
        ) : (
          <View style={styles.sideSlot} />
        )}
      </View>

      <View {...behindMenu} style={styles.hearingArea}>
        {routeFailure !== undefined ? (
          <Text style={[type.caption, styles.routeFailure]}>{routeFailure}</Text>
        ) : connected ? (
          <MicrophoneLine view={view} mutedSaid={showMuted && !paused} />
        ) : (
          <Text style={styles.hearing}> </Text>
        )}
      </View>

      {controlsAt !== undefined && audioAt !== undefined && (
        <RouteMenu
          visible={routesOpen}
          layout={audioMenuLayout({
            windowWidth,
            controls: controlsAt,
            slot: audioAt,
            frame,
            fontScale,
          })}
          onClose={closeRoutes}
          onGone={() => {
            // Back to the button it came from, unless an approval or the call's end took over.
            if (menuAllowed && audioRef.current)
              AccessibilityInfo.sendAccessibilityEvent(audioRef.current, 'focus');
          }}
        />
      )}
      {view.approval !== undefined && (
        <Animated.View
          key={view.approval.id}
          entering={reducedMotion ? FadeIn.duration(250) : FadeInUp.duration(300)}
          style={styles.approvalOverlay}
        >
          <LinearGradient
            colors={[palette.fadeStart, palette.fadeEnd]}
            style={StyleSheet.absoluteFill}
          />
          <ApprovalCard
            approval={view.approval}
            error={view.approvalError}
            onDecision={(decision) => void callController()?.decideApproval(decision)}
          />
        </Animated.View>
      )}
    </>
  );
}

function FinishedCall({
  view,
  title,
  agent,
  retry,
  protocol,
  demo,
  leave,
  onLeaveRef,
}: {
  view: CallView;
  title: string;
  agent: Agent | undefined;
  retry: () => void;
  /** How the called agent reaches Twring, once loaded: picks the offline help. */
  protocol?: AgentProtocol;
  /** The Twring demo line: leads on to connecting your own agent (redesign only). */
  demo: boolean;
  /** Leaves the finished call: back one step, or to Agents once the demo connected. */
  leave: () => void;
  /** Lets the screen's hardware Back send the rating before it leaves. */
  onLeaveRef: { current: (() => void) | undefined };
}) {
  const { call } = view;
  const reducedMotion = useReducedMotion();
  const callId = 'callId' in call ? call.callId : undefined;
  const [sender] = useState(() =>
    createFeedbackSender(async (body) => {
      const api = twringApi();
      if (api === undefined || callId === undefined) return;
      await api.sendCallFeedback(callId, body);
    }),
  );
  useEffect(() => {
    onLeaveRef.current = () => sender.leave();
    return () => {
      onLeaveRef.current = undefined;
      // Any other unmount (not Back, Close, Retry or Connect) keeps the chosen rating too.
      sender.leave();
    };
  }, [onLeaveRef, sender]);
  // Every way out sends the rating the person chose, once (nothing if they chose none).
  const exit = () => {
    sender.leave();
    leave();
  };
  const again = () => {
    sender.leave();
    retry();
  };
  const duration =
    view.connectedAt !== undefined && view.finishedAt !== undefined
      ? formatDuration(view.finishedAt - view.connectedAt)
      : undefined;
  const failed = call.status === 'FAILED' ? call.error : undefined;
  // From the call, not the loaded agent: CallWork and the planned ring count their second from this
  // screen appearing.
  const workAgentId = view.target?.agentId;
  const needsSettings = failed?.code === 'MIC_PERMISSION_DENIED';
  const [waveWidth, setWaveWidth] = useState(0);
  const [report, setReport] = useState<ReportTarget>();
  // Reports go to Twring's service, like ratings; a person's own server has no one to send them to.
  const selfhosted = useActiveServer().kind === 'selfhost';
  const reportCallId = 'callId' in call ? call.callId : undefined;
  const userId = firstRunUser(useAuth());
  const finishedDemo = demo && view.connectedAt !== undefined;
  useEffect(() => {
    // Finishing the demo call finishes first run (spec 5.3).
    if (finishedDemo && userId !== undefined) rememberOnboardingSeen(userId);
  }, [finishedDemo, userId]);
  // A call that connected is now the newest in the history: refresh the icon shortcuts once.
  const endedCallId =
    call.status === 'ENDED' && view.connectedAt !== undefined ? call.callId : undefined;
  useEffect(() => {
    if (endedCallId === undefined) return;
    const api = twringApi();
    if (api === undefined) return;
    const controller = new AbortController();
    // A sign-out while this loads clears the shortcuts; a late answer must not put them back.
    const shortcutsFrom = shortcutsGeneration();
    void Promise.all([api.history(controller.signal), api.listAgents(controller.signal)])
      .then(([entries, agents]) => publishRecentShortcuts(entries, agents, shortcutsFrom))
      .catch(() => undefined);
    return () => controller.abort();
  }, [endedCallId]);
  const usedUp = useUsedUp(endedByLimit(call), failed?.code === 'MINUTES_USED_UP');
  const worthAnother = goodCall({
    call,
    connectedAt: view.connectedAt,
    finishedAt: view.finishedAt,
    demo,
    buying: usedUp.choices.length > 0,
  });
  const ring = usePlannedRing(worthAnother ? workAgentId : undefined, PLANNED_RING_WINDOW_MS);
  const actions = finishedActions({
    needsSettings,
    // Bought and there: the way on is the call again.
    failed: failed !== undefined && !usedUp.ready,
    retryable: failed?.retryable === true,
    demo,
    demoRefused: failed?.code === 'DEMO_LIMIT_REACHED' || failed?.code === 'DEMO_UNAVAILABLE',
    lost: lostCall(call, view.connectedAt),
    minutesUsedUp: usedUp.seePlans,
  });
  const run = (does: FinishedAction['does']) => {
    const fromFirstRun = demoFromFirstRun();
    if (does === 'connect') sender.leave();
    if (does === 'connect' || does === 'close') clearDemoFromFirstRun();
    switch (does) {
      case 'settings':
        void Linking.openSettings();
        return;
      case 'retry':
        again();
        return;
      case 'close':
        exit();
        return;
      case 'plans':
        // The call is over, so the plan screen takes its place.
        callController()?.reset();
        router.replace('/plan');
        return;
      case 'connect':
        callController()?.reset();
        router.replace({
          pathname: '/connect',
          params: connectParamsAfterDemo(fromFirstRun),
        });
        return;
    }
  };

  return (
    // The rating note opens the keyboard: keep Done above it, as the chat screen does.
    <KeyboardAvoidingView behavior="padding" style={styles.outcomeKeyboard}>
      <View style={styles.topBar}>
        <CallBackButton onPress={exit} />
      </View>
      {/* The whole page arrives at once: no part shows before its heading, and nothing slides. */}
      <Animated.View
        entering={reducedMotion ? undefined : FadeIn.duration(180)}
        style={styles.outcomeBody}
      >
        <ScrollView
          contentContainerStyle={styles.outcomeScrollContent}
          style={styles.outcomeScroll}
          keyboardShouldPersistTaps="handled"
          // The rating makes the page a little taller than the screen: no bar sliding at the side.
          showsVerticalScrollIndicator={false}
        >
          <View
            accessibilityRole={failed !== undefined ? 'alert' : undefined}
            style={styles.outcomeContent}
          >
            <Text style={[type.support, styles.outcomeAgent]}>{title}</Text>
            {/* Something to buy: the room goes to that. */}
            {usedUp.choices.length === 0 && (
              <View
                style={styles.outcomeWave}
                onLayout={(event) => setWaveWidth(event.nativeEvent.layout.width)}
              >
                {waveWidth > 0 && (
                  <Waveform
                    color={palette.speaking}
                    intensity={0}
                    width={waveWidth}
                    height={40}
                    mode="flat"
                  />
                )}
              </View>
            )}
            <Text
              accessibilityRole="header"
              accessibilityLiveRegion={usedUp.bought ? 'polite' : undefined}
              style={[
                type.display,
                styles.outcomeTitle,
                usedUp.choices.length > 0 && styles.outcomeTitleAlone,
              ]}
            >
              {lostCall(call, view.connectedAt)
                ? 'Call lost'
                : usedUp.bought
                  ? usedUp.ready
                    ? 'All set'
                    : 'Almost there'
                  : statusLabel(call, view.connectedAt) || 'Call ended'}
            </Text>
            {duration !== undefined && (
              <Text
                accessibilityLabel={`Call lasted ${duration}`}
                style={[type.mono, styles.outcomeDetail]}
              >{`Call lasted ${duration}`}</Text>
            )}
            {!demo &&
              workAgentId !== undefined &&
              callId !== undefined &&
              view.connectedAt !== undefined && (
                <CallWork key={callId} agentId={workAgentId} name={title} callId={callId} />
              )}
            {failed !== undefined && (
              <>
                <Text
                  accessibilityLiveRegion={usedUp.bought ? 'polite' : undefined}
                  style={[type.body, styles.outcomeDetail]}
                >
                  {(usedUp.bought ? usedUp.message?.text : usedUp.line) ?? failed.message}
                </Text>
                {hasReference(failed) && (
                  <Text
                    selectable
                    accessibilityLabel={`Reference code ${reference(failed)}`}
                    style={[type.caption, styles.outcomeCode]}
                  >{`Reference: ${reference(failed)}`}</Text>
                )}
                {failed.code === 'AGENT_OFFLINE' && (
                  <OfflineHelp
                    protocol={protocol ?? 'cord-connector'}
                    color={palette.textSecondary}
                    align="center"
                  />
                )}
              </>
            )}
          </View>
          <UsedUpChoices usedUp={usedUp} />
          {ring.state.phase === 'ready' && (
            <PlannedRingCard
              ring={ring}
              name={title}
              call={call}
              connectedAt={view.connectedAt}
              agent={agent}
            />
          )}
          {(call.status === 'ENDED' || call.status === 'FAILED') &&
            call.callId !== undefined &&
            view.connectedAt !== undefined &&
            view.finishedAt !== undefined &&
            view.finishedAt - view.connectedAt >= 5_000 && (
              <CallFeedback key={call.callId} sender={sender} />
            )}
          {!selfhosted && reportCallId !== undefined && (
            <TextButton
              label={REPORT_COPY.callLink}
              onPress={() => setReport({ kind: 'call', callId: reportCallId })}
            />
          )}
          {!demo && (
            <>
              <View style={styles.switchRow}>
                {/* On the card above where the server can plan rings. */}
                {ring.state.phase === 'off' && (
                  <RingMeWhenDone
                    key={('callId' in call ? call.callId : undefined) ?? 'none'}
                    call={call}
                    connectedAt={view.connectedAt}
                    agent={agent}
                  />
                )}
                <TranscriptToChat
                  key={`transcript-${('callId' in call ? call.callId : undefined) ?? 'none'}`}
                  call={call}
                  connectedAt={view.connectedAt}
                  agent={agent}
                />
              </View>
            </>
          )}
        </ScrollView>
        <View style={styles.actions}>
          <UsedUpBuy usedUp={usedUp} />
          {actions.map((action) =>
            action.kind === 'primary' ? (
              <PrimaryButton
                key={action.does}
                label={action.label}
                onPress={() => run(action.does)}
              />
            ) : (
              <GhostButton
                key={action.does}
                label={action.label}
                onPress={() => run(action.does)}
              />
            ),
          )}
        </View>
      </Animated.View>
      <ReportSheet target={report} onClose={() => setReport(undefined)} />
    </KeyboardAvoidingView>
  );
}

export default function CallScreen() {
  const view = useCallView();
  const active = isActive(view.call);
  const focused = useIsFocused();
  // From the call, never from the route: the screen is also opened by ways that don't know who.
  const { target } = view;
  const agentId = target?.agentId;
  const [agent, setAgent] = useState<Agent | undefined>(undefined);
  useEffect(() => {
    if (agentId === undefined) return;
    const api = twringApi();
    if (api === undefined) return;
    const controller = new AbortController();
    void api.listAgents(controller.signal).then(
      (agents) => {
        if (!controller.signal.aborted) setAgent(agents.find((item) => item.id === agentId));
      },
      () => undefined,
    );
    return () => controller.abort();
  }, [agentId]);
  const listedName = agent?.id === agentId ? agent?.name : undefined;
  const title = callTitle({ agentId, paramName: target?.name, agentName: listedName });
  const retry = () => {
    const again = againTarget(target, listedName);
    void callController()?.start(again.request, again.name);
  };

  const onLeaveRef = useRef<(() => void) | undefined>(undefined);
  const demo = agentId === DEMO_AGENT_ID;
  const leave =
    finishedCallExit({ demo, connected: view.connectedAt !== undefined }) === 'agents'
      ? closeToAgents
      : close;

  useEffect(() => callScreenMounted(), []);
  useEffect(() => {
    if (!focused) return;
    const covered = callScreenFocused();
    // Back in front with no call left: nothing to show. Read only on coming to the front, so
    // closing a finished call (idle from then on) never goes back twice.
    if (leavesIdleCallScreen(callController()?.getView().call.status ?? 'IDLE')) close();
    return covered;
  }, [focused]);

  useEffect(() => {
    // Behind another screen, Back belongs to that screen.
    if (!focused) return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      if (active) {
        minimize();
        return true;
      }
      onLeaveRef.current?.();
      leave();
      return true;
    });
    return () => subscription.remove();
  }, [active, focused, leave]);

  return (
    <CallScreenFrame style={styles.container} horizontalPadding={space.xl}>
      <StatusBar style="light" />
      {active ? (
        <ActiveCall
          view={view}
          title={title}
          agentId={agentId}
          avatarVersion={agent?.id === agentId ? agent?.avatar_version : undefined}
        />
      ) : view.call.status === 'IDLE' ? (
        <>
          <View style={styles.outcomeCenter}>
            <Text style={[type.body, styles.outcomeDetail]}>Not in a call</Text>
          </View>
          <View style={styles.actions}>
            <GhostButton label="Close" onPress={close} />
          </View>
        </>
      ) : (
        <FinishedCall
          view={view}
          title={title}
          agent={agent?.id === agentId ? agent : undefined}
          retry={retry}
          protocol={agent?.id === agentId ? agent?.protocol : undefined}
          demo={demo}
          leave={leave}
          onLeaveRef={onLeaveRef}
        />
      )}
    </CallScreenFrame>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: palette.background },
  topBar: {
    minHeight: 52,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  // A layer of its own: with large text on a small phone it is too tall, and nothing in it may then lie
  // over the buttons below and take their taps.
  body: { flex: 1, minHeight: 0, justifyContent: 'space-evenly', zIndex: 0 },
  portrait: { alignItems: 'center', gap: 6 },
  ring: { borderWidth: 2, alignItems: 'center', justifyContent: 'center', marginBottom: 6 },
  name: { color: palette.textPrimary, textAlign: 'center' },
  meta: { color: palette.textTertiary, textAlign: 'center', fontVariant: ['tabular-nums'] },
  statusBlock: { alignItems: 'center', gap: 2, paddingTop: space.sm },
  statusLabel: { fontFamily: font.body, fontSize: STATUS_SIZE, textAlign: 'center' },
  detail: { color: palette.textSecondary, textAlign: 'center' },
  waveFrame: { width: '100%', justifyContent: 'center' },
  // Taller than its line, over the space above and below it: a full touch target moves nothing.
  notices: { justifyContent: 'center', marginVertical: -NOTICE_TOUCH },
  // Its touch target reaches over the words; never over a question of the agent.
  overWords: { zIndex: 1 },
  // Gives way first where a short phone or very large text leaves too little room.
  words: { flexShrink: 1, overflow: 'hidden' },
  wholeLines: { overflow: 'hidden' },
  unmeasured: { opacity: 0 },
  ruler: { position: 'absolute', top: 0, left: 0, right: 0, opacity: 0 },
  reply: {
    ...type.callWords,
    color: palette.textPrimary,
    textAlign: 'center',
  },
  own: { ...type.callWords, color: palette.textTertiary, textAlign: 'center' },
  rollUp: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    minHeight: '100%',
    alignItems: 'center',
  },
  controls: {
    flexDirection: 'row',
    justifyContent: 'space-evenly',
    alignItems: 'center',
    paddingVertical: CONTROLS_PAD,
  },
  sideSlot: { width: 72, alignItems: 'center' },
  hearingArea: { paddingTop: 2, paddingBottom: 6 },
  hearing: { color: palette.textTertiary, textAlign: 'center' },
  routeFailure: { color: palette.reconnecting, textAlign: 'center', paddingHorizontal: 16 },
  approvalOverlay: {
    position: 'absolute',
    top: '42%',
    left: 0,
    right: 0,
    bottom: 0,
    justifyContent: 'flex-end',
    paddingHorizontal: 14,
    paddingBottom: 14,
  },
  outcomeCenter: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  outcomeKeyboard: { flex: 1 },
  outcomeScroll: { flex: 1 },
  outcomeBody: { flex: 1 },
  outcomeScrollContent: {
    flexGrow: 1,
    alignItems: 'center',
    // Anchored to the top: the switches load a moment later and must not push the rating around.
    justifyContent: 'flex-start',
    gap: space.lg,
    paddingTop: space.xxxl,
    paddingBottom: space.lg,
  },
  switchRow: { flexDirection: 'row', flexWrap: 'wrap', gap: space.md, justifyContent: 'center' },
  outcomeContent: { width: '100%', alignItems: 'center' },
  outcomeAgent: { color: palette.textTertiary, textAlign: 'center' },
  outcomeWave: { width: '100%', height: 40, marginTop: 26, marginBottom: 22 },
  outcomeTitle: { color: palette.textPrimary, textAlign: 'center' },
  outcomeTitleAlone: { marginTop: space.lg },
  outcomeDetail: { color: palette.textSecondary, textAlign: 'center', marginTop: 10 },
  outcomeCode: { color: palette.textTertiary, textAlign: 'center', marginTop: 10 },
  actions: { gap: 10, paddingBottom: space.xl },
});

/**
 * The reply as a screen reader hears it: a sentence at a time, never word by word. The agent may
 * finish writing long before it finishes speaking, so a reply still playing is not read whole.
 */
function replyLabel(reply: { text: string; final: boolean }, speaking: boolean): string {
  const readable = readableReply(reply.text, reply.final && !speaking);
  return readable === '' ? 'Agent' : `Agent: ${readable}`;
}

/** Refusals that are not faults: nothing for support to look up, so no Reference line. */
const NO_REFERENCE: ReadonlySet<string> = new Set([
  'DEMO_LIMIT_REACHED',
  'DEMO_UNAVAILABLE',
  'CALL_RATE_LIMITED',
  'CALL_CAPACITY_EXCEEDED',
  'SERVICE_BUSY',
  'DAILY_LIMIT_REACHED',
  'MINUTES_USED_UP',
  'NETWORK_LOST',
]);

/** A call that never reached the server (no internet) has nothing to look up either. */
function hasReference(failed: { code: string; correlationId?: string }): boolean {
  if (failed.code === 'CALL_SESSION_CREATE_FAILED') return failed.correlationId !== undefined;
  return !NO_REFERENCE.has(failed.code);
}

/** The failure's code and server reference, for support. */
function reference(failed: { code: string; correlationId?: string }): string {
  return failed.correlationId === undefined
    ? failed.code
    : `${failed.code} · ref ${failed.correlationId}`;
}
