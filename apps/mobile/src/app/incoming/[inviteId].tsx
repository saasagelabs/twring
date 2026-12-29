import * as Haptics from 'expo-haptics';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  ActivityIndicator,
  AppState,
  BackHandler,
  KeyboardAvoidingView,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from 'react-native';
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withRepeat,
  withTiming,
} from 'react-native-reanimated';

import { isAiApp } from '@/agents/ai-app';
import { agentCache } from '@/agents/agent-cache';
import { twringApi } from '@/api';
import type { MicrophonePermission } from '@/call/transport';
import { AI_RING_CAPTION } from '@/call/ai-caption';
import { startCall } from '@/call/start';
import { Avatar } from '@/components/Avatar';
import { CallScreenFrame } from '@/components/call/CallScreenFrame';
import { GhostButton } from '@/components/GhostButton';
import { Icon } from '@/components/Icon';
import { NoticeLine } from '@/components/NoticeLine';
import { PrimaryButton } from '@/components/PrimaryButton';
import { Sheet } from '@/components/Sheet';
import { Waveform } from '@/components/Waveform';
import { microphonePermission } from '@/platform/microphone';
import { ringPlatform } from '@/platform/ring';
import { charactersLeft, checkNote, QUICK_REPLIES } from '@/ring/decline-note';
import { sendDecline } from '@/ring/declines';
import {
  endedCopy,
  expiryOnPhone,
  INITIAL_INCOMING,
  inviteFrom,
  reduceIncoming,
  RING_RECHECK_MS,
  secondsLeft,
  type IncomingInvite,
} from '@/ring/invite-state';
import {
  AGENT_KIND_WAIT_MS,
  answerLabel,
  endedAnnouncement,
  micOffLine,
  REPLY_DECLINES,
} from '@/ring/incoming-copy';
import { DECLINE_NOTE_MAX, parsePush } from '@/ring/protocol';
import { answerDeviceId, markRingHandled, setShowingInvite } from '@/ring/service';
import { chatAnswerRoute } from '@/ring/answer-route';
import { font } from '@/theme/fonts';
import { callPalette as palette, radius, space, type, glow } from '@/theme/tokens';

const savedAgents = agentCache();

/** How long "Missed call" / "Answered on another device" stays before the screen closes. */
const ENDED_LINGER_MS = 2500;
/** Used when neither the push nor the server said when the ring ends. */
const FALLBACK_RING_MS = 45_000;

type Params = {
  inviteId: string;
  answer?: string;
  agentId?: string;
  agentName?: string;
  reason?: string;
  expiresAt?: string;
  serverTime?: string;
  /** When the phone got the ring (ms), so a cold-start wait does not start the countdown late. */
  receivedAt?: string;
};

function close() {
  if (router.canGoBack()) router.back();
  else router.replace('/');
}

/** The ring's receipt time from the route, or `fallback` (the mount time) when absent or bad. */
export function receivedAtFrom(param: string | undefined, fallback: number): number {
  const value = param === undefined ? NaN : Number(param);
  return Number.isFinite(value) && value > 0 && value <= fallback ? value : fallback;
}

/** The invite as far as the push (or deep link) told us, until the server answers. */
function inviteFromParams(params: Params, receivedAt: number): IncomingInvite {
  return {
    inviteId: params.inviteId,
    agentId: params.agentId ?? '',
    agentName: params.agentName?.trim() || 'Your agent',
    reason: params.reason?.trim() ?? '',
    expiresAt:
      params.expiresAt !== undefined && params.serverTime !== undefined
        ? expiryOnPhone(params.expiresAt, params.serverTime, receivedAt)
        : receivedAt + FALLBACK_RING_MS,
  };
}

