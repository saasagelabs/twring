import { router } from 'expo-router';
import { useEffect } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { useConnectFlow } from '../agents/connect-flow';
import { connectPick } from '../agents/connect-pick';
import { useAuth } from '../auth';
import { startCall } from '../call/start';
import { clearDemoFromFirstRun, FIRST_RUN_TOTAL } from '../onboarding/first-run';
import { firstRunUser, rememberOnboardingSeen } from '../onboarding/state';
import { TEST_RING_COPY, testRingNotice } from '../ring/test-ring';
import { useTestRing } from '../ring/use-test-ring';
import { glow, radius, space, type, usePalette } from '@/theme/tokens';

import { AgentLogo } from './AgentLogo';
import { Avatar } from './Avatar';
import { NoticeLine } from './NoticeLine';
import { PrimaryButton } from './PrimaryButton';
import { Screen } from './Screen';
import { StepHeader } from './StepHeader';
import { TextButton } from './TextButton';

export function readyActions(input: { callable: boolean }): {
  primary: 'call' | 'test';
  quiet: ('test' | 'done')[];
} {
  return input.callable
    ? { primary: 'call', quiet: ['test', 'done'] }
    : { primary: 'test', quiet: ['done'] };
}

/** Something to say first: it always has an answer, whatever the agent is. */
export const FIRST_QUESTION = '"What can you do for me right now?"';

/** Ready, Step 3 of 3 (spec 5.3): the first real action is a call, or a test ring. */
export function ReadyStep({
  agent,
  logo,
  appName,
  onBack,
}: {
  agent?: { id: string; name: string };
  /** The agent's own logo, when Twring knows it; its letter otherwise. */
  logo?: number;
  appName?: string;
  /** What Android's Back and the back swipe do; leaving, unless given. */
  onBack?: () => void;
}) {
  const palette = usePalette();
  const flow = useConnectFlow();
  const userId = firstRunUser(useAuth());
  const ring = useTestRing();
  const actions = readyActions({ callable: agent !== undefined });
  const name = agent?.name ?? appName ?? 'Your agent';

  useEffect(() => {
    // Reaching Ready finishes first run for this account (never set on a permission denial).
    if (flow.firstRun && userId !== undefined) rememberOnboardingSeen(userId);
    clearDemoFromFirstRun();
    // Nothing is left to finish.
    void connectPick.forget();
  }, [flow.firstRun, userId]);

  const sending = ring.state.kind === 'sending';
  const testLabel = sending ? TEST_RING_COPY.sending : TEST_RING_COPY.button;
  const call = () => {
    if (agent === undefined) return;
    router.replace({ pathname: '/agents/[id]', params: { id: agent.id } });
    startCall({ agentId: agent.id, name: agent.name });
  };
  const startTest = () => ring.start();
  const done = () => router.replace('/');
  const notice = testRingNotice(ring.state);

  return (
    <Screen
      back={onBack ?? true}
      backButton={false}
      headerRight={<TextButton label="Done" onPress={done} />}
      footer={
        <View style={styles.footer}>
          {actions.primary === 'call' ? (
            <PrimaryButton label="Call it now" onPress={call} />
          ) : (
            <PrimaryButton label={testLabel} disabled={sending} onPress={startTest} />
          )}
          {actions.quiet.includes('test') && (
            <View style={styles.quiet}>
              <TextButton label={testLabel} disabled={sending} onPress={startTest} />
            </View>
          )}
        </View>
      }
    >
      {flow.firstRun && <StepHeader step={3} total={FIRST_RUN_TOTAL} />}
      <View style={styles.identity}>
        {agent !== undefined &&
          (logo === undefined ? (
            <Avatar id={agent.id} name={agent.name} size={72} online />
          ) : (
            <View style={[styles.logo, { borderColor: palette.accent }]}>
              <AgentLogo logo={logo} size={104} />
            </View>
          ))}
        <Text
          accessibilityRole="header"
          style={[type.screenTitle, styles.center, { color: palette.textPrimary }]}
        >
          {`${name.trim() === '' ? 'Your agent' : name.trim()} is connected`}
        </Text>
        {agent === undefined && (
          <Text style={[type.body, styles.center, { color: palette.textSecondary }]}>
            It can now ring and message you.
          </Text>
        )}
      </View>
      {agent !== undefined && (
        <View
          accessible
          style={[styles.card, { backgroundColor: palette.surface, borderColor: palette.border }]}
        >
          <Text style={[type.support, { color: palette.textSecondary }]}>Call it and ask:</Text>
          <Text style={[type.headline, { color: palette.textPrimary }]}>{FIRST_QUESTION}</Text>
        </View>
      )}
      <View accessibilityLiveRegion="polite">
        {notice !== undefined && <NoticeLine text={notice.text} tone={notice.tone} />}
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  identity: { alignItems: 'center', gap: space.md, paddingTop: space.xxxl },
  center: { textAlign: 'center' },
  logo: { borderWidth: 2, borderRadius: 34, padding: 6, boxShadow: glow.card },
  card: { gap: space.sm, borderWidth: 1, borderRadius: radius.card, padding: 18 },
  footer: { gap: space.sm },
  quiet: { alignItems: 'center' },
});
