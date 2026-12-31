import { useRef, useState } from 'react';
import { Linking, Pressable, StyleSheet, Text, View } from 'react-native';

import {
  AGENT_CHOICES,
  PICKER_COPY,
  WHERE_COPY,
  type AgentChoice,
  type AgentKey,
} from '@/agents/agent-choice';
import { ConnectStepHeader, useConnectFlow } from '@/agents/connect-flow';
import { demoExhausted, demoOff, useDemoLine } from '@/demo/demo-line';
import { font } from '@/theme/fonts';
import { radius, space, type, usePalette } from '@/theme/tokens';

import { AgentLogo } from './AgentLogo';
import { Icon } from './Icon';
import { NoticeLine } from './NoticeLine';
import { Screen } from './Screen';
import { TextButton } from './TextButton';

/** One tap goes on: a card with the agent's logo, its name and an arrow. */
function PickRow({
  label,
  detail,
  logo,
  onPress,
}: Pick<AgentChoice, 'label' | 'detail' | 'logo'> & { onPress: () => void }) {
  const palette = usePalette();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={detail === undefined ? label : `${label}. ${detail}`}
      onPress={onPress}
      style={({ pressed }) => [
        styles.row,
        {
          backgroundColor: palette.surface,
          borderColor: palette.border,
          opacity: pressed ? 0.8 : 1,
        },
      ]}
    >
      {logo !== undefined && <AgentLogo logo={logo} size={36} />}
      <View style={styles.text}>
        <Text style={[type.rowTitle, { color: palette.textPrimary }]}>{label}</Text>
        {detail !== undefined && (
          <Text style={[type.caption, { color: palette.textSecondary }]}>{detail}</Text>
        )}
      </View>
      <Icon name="chev" size={20} color={palette.textTertiary} />
    </Pressable>
  );
}

function Heading({ children }: { children: string }) {
  const palette = usePalette();
  return (
    <Text accessibilityRole="header" style={[styles.heading, { color: palette.textPrimary }]}>
      {children}
    </Text>
  );
}

/** "Which agent do you use?": the first screen of Connect. */
export function AgentPicker({
  onChoose,
  onGuide,
  onBack,
}: {
  onChoose: (agent: AgentKey) => void;
  /** Calls the Twring guide, for someone with no agent yet. */
  onGuide: () => void;
  onBack?: () => void;
}) {
  const palette = usePalette();
  const [failed, setFailed] = useState(false);
  const leaving = useRef(false);
  // The guide when it is on and has calls left; else the page about agents. A call is never a
  // surprise: only a known answer starts one, and the words under the link say so.
  const guide = useDemoLine();
  const callsGuide = guide !== 'unknown' && !demoOff(guide) && !demoExhausted(guide);

  function noAgent() {
    if (leaving.current) return;
    leaving.current = true;
    if (callsGuide) {
      onGuide();
      return;
    }
    setFailed(false);
    void Linking.openURL(PICKER_COPY.noneUrl)
      .catch(() => setFailed(true))
      .finally(() => {
        leaving.current = false;
      });
  }

  return (
    <Screen back={onBack ?? true}>
      <ConnectStepHeader />
      <Heading>{PICKER_COPY.title}</Heading>
      <View style={styles.rows}>
        {AGENT_CHOICES.map((choice) => (
          <PickRow
            key={choice.key}
            label={choice.label}
            detail={choice.detail}
            logo={choice.logo}
            onPress={() => onChoose(choice.key)}
          />
        ))}
      </View>
      <View style={styles.centered}>
        <TextButton label={PICKER_COPY.none} onPress={noAgent} />
        {callsGuide && (
          <Text style={[type.support, { color: palette.textSecondary }]}>
            {PICKER_COPY.noneCalls}
          </Text>
        )}
      </View>
      {failed && <NoticeLine text={PICKER_COPY.noneFailed} tone="warning" />}
    </Screen>
  );
}

/** "Another agent": on a computer, or at a web address (ADR-023). */
export function WhereItRuns({ onChoose }: { onChoose: (where: 'computer' | 'online') => void }) {
  const flow = useConnectFlow();
  return (
    <Screen back={flow.back ?? true}>
      <ConnectStepHeader />
      <Heading>{WHERE_COPY.title}</Heading>
      <View style={styles.rows}>
        <PickRow label={WHERE_COPY.computer} onPress={() => onChoose('computer')} />
        <PickRow label={WHERE_COPY.online} onPress={() => onChoose('online')} />
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  heading: { fontFamily: font.display, fontSize: type.screenTitle.fontSize, letterSpacing: -0.8 },
  rows: { gap: 10 },
  row: {
    minHeight: 64,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    borderRadius: radius.card,
    borderWidth: 1,
    paddingHorizontal: space.lg,
    paddingVertical: space.md,
  },
  text: { flex: 1, gap: 2 },
  centered: { alignItems: 'center' },
});
