import { router } from 'expo-router';
import { useEffect } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { useConnectFlow } from '../agents/connect-flow';
import { useAuth } from '../auth';
import { startCall } from '../call/start';
import { clearDemoFromFirstRun, FIRST_RUN_TOTAL } from '../onboarding/first-run';
import { firstRunUser, rememberOnboardingSeen } from '../onboarding/state';
import { TEST_RING_COPY, testRingNotice } from '../ring/test-ring';
import { useTestRing } from '../ring/use-test-ring';
import { space, type, usePalette } from '@/theme/tokens';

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

/** Ready, Step 3 of 3 (spec 5.3): the first real action is a call, or a test ring. */
export function ReadyStep({
  agent,
  appName,
  onBack,
}: {
  agent?: { id: string; name: string };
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
            <TextButton label={testLabel} disabled={sending} onPress={startTest} />
          )}
        </View>
      }
    >
      {flow.firstRun && <StepHeader step={3} total={FIRST_RUN_TOTAL} />}
      <View style={styles.identity}>
        {agent !== undefined && <Avatar id={agent.id} name={agent.name} size={72} online />}
        <Text accessibilityRole="header" style={[type.screenTitle, { color: palette.textPrimary }]}>
          {`${name.trim() === '' ? 'Your agent' : name.trim()} is connected`}
        </Text>
        <Text style={[type.body, { color: palette.textSecondary }]}>
          {agent !== undefined
            ? "Try: 'Call me when the tests finish.'"
            : 'It can now ring and message you.'}
        </Text>
      </View>
      <View accessibilityLiveRegion="polite">
        {notice !== undefined && <NoticeLine text={notice.text} tone={notice.tone} />}
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  identity: { alignItems: 'center', gap: space.md, paddingTop: space.xxxl },
  footer: { gap: space.sm },
});
