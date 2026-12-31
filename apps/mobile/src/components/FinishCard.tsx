import { StyleSheet, Text, View } from 'react-native';

import { agentChoice, FINISH_COPY, type AgentKey } from '@/agents/agent-choice';
import { radius, type, usePalette } from '@/theme/tokens';

import { AgentLogo } from './AgentLogo';
import { GhostButton } from './GhostButton';
import { PrimaryButton } from './PrimaryButton';

/** On Home while nothing is connected: the agent the person picked, and the way back to it. */
export function FinishCard({
  agent,
  line,
  onContinue,
  onAnother,
}: {
  agent: AgentKey;
  /** Whether it was given the one line to type. */
  line: boolean;
  onContinue: () => void;
  onAnother: () => void;
}) {
  const palette = usePalette();
  const choice = agentChoice(agent);
  return (
    <View
      style={[
        styles.card,
        { backgroundColor: palette.accentTint, borderColor: palette.borderAccent },
      ]}
    >
      <View style={styles.top}>
        {choice.logo !== undefined && <AgentLogo logo={choice.logo} size={44} />}
        <View style={styles.text}>
          <Text accessibilityRole="header" style={[type.headline, { color: palette.textPrimary }]}>
            {choice.finish}
          </Text>
          <Text style={[type.support, { color: palette.textSecondary }]}>
            {line ? FINISH_COPY.line : FINISH_COPY.step}
          </Text>
        </View>
      </View>
      <View style={styles.buttons}>
        <PrimaryButton label={FINISH_COPY.continue} onPress={onContinue} />
        <GhostButton raised label={FINISH_COPY.another} onPress={onAnother} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { gap: 18, borderWidth: 1, borderRadius: radius.card, padding: 18 },
  top: { flexDirection: 'row', alignItems: 'center', gap: 14 },
  text: { flex: 1, gap: 2 },
  buttons: { gap: 10 },
});
