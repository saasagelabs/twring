import type { LinkApproveResponse } from '@twring/contracts';
import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Share, StyleSheet, Text, View } from 'react-native';
import { useReducedMotion } from 'react-native-reanimated';

import {
  agentChoice,
  agentLine,
  LINE_COPY,
  shortAddress,
  type AgentKey,
} from '@/agents/agent-choice';
import {
  AGENT_MESSAGE_COPY,
  agentSetupMessage,
  alreadyAddedFor,
  linkedFromConnector,
} from '@/agents/agent-message';
import { ConnectStepHeader, useConnectFlow } from '@/agents/connect-flow';
import { connectPick } from '@/agents/connect-pick';
import { REDESIGN } from '@/config/redesign';
import {
  onPhoneClock,
  pairingTimedOut,
  spokenTimeLeft,
  timeLeft,
  waitForClaim,
} from '@/agents/computer';
import { lineEmailFailure, lineEmailSent, type LineEmail } from '@/agents/line-email';
import { apiErrorCopy, twringApi, type ErrorCopy } from '@/api';
import type { AppPairing } from '@/api/client';
import { useAuth } from '@/auth';
import { AgentLineCard, AgentLineHeader } from '@/components/AgentLine';
import { ErrorNotice } from '@/components/ErrorNotice';
import { GhostButton } from '@/components/GhostButton';
import { LinkComputer } from '@/components/LinkComputer';
import { NoticeLine } from '@/components/NoticeLine';
import { PrimaryButton } from '@/components/PrimaryButton';
import { Screen } from '@/components/Screen';
import { Skeleton } from '@/components/Skeleton';
import { TextButton } from '@/components/TextButton';
import { activeServerUrl, downloadsServerUrl } from '@/servers/active';
import { space, type, usePalette, radius } from '@/theme/tokens';
import { font } from '@/theme/fonts';

type Phase =
  | { kind: 'loading' }
  | { kind: 'waiting'; pairing: AppPairing }
  /** `line`: the code that ran out had the one line, so Back from the message still shows it. */
  | { kind: 'expired'; line: boolean }
  | { kind: 'error'; copy: ErrorCopy };

/**
 * Copies with expo-clipboard; a build without that module offers the share sheet instead. Never
 * rejects: the share sheet failing too leaves the message on screen, selectable.
 */
async function copyText(text: string): Promise<boolean> {
  try {
    const Clipboard = await import('expo-clipboard');
    await Clipboard.setStringAsync(text);
    return true;
  } catch {
    await Share.share({ message: text }).catch(() => undefined);
    return false;
  }
}

/** The app's own server address cannot make a working command (a build misconfiguration). */
const NO_MESSAGE: ErrorCopy = {
  message: "This app can't make the message for your agent. Use one of the other ways below.",
  retryable: false,
};

/**
 * "On my computer or server", first option (ADR-027): a message the owner forwards to their agent.
 * The agent downloads cord-connect and links itself with the code in it; the phone waits for the
 * claim, then shows the usual agent picker.
 *
 * With `view` "line" and an agent the server has a short address for, it shows one line to type
 * instead; `onHelp` then opens the message with the same code. The picked agent is added by itself
 * once the computer reports it.
 */