function RoundAction({
  label,
  accessibilityLabel,
  onPress,
  disabled,
  glyph,
  connecting = false,
  ringing = false,
}: {
  label: string;
  accessibilityLabel: string;
  onPress: () => void;
  disabled: boolean;
  glyph: 'answer' | 'decline';
  connecting?: boolean;
  ringing?: boolean;
}) {
  const reduceMotion = useReducedMotion();
  const pulse = useSharedValue(0);
  useEffect(() => {
    if (glyph !== 'answer' || !ringing || reduceMotion) {
      cancelAnimation(pulse);
      pulse.value = 0;
      return;
    }
    pulse.value = withRepeat(
      withTiming(1, { duration: 1500, easing: Easing.out(Easing.quad) }),
      -1,
    );
    return () => cancelAnimation(pulse);
  }, [glyph, pulse, reduceMotion, ringing]);
  const ringStyle = useAnimatedStyle(() => ({
    opacity: reduceMotion ? 0.6 : 0.7 * (1 - pulse.value),
    transform: [{ scale: reduceMotion ? 1 : 1 + pulse.value * 0.45 }],
  }));
  const answerAction = glyph === 'answer';
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [styles.actionCell, { opacity: disabled ? 0.5 : pressed ? 0.85 : 1 }]}
    >
      <View style={[styles.round, answerAction ? styles.answerRound : styles.declineRound]}>
        {answerAction && ringing && (
          <Animated.View
            importantForAccessibility="no-hide-descendants"
            style={[styles.answerPulse, ringStyle]}
          />
        )}
        {connecting ? (
          <ActivityIndicator size="small" color={palette.onAccent} />
        ) : (
          <Icon
            name={answerAction ? 'phone' : 'phoneDown'}
            size={28}
            color={answerAction ? palette.onAccent : palette.onDanger}
            strokeWidth={2}
          />
        )}
      </View>
      <Text style={[styles.actionLabel, { color: answerAction ? palette.accent : palette.danger }]}>
        {label}
      </Text>
    </Pressable>
  );
}

/**
 * The incoming agent call: who is calling and why, Answer and Decline,
 * quick replies, and a countdown to when the ring ends. Shown over the lock screen while it rings.
 */
