import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { BackHandler, StyleSheet, Text, View } from 'react-native';

import { twringApi } from '@/api';
import { useAuth } from '@/auth';
import { startCall } from '@/call/start';
import { TwringLockup } from '@/components/Brand';
import { PrimaryButton } from '@/components/PrimaryButton';
import { ReadinessChecklist } from '@/components/ReadinessChecklist';
import { Screen } from '@/components/Screen';
import { SignatureLine } from '@/components/SignatureLine';
import { StepHeader } from '@/components/StepHeader';
import { TextButton } from '@/components/TextButton';
import { demoLine, useDemoWelcomeOn } from '@/demo/demo-line';
import type { ReadinessId, ReadinessRow } from '@/ring/readiness';
import { useReadiness } from '@/ring/use-readiness';
import { space, type, usePalette } from '@/theme/tokens';

import {
  DEMO_TARGET,
  FIRST_RUN_TOTAL,
  markDemoFromFirstRun,
  RING_STEP_COPY,
  WELCOME_COPY,
  type FirstRunPath,
} from './first-run';
import { firstRunUser, rememberOnboardingSeen } from './state';

export function WelcomePage({
  onConnect,
  onDemo,
  demoOn,
  onLater,
}: {
  onConnect: () => void;
  onDemo: () => void;
  /** False when the demo line is switched off: only "Connect my agent" is left. */
  demoOn: boolean;
  onLater: () => void;
}) {
  const palette = usePalette();
  return (
    <Screen
      footer={
        <View style={styles.footer}>
          <PrimaryButton label={WELCOME_COPY.connect} onPress={onConnect} />
          {demoOn && <TextButton label={WELCOME_COPY.demo} onPress={onDemo} />}
          {demoOn && (
            <Text style={[type.caption, styles.center, { color: palette.textTertiary }]}>
              {WELCOME_COPY.caption}
            </Text>
          )}
          <TextButton label={WELCOME_COPY.later} onPress={onLater} />
        </View>
      }
    >
      <View style={styles.welcome}>
        <TwringLockup size={20} />
        <Text accessibilityRole="header" style={[type.hero, { color: palette.textPrimary }]}>
          {WELCOME_COPY.title}
        </Text>
        <SignatureLine />
        <Text style={[type.body, { color: palette.textSecondary }]}>{WELCOME_COPY.body}</Text>
      </View>
    </Screen>
  );
}

export function RingStepPage({
  rows,
  onFix,
  onBack,
  onContinue,
}: {
  rows: ReadinessRow[];
  onFix: (id: ReadinessId) => void;
  onBack: () => void;
  onContinue: () => void;
}) {
  const palette = usePalette();
  return (
    <Screen
      back={onBack}
      footer={<PrimaryButton label={RING_STEP_COPY.continue} onPress={onContinue} />}
    >
      <StepHeader step={1} total={FIRST_RUN_TOTAL} />
      <Text accessibilityRole="header" style={[type.screenTitle, { color: palette.textPrimary }]}>
        {RING_STEP_COPY.title}
      </Text>
      <Text style={[type.body, { color: palette.textSecondary }]}>{RING_STEP_COPY.body}</Text>
      <ReadinessChecklist rows={rows} onFix={onFix} />
    </Screen>
  );
}

/** First run (spec 5.3): Welcome, then Step 1 of 3, then the demo or Connect (Step 2 of 3). */
export function FirstRun() {
  const demoOn = useDemoWelcomeOn();
  const auth = useAuth();
  const userId = firstRunUser(auth);
  // R1: the connect screens Back to `/onboarding?step=ring`, which opens straight at Step 1.
  const params = useLocalSearchParams<{ step?: string }>();
  const [path, setPath] = useState<FirstRunPath | undefined>(
    params.step === 'ring' ? 'connect' : undefined,
  );
  const readiness = useReadiness();
  useEffect(() => {
    const api = twringApi();
    if (!api) return;
    const controller = new AbortController();
    void demoLine.load(api, controller.signal);
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (path === undefined) return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      setPath(undefined);
      return true;
    });
    return () => subscription.remove();
  }, [path]);

  if (path === undefined) {
    return (
      <WelcomePage
        onConnect={() => setPath('connect')}
        onDemo={() => setPath('demo')}
        demoOn={demoOn}
        onLater={() => {
          if (userId !== undefined) rememberOnboardingSeen(userId);
          router.replace('/');
        }}
      />
    );
  }
  return (
    <RingStepPage
      rows={readiness.rows}
      onFix={(id) => void readiness.fix(id)}
      onBack={() => setPath(undefined)}
      onContinue={() => {
        if (path === 'demo') {
          markDemoFromFirstRun();
          router.replace('/');
          startCall(DEMO_TARGET);
        } else {
          router.replace({ pathname: '/connect', params: { firstRun: '1' } });
        }
      }}
    />
  );
}

const styles = StyleSheet.create({
  welcome: { gap: space.lg, paddingTop: space.xxxl },
  footer: { gap: space.sm, alignItems: 'stretch' },
  center: { textAlign: 'center' },
});