export function AgentMessage({
  agent,
  view = 'message',
  onHelp,
  onScan,
  onOtherWays,
}: {
  agent?: AgentKey;
  view?: 'line' | 'message';
  onHelp: () => void;
  onScan: () => void;
  onOtherWays: () => void;
}) {
  const palette = usePalette();
  const flow = useConnectFlow();
  const reduceMotion = useReducedMotion();
  const auth = useAuth();
  const api = twringApi();
  const server = activeServerUrl();
  const choice = agent === undefined ? undefined : agentChoice(agent);
  const [current, setPhase] = useState<Phase>({ kind: 'loading' });
  const [linked, setLinked] = useState<
    { linked: LinkApproveResponse; alreadyAdded: string[] | undefined } | undefined
  >(undefined);
  const [now, setNow] = useState(() => Date.now());
  const [copied, setCopied] = useState(false);
  const [full, setFull] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2_000);
    return () => clearTimeout(timer);
  }, [copied]);

  // A fresh code whenever one is needed.
  useEffect(() => {
    if (api === undefined || current.kind !== 'loading') return;
    const controller = new AbortController();
    api.createPairing(controller.signal, agent).then(
      (pairing) => setPhase({ kind: 'waiting', pairing: onPhoneClock(pairing, Date.now()) }),
      (reason: unknown) => {
        if (!controller.signal.aborted) setPhase({ kind: 'error', copy: apiErrorCopy(reason) });
      },
    );
    return () => controller.abort();
  }, [api, agent, current.kind]);

  // Wait for the agent to claim the code.
  const waiting = current.kind === 'waiting' ? current.pairing : undefined;
  const offered = shortAddress(waiting, choice);
  const address = view === 'line' ? offered : undefined;
  const isLine = address !== undefined;
  useEffect(() => {
    if (isLine && agent !== undefined) connectPick.lineShown(agent);
  }, [isLine, agent]);
  useEffect(() => {
    if (api === undefined || waiting === undefined) return;
    const controller = new AbortController();
    waitForClaim(api, waiting.pairing_id, controller.signal).then(
      async (status) => {
        if (controller.signal.aborted) return;
        const connector = status.connector;
        if (status.status === 'claimed' && connector !== undefined) {
          // A computer linked before (ADR-027 re-link) may already have agents on this phone.
          const saved = await api.listAgents(controller.signal).then(
            (agents) => alreadyAddedFor(agents, connector.id),
            // Unknown: nothing is added by itself, so no agent is ever added twice.
            () => undefined,
          );
          if (controller.signal.aborted) return;
          setLinked({ linked: linkedFromConnector(connector), alreadyAdded: saved });
        } else {
          setPhase({ kind: 'expired', line: shortAddress(waiting, choice) !== undefined });
        }
      },
      () => undefined,
    );
    return () => controller.abort();
  }, [api, waiting, choice]);

  // The countdown.
  useEffect(() => {
    if (waiting === undefined) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [waiting]);
  const left = waiting === undefined ? undefined : timeLeft(waiting.expires_at, now);
  // The poll decides (a claim right at expiry still wins); the phone gives up on its own only
  // when the server stays silent past the grace.
  const timedOut = waiting !== undefined && pairingTimedOut(waiting.expires_at, now);
  // Never a broken command: with no usable one, say so and offer the other ways.
  const made =
    waiting === undefined
      ? undefined
      : agentSetupMessage(waiting.code, server, downloadsServerUrl());
  const phase: Phase = timedOut
    ? { kind: 'expired', line: offered !== undefined }
    : waiting !== undefined && !isLine && made === undefined
      ? { kind: 'error', copy: NO_MESSAGE }
      : current;

  // One email at a time, for the code and the words on screen; leaving the screen drops it.
  const emailFor = `${waiting?.pairing_id ?? ''} ${isLine ? 'short' : 'long'}`;
  const [emailed, setEmailed] = useState<{ for: string; state: LineEmail }>({
    for: '',
    state: { kind: 'idle' },
  });
  const email: LineEmail =
    emailed.for === emailFor || emailed.state.kind === 'gone' || emailed.state.kind === 'sending'
      ? emailed.state
      : { kind: 'idle' };
  const emailing = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => emailing.current?.abort(), []);
  function sendEmail() {
    if (api === undefined || waiting === undefined || emailing.current !== undefined) return;
    const controller = new AbortController();
    emailing.current = controller;
    const done = (state: LineEmail) => {
      if (emailing.current === controller) emailing.current = undefined;
      if (!controller.signal.aborted) setEmailed({ for: emailFor, state });
    };
    setEmailed({ for: emailFor, state: { kind: 'sending' } });
    api
      .emailPairing(
        waiting.pairing_id,
        { line: isLine ? 'short' : 'long', ...(agent !== undefined && { agent }) },
        controller.signal,
      )
      .then(
        () => done({ kind: 'sent' }),
        (reason: unknown) => done(lineEmailFailure(reason)),
      );
  }

  if (linked !== undefined) {
    return (
      <LinkComputer
        linked={linked.linked}
        alreadyAdded={linked.alreadyAdded}
        {...(linked.alreadyAdded !== undefined && { autoAdd: choice?.line?.localAgent })}
        onOtherWays={onOtherWays}
      />
    );
  }

  const message = address === undefined ? (made ?? '') : agentLine(address);
  // An expired line stays the line until a new one is made.
  const lineScreen = view === 'line' && (isLine || (phase.kind === 'expired' && phase.line));
  // Which of the two it will be is the server's word: until then only the agent's name shows.
  const undecided =
    view === 'line' &&
    choice?.line !== undefined &&
    (phase.kind === 'loading' || phase.kind === 'error');
  const emailButton = waiting?.can_email === true && email.kind !== 'gone' && (
    <EmailButton primary={isLine} email={email} onPress={sendEmail} />
  );
  const share = () => void Share.share({ message }).catch(() => undefined);
  const copy = () => void copyText(message).then(setCopied);
  const waitingFor = lineScreen
    ? `Waiting for ${choice?.label ?? 'your agent'}.`
    : AGENT_MESSAGE_COPY.waiting;
  const secondary = (
    <View style={[styles.centered, emailButton !== false && styles.links]}>
      <TextButton label={AGENT_MESSAGE_COPY.scan} onPress={onScan} />
      <TextButton label={AGENT_MESSAGE_COPY.otherWays} onPress={onOtherWays} />
    </View>
  );

  function lineFooter() {
    const help = (
      <View style={styles.centered}>
        <TextButton label={LINE_COPY.help} onPress={onHelp} />
      </View>
    );
    if (phase.kind === 'expired') {
      return (
        <>
          <PrimaryButton label={LINE_COPY.again} onPress={() => setPhase({ kind: 'loading' })} />
          {help}
        </>
      );
    }
    const copyLabel = copied ? LINE_COPY.copied : LINE_COPY.copy;
    return emailButton !== false ? (
      <>
        {emailButton}
        <GhostButton label={copyLabel} onPress={copy} />
        {help}
      </>
    ) : (
      <>
        <PrimaryButton label={copyLabel} onPress={copy} />
        <GhostButton label={LINE_COPY.share} onPress={share} />
        {help}
      </>
    );
  }

  function footer() {
    if (lineScreen) return lineFooter();
    switch (phase.kind) {
      case 'waiting':
        return (
          <>
            <PrimaryButton label={AGENT_MESSAGE_COPY.share} onPress={share} />
            <GhostButton
              label={copied ? AGENT_MESSAGE_COPY.copied : AGENT_MESSAGE_COPY.copy}
              onPress={copy}
            />
            {emailButton}
            {secondary}
          </>
        );
      case 'expired':
        return (
          <>
            <PrimaryButton
              label={AGENT_MESSAGE_COPY.newMessage}
              onPress={() => setPhase({ kind: 'loading' })}
            />
            {secondary}
          </>
        );
      case 'loading':
      case 'error':
        return secondary;
    }
  }

  return (
    <Screen back={flow.back ?? true} footer={footer()}>
      <View style={styles.step}>
        <ConnectStepHeader />
        {(lineScreen || undecided) && choice !== undefined ? (
          <AgentLineHeader choice={choice} asks={lineScreen} />
        ) : (
          <>
            <Text
              accessibilityRole="header"
              style={[styles.heading, { color: palette.textPrimary }]}
            >
              {AGENT_MESSAGE_COPY.title}
            </Text>
            <Text style={[styles.support, { color: palette.textSecondary }]}>
              {AGENT_MESSAGE_COPY.body}
            </Text>
          </>
        )}
        {phase.kind === 'loading' && (
          <View accessible accessibilityLabel={undecided ? LINE_COPY.loading : 'Getting a message'}>
            <Skeleton height={140} />
          </View>
        )}
        {phase.kind === 'error' && (
          <ErrorNotice error={phase.copy} onRetry={() => setPhase({ kind: 'loading' })} />
        )}
        {phase.kind === 'expired' && (
          <Text accessibilityRole="alert" style={[type.body, { color: palette.textPrimary }]}>
            {lineScreen ? LINE_COPY.expired : AGENT_MESSAGE_COPY.expired}
          </Text>
        )}
        {phase.kind === 'waiting' && address !== undefined && <AgentLineCard address={address} />}
        {phase.kind === 'waiting' && !isLine && (
          <>
            <Text
              selectable
              {...(REDESIGN && !full && { numberOfLines: 2 })}
              style={[
                styles.message,
                {
                  color: palette.textSecondary,
                  borderColor: palette.border,
                  backgroundColor: palette.surface,
                },
              ]}
            >
              {message}
            </Text>
            {REDESIGN && (
              <TextButton
                label={full ? 'Hide the full message' : 'Show the full message'}
                expanded={full}
                onPress={() => setFull(!full)}
              />
            )}
          </>
        )}
        {phase.kind === 'waiting' && (
          <View
            accessible
            accessibilityLiveRegion="polite"
            accessibilityLabel={`${waitingFor} ${spokenTimeLeft(phase.pairing.expires_at, now)} left.`}
            style={styles.waiting}
          >
            {!reduceMotion && <ActivityIndicator color={palette.textSecondary} />}
            <Text style={[type.body, styles.waitingText, { color: palette.textSecondary }]}>
              {`${waitingFor} ${left ?? '0:00'} left.`}
            </Text>
          </View>
        )}
        {phase.kind === 'waiting' && email.kind === 'sent' && (
          <NoticeLine text={lineEmailSent(auth.status === 'signed_in' ? auth.email : undefined)} />
        )}
        {phase.kind === 'waiting' && (email.kind === 'failed' || email.kind === 'gone') && (
          <NoticeLine text={email.text} tone="warning" />
        )}
      </View>
    </Screen>
  );
}

/** "Email it to me": the main button beside the one line, a quiet one under the long message. */
function EmailButton({
  primary,
  email,
  onPress,
}: {
  primary: boolean;
  email: LineEmail;
  onPress: () => void;
}) {
  const sending = email.kind === 'sending';
  const label = sending
    ? LINE_COPY.emailing
    : email.kind === 'sent'
      ? LINE_COPY.emailAgain
      : LINE_COPY.email;
  const Button = primary ? PrimaryButton : GhostButton;
  return <Button label={label} disabled={sending} onPress={onPress} />;
}

const styles = StyleSheet.create({
  step: { gap: space.lg },
  centered: { alignItems: 'center' },
  // With one more button above, the two links share a row where they fit.
  links: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center' },
  waitingText: { flexShrink: 1 },
  waiting: { flexDirection: 'row', alignItems: 'center', gap: space.md },
  message: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.md,
    padding: 14,
    fontFamily: font.monoRegular,
    fontSize: type.caption.fontSize,
    lineHeight: 20,
  },
  heading: { fontFamily: font.display, fontSize: type.screenTitle.fontSize, letterSpacing: -0.8 },
  support: { fontFamily: font.body, fontSize: type.body.fontSize, lineHeight: 22.5 },
});