export default function IncomingCallScreen() {
  const params = useLocalSearchParams<Params>();
  const inviteId = typeof params.inviteId === 'string' ? params.inviteId : '';
  const [openedAt] = useState(() => receivedAtFrom(params.receivedAt, Date.now()));
  const [invite, setInvite] = useState<IncomingInvite>(() => inviteFromParams(params, openedAt));
  // Unknown until the agent list or the agent itself says; the button waits for it.
  const [knownAiApp, setAiApp] = useState<boolean | undefined>(undefined);
  const [avatarPhoto, setAvatarPhoto] = useState<{ id: string; version?: number }>();
  useEffect(() => {
    const api = twringApi();
    if (!invite.agentId || api === undefined) return;
    const controller = new AbortController();
    // Answering never waits on a lookup: after a moment, a ring is a call. The first answer wins.
    const wait = setTimeout(() => setAiApp((known) => known ?? false), AGENT_KIND_WAIT_MS);
    void api.getAgent(invite.agentId, controller.signal).then(
      (agent) => {
        setAvatarPhoto({ id: agent.id, version: agent.avatar_version });
        setAiApp((known) => known ?? isAiApp(agent));
      },
      () => {
        if (!controller.signal.aborted) setAiApp((known) => known ?? false);
      },
    );
    return () => {
      clearTimeout(wait);
      controller.abort();
    };
  }, [invite.agentId]);
  useEffect(() => {
    if (!invite.agentId) return;
    let mounted = true;
    void savedAgents.load().then(
      (agents) => {
        const found = agents?.find((item) => item.id === invite.agentId);
        if (mounted && found !== undefined) setAiApp((known) => known ?? isAiApp(found));
      },
      () => undefined,
    );
    return () => {
      mounted = false;
    };
  }, [invite.agentId]);
  const [permission, setPermission] = useState<MicrophonePermission>('undetermined');
  useEffect(() => {
    let mounted = true;
    void microphonePermission.status().then(
      (status) => {
        if (mounted) setPermission(status);
      },
      () => undefined,
    );
    return () => {
      mounted = false;
    };
  }, []);
  const [state, dispatch] = useReducer(reduceIncoming, INITIAL_INCOMING);
  const [now, setNow] = useState(() => Date.now());
  const [replyOpen, setReplyOpen] = useState(false);
  const [reply, setReply] = useState('');
  const { width: windowWidth } = useWindowDimensions();
  // The buttons' height, kept when the ring ends and they go: the name above stays where it was.
  const [buttonsHeight, setButtonsHeight] = useState(0);
  const autoAnswered = useRef(false);
  const answered = useRef(false);

  // Over the lock screen only while this screen (then the call) shows.
  useEffect(() => {
    setShowingInvite(inviteId);
    ringPlatform.setShowWhenLocked(true);
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning).catch(() => undefined);
    return () => {
      setShowingInvite(undefined);
      if (!answered.current) ringPlatform.setShowWhenLocked(false);
    };
  }, [inviteId]);

  // The server's view: details plus whether it is still ringing. Asked again every few seconds
  // and on coming back to the foreground while it rings, so a ring answered or cancelled
  // elsewhere ends here even when the cancel push never arrived.
  // One request at a time: a re-check never cancels the one in flight, so a slow link still
  // gets an answer (each request gives up on its own after the API timeout).
  const inflight = useRef<AbortController | undefined>(undefined);
  const loadInvite = useCallback(() => {
    const api = twringApi();
    if (api === undefined || inviteId === '' || inflight.current !== undefined) return;
    const controller = new AbortController();
    inflight.current = controller;
    api
      .getInvite(inviteId, controller.signal)
      .then(
        (loaded) => {
          if (controller.signal.aborted) return;
          setInvite(inviteFrom(loaded, Date.now()));
          dispatch({ type: 'LOADED', status: loaded.status });
        },
        (error: unknown) => {
          if (!controller.signal.aborted) dispatch({ type: 'LOAD_FAILED', error });
        },
      )
      .finally(() => {
        if (inflight.current === controller) inflight.current = undefined;
      });
  }, [inviteId]);
  useEffect(() => {
    loadInvite();
    return () => {
      inflight.current?.abort();
      inflight.current = undefined;
    };
  }, [loadInvite]);
  const waiting = state.phase === 'ringing' || state.phase === 'failed';
  useEffect(() => {
    if (!waiting) return;
    const handle = setInterval(loadInvite, RING_RECHECK_MS);
    const subscription = AppState.addEventListener('change', (next) => {
      if (next === 'active') loadInvite();
    });
    return () => {
      clearInterval(handle);
      subscription.remove();
    };
  }, [waiting, loadInvite]);

  // Answered elsewhere, declined elsewhere, or the agent gave up.
  useEffect(
    () =>
      ringPlatform.onRingCancel((data) => {
        const push = parsePush({ type: 'cord.ring_cancel', ...(data as object) });
        if (push?.type === 'cord.ring_cancel' && push.invite_id === inviteId) {
          dispatch({ type: 'CANCELLED', status: push.status });
        }
      }),
    [inviteId],
  );

  // Countdown, corrected for the phone's clock.
  const live = state.phase === 'loading' || state.phase === 'ringing' || state.phase === 'failed';
  useEffect(() => {
    if (!live) return;
    const handle = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(handle);
  }, [live]);
  useEffect(() => {
    dispatch({ type: 'TICK', now, expiresAt: invite.expiresAt });
  }, [now, invite.expiresAt]);

  // The ring is over: stop the notification, say why, then leave.
  const ended = state.phase === 'ended';
  useEffect(() => {
    if (!ended) return;
    ringPlatform.clearRing(inviteId);
    markRingHandled(inviteId);
  }, [ended, inviteId]);
  const endedWhy = state.phase === 'ended' ? state.why : undefined;
  useEffect(() => {
    if (endedWhy !== undefined)
      AccessibilityInfo.announceForAccessibility(endedAnnouncement(endedWhy));
  }, [endedWhy]);
  // Leaves only while this screen is in front: going back with the call screen on top would close
  // the call screen instead and leave this one stuck.
  useFocusEffect(
    useCallback(() => {
      if (!ended) return;
      const handle = setTimeout(close, ENDED_LINGER_MS);
      return () => clearTimeout(handle);
    }, [ended]),
  );

  // Android back declines nothing: it just leaves the screen (the notification keeps ringing).
  useEffect(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      close();
      return true;
    });
    return () => subscription.remove();
  }, []);

  // Nothing to look the agent up with (no server, or the ring never said who): treat it as a call.
  const unresolvable = twringApi() === undefined || (state.phase !== 'loading' && !invite.agentId);
  const aiApp = knownAiApp ?? (unresolvable ? false : undefined);
  async function answer() {
    if (state.phase !== 'ringing' && state.phase !== 'failed') return;
    const api = twringApi();
    if (api === undefined) return;
    dispatch({ type: 'ANSWER' });
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => undefined);
    ringPlatform.clearRing(inviteId);
    markRingHandled(inviteId);
    // Ask for the microphone before the server starts the call, so the agent never talks to a
    // call nobody can join. A denial still goes ahead: the call screen explains how to fix it.
    // An AI app's ring only opens its chat, so it skips the microphone.
    if (aiApp !== true) {
      let latest = permission;
      if (permission === 'denied' || permission === 'undetermined') {
        latest = (await microphonePermission.prompt?.()) ?? latest;
      }
      latest = (await microphonePermission.request()) ?? latest;
      setPermission(latest);
    }
    try {
      const answer = await api.answerInvite(inviteId, { deviceId: await answerDeviceId() });
      const chatRoute = chatAnswerRoute(answer);
      if (chatRoute) {
        // An AI app's ring opens its chat, not a call: close the iOS system call screen.
        ringPlatform.endSystemCall?.();
        router.replace(chatRoute);
      } else if (answer.mode === 'call') {
        answered.current = true;
        startCall({ agentId: invite.agentId, name: invite.agentName }, answer.session);
      }
    } catch (error) {
      // iOS: the system call screen already shows the call as answered; nothing to join.
      ringPlatform.endSystemCall?.();
      dispatch({ type: 'ANSWER_FAILED', error });
    }
  }

  // "Answer" on the notification opens this screen with answer=1.
  useEffect(() => {
    if (params.answer === '1' && state.phase === 'ringing' && !autoAnswered.current) {
      autoAnswered.current = true;
      void answer();
    }
  });

  async function decline(note?: string) {
    const api = twringApi();
    dispatch({ type: 'DECLINE' });
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
    ringPlatform.clearRing(inviteId);
    markRingHandled(inviteId);
    if (api !== undefined) {
      const outcome = await sendDecline(
        (id, request) => api.declineInvite(id, request),
        inviteId,
        note === undefined ? {} : { note },
      );
      // Offline: send it later, like a Decline tapped on the notification.
      if (outcome === 'retry_later') ringPlatform.queueDecline(inviteId);
    }
    dispatch({ type: 'DECLINE_DONE' });
  }

  const busy = state.phase === 'answering' || state.phase === 'declining';
  const actionable = state.phase === 'ringing' || state.phase === 'failed';
  const left = secondsLeft(invite.expiresAt, now);
  const noteCheck = checkNote(reply);
  const ringing = state.phase === 'ringing';
  const canReply = state.phase !== 'ended';
  const micOff = micOffLine(permission);

  return (
    <CallScreenFrame style={styles.container} horizontalPadding={space.xl}>
      <StatusBar style="light" />
      <Text style={[type.microLabel, styles.topLabel]}>TWRING CALL</Text>
      <View style={styles.centerContent}>
        <Avatar
          id={invite.agentId || invite.inviteId}
          name={invite.agentName}
          avatarVersion={avatarPhoto?.id === invite.agentId ? avatarPhoto.version : undefined}
          size={96}
          ringing={ringing}
        />
        <View style={styles.nameWrap}>
          <View
            importantForAccessibility="no-hide-descendants"
            accessibilityElementsHidden
            pointerEvents="none"
            style={styles.nameWave}
          >
            <Waveform
              color={palette.speaking}
              width={Math.max(0, windowWidth - space.xl * 2)}
              height={90}
              intensity={ringing ? 0.45 : 0.18}
              animated={ringing}
            />
          </View>
          <Text accessibilityRole="header" numberOfLines={2} style={styles.name}>
            {invite.agentName}
          </Text>
        </View>
        <Text style={styles.aiLine}>{AI_RING_CAPTION}</Text>
        {invite.reason !== '' && (
          <Text
            accessibilityLabel={`Reason: ${invite.reason}`}
            numberOfLines={2}
            style={styles.reason}
          >
            {invite.reason}
          </Text>
        )}
        {/* One line that is always there, so the name never jumps when the ring starts or ends. */}
        {actionable ? (
          <Text accessibilityLabel={`Rings for ${left} more seconds`} style={styles.clock}>
            {`Rings for ${left}s`}
          </Text>
        ) : state.phase === 'answering' ? (
          <Text style={styles.connecting}>Connecting…</Text>
        ) : (
          <Text
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            style={styles.clock}
          >
            {' '}
          </Text>
        )}
        {micOff !== undefined && aiApp === false && <NoticeLine text={micOff} tone="warning" />}
      </View>

      <View
        style={[styles.bottom, state.phase === 'ended' && { minHeight: buttonsHeight }]}
        accessibilityLiveRegion="polite"
        onLayout={(event) => {
          if (state.phase !== 'ended') setButtonsHeight(event.nativeEvent.layout.height);
        }}
      >
        {state.phase === 'ended' && (
          // Announced once by announceForAccessibility; no alert role on top of it.
          <View style={styles.notice}>
            <Text style={styles.endedTitle}>{endedCopy(state.why).title}</Text>
            <Text style={styles.endedDetail}>{endedCopy(state.why).detail}</Text>
          </View>
        )}
        {state.phase === 'failed' && (
          <Text
            accessibilityRole="alert"
            style={[type.body, styles.center, { color: palette.danger }]}
          >
            {state.error.message}
          </Text>
        )}

        {canReply && (
          <View style={styles.replyLinkWrap}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Type a reply"
              accessibilityHint="Declines the call with a short message"
              accessibilityState={{ disabled: busy }}
              disabled={busy}
              onPress={() => setReplyOpen(true)}
              style={({ pressed }) => [
                styles.replyLink,
                { opacity: busy ? 0.5 : pressed ? 0.8 : 1 },
              ]}
            >
              <Text style={styles.replyLinkText}>Reply instead</Text>
            </Pressable>
          </View>
        )}

        {state.phase === 'ended' ? null : state.phase === 'failed' ? (
          <View style={styles.failedActions}>
            <RoundAction
              label="Decline"
              accessibilityLabel={`Decline call from ${invite.agentName}`}
              glyph="decline"
              disabled={busy}
              onPress={() => void decline()}
            />
            <GhostButton label="Try again" tone="accent" onPress={() => void answer()} />
          </View>
        ) : (
          <View style={styles.actions}>
            <RoundAction
              label="Decline"
              accessibilityLabel={`Decline call from ${invite.agentName}`}
              glyph="decline"
              disabled={busy}
              onPress={() => void decline()}
            />
            <RoundAction
              label={answerLabel({ aiApp: aiApp === true, answering: state.phase === 'answering' })}
              accessibilityLabel={`${answerLabel({ aiApp: aiApp === true, answering: false })}: ${invite.agentName}`}
              glyph="answer"
              disabled={!actionable || busy || aiApp === undefined}
              connecting={state.phase === 'answering'}
              ringing={ringing}
              onPress={() => void answer()}
            />
          </View>
        )}
      </View>
      <Sheet
        visible={replyOpen && canReply}
        title="Reply to your agent"
        onClose={() => setReplyOpen(false)}
      >
        <KeyboardAvoidingView behavior="padding" style={styles.replyBox}>
          <Text style={[type.caption, { color: palette.textSecondary }]}>{REPLY_DECLINES}</Text>
          <View style={styles.chips}>
            {QUICK_REPLIES.map((quick) => (
              <Pressable
                key={quick.note}
                accessibilityRole="button"
                accessibilityLabel={`Decline and reply: ${quick.label}`}
                accessibilityState={{ disabled: busy }}
                disabled={busy}
                onPress={() => void decline(quick.note)}
                style={({ pressed }) => [styles.chipHit, { opacity: pressed ? 0.8 : 1 }]}
              >
                <View style={styles.chip}>
                  <Text style={styles.chipText}>{quick.label}</Text>
                </View>
              </Pressable>
            ))}
          </View>
          <TextInput
            accessibilityLabel="Reply to your agent"
            accessibilityHint={`Up to ${DECLINE_NOTE_MAX} characters. Declines the call.`}
            autoFocus
            maxLength={DECLINE_NOTE_MAX}
            placeholder="Type a reply"
            placeholderTextColor={palette.textSecondary}
            returnKeyType="send"
            value={reply}
            onChangeText={setReply}
            onSubmitEditing={() => {
              if (noteCheck.ok) void decline(noteCheck.note);
            }}
            style={styles.input}
          />
          <Text style={styles.counter}>{`${charactersLeft(reply)} left`}</Text>
          <PrimaryButton
            label="Send reply and decline"
            disabled={!noteCheck.ok || busy}
            onPress={() => {
              if (noteCheck.ok) void decline(noteCheck.note);
            }}
          />
        </KeyboardAvoidingView>
      </Sheet>
    </CallScreenFrame>
  );
}

