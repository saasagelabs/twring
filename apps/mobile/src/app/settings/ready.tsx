import { StyleSheet, Text } from 'react-native';

import { ReadinessChecklist } from '@/components/ReadinessChecklist';
import { Screen } from '@/components/Screen';
import { readyToRingValue } from '@/ring/readiness';
import { useReadiness } from '@/ring/use-readiness';
import { space, type, usePalette } from '@/theme/tokens';

/**
 * Settings, Ready to ring: the same checklist as first run, so what to allow is told one way. It
 * re-reads when the person comes back from system settings.
 */
export default function ReadyToRingScreen() {
  const palette = usePalette();
  const readiness = useReadiness();
  return (
    <Screen back title="Ready to ring">
      {readiness.read && (
        <Text style={[type.body, styles.status, { color: palette.textSecondary }]}>
          {readyToRingValue(readiness.rows)}
        </Text>
      )}
      <ReadinessChecklist rows={readiness.rows} onFix={(id) => void readiness.fix(id)} />
    </Screen>
  );
}

const styles = StyleSheet.create({
  status: { paddingBottom: space.sm },
});