const ROUND = 72;

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: palette.background },
  topLabel: {
    color: palette.textTertiary,
    letterSpacing: 2.4,
    textAlign: 'center',
    paddingTop: 22,
  },
  centerContent: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  center: { textAlign: 'center' },
  nameWrap: {
    width: '100%',
    minHeight: 90,
    marginTop: 26,
    justifyContent: 'center',
    alignItems: 'center',
  },
  nameWave: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    alignItems: 'center',
    justifyContent: 'center',
    // The wave sits behind the name as atmosphere; faded, so the name always reads first.
    opacity: 0.45,
  },
  name: {
    ...type.hero,
    letterSpacing: -1.4,
    color: palette.textPrimary,
    textAlign: 'center',
    // A dark halo lifts the thin letters off the white wave lines.
    textShadowColor: palette.background,
    textShadowOffset: { width: 0, height: 0 },
    textShadowRadius: 14,
    paddingHorizontal: 14,
  },
  reason: {
    ...type.body,
    color: palette.textSecondary,
    textAlign: 'center',
    lineHeight: 22.5,
    marginTop: 22,
    maxWidth: 310,
  },
  aiLine: {
    ...type.body,
    color: palette.textSecondary,
    textAlign: 'center',
    marginTop: 8,
  },
  clock: {
    ...type.mono,
    color: palette.textTertiary,
    textAlign: 'center',
    marginTop: 16,
    fontVariant: ['tabular-nums'],
  },
  connecting: { ...type.mono, color: palette.accent, marginTop: 16 },
  bottom: { gap: 18, paddingBottom: 22, justifyContent: 'flex-end' },
  notice: { gap: space.sm, alignItems: 'center' },
  endedTitle: { ...type.body, color: palette.textSecondary, textAlign: 'center' },
  endedDetail: { ...type.caption, color: palette.textSecondary, textAlign: 'center' },
  replyLinkWrap: { alignItems: 'center' },
  replyLink: { minHeight: 48, justifyContent: 'center', alignItems: 'center' },
  replyLinkText: {
    fontFamily: font.interMedium,
    fontSize: type.body.fontSize,
    color: palette.accent,
  },
  chips: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: space.xs },
  chipHit: { minHeight: 48, justifyContent: 'center' },
  chip: {
    height: 40,
    paddingHorizontal: 18,
    borderRadius: radius.pill,
    borderWidth: 1,
    borderColor: palette.borderAccent,
    backgroundColor: palette.accentTint,
    alignItems: 'center',
    justifyContent: 'center',
  },
  chipText: { fontFamily: font.body, fontSize: type.body.fontSize, color: palette.accent },
  replyBox: { gap: space.md },
  input: {
    minHeight: 48,
    borderRadius: radius.md,
    padding: 14,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: palette.border,
    backgroundColor: palette.surface,
    color: palette.textPrimary,
    fontFamily: font.body,
    fontSize: type.body.fontSize,
  },
  counter: {
    fontFamily: font.monoRegular,
    fontSize: type.caption.fontSize,
    color: palette.textTertiary,
  },
  actions: { flexDirection: 'row', justifyContent: 'space-around', paddingHorizontal: 10 },
  failedActions: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-around' },
  actionCell: { alignItems: 'center', gap: 10, minWidth: 96, minHeight: 106 },
  round: {
    width: ROUND,
    height: ROUND,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  answerRound: { backgroundColor: palette.accent, boxShadow: glow.accent },
  declineRound: { backgroundColor: palette.dangerFill, boxShadow: glow.danger },
  answerPulse: {
    position: 'absolute',
    top: -7,
    left: -7,
    width: ROUND + 14,
    height: ROUND + 14,
    borderRadius: radius.pill,
    borderWidth: 2,
    borderColor: palette.accent,
  },
  actionLabel: { fontFamily: font.interMedium, fontSize: type.caption.fontSize },
});
