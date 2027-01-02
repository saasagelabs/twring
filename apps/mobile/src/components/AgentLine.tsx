import { StyleSheet, Text, useWindowDimensions, View } from 'react-native';

import { LINE_COPY, splitAddress, spokenLine, type AgentChoice } from '@/agents/agent-choice';
import { font } from '@/theme/fonts';
import { radius, space, type, usePalette } from '@/theme/tokens';

import { AgentLogo } from './AgentLogo';

/** Whose line it is; with `asks`, what to do with it. */
export function AgentLineHeader({ choice, asks }: { choice: AgentChoice; asks: boolean }) {
  const palette = usePalette();
  return (
    <View style={styles.header}>
      <View style={styles.identity}>
        {choice.logo !== undefined && <AgentLogo logo={choice.logo} size={40} />}
        <Text style={[type.headline, styles.name, { color: palette.textPrimary }]}>
          {choice.label}
        </Text>
      </View>
      {asks && (
        <>
          <Text accessibilityRole="header" style={[styles.heading, { color: palette.textPrimary }]}>
            {LINE_COPY.title}
          </Text>
          <Text style={[styles.support, { color: palette.textSecondary }]}>
            {choice.line?.where}
          </Text>
        </>
      )}
    </View>
  );
}

/** Past this text size the address takes two rows, broken before the code. */
const TWO_ROWS_FROM = 1.3;

/** The one line to type. The address shrinks to fit a narrow phone and never breaks mid-code. */
export function AgentLineCard({ address }: { address: string }) {
  const palette = usePalette();
  const { fontScale } = useWindowDimensions();
  const rows = fontScale > TWO_ROWS_FROM ? splitAddress(address) : [address];
  return (
    <View
      accessible
      accessibilityLabel={spokenLine(address)}
      style={[
        styles.card,
        { backgroundColor: palette.accentTint, borderColor: palette.borderAccent },
      ]}
    >
      <Text style={[styles.line, { color: palette.textPrimary }]}>{LINE_COPY.start}</Text>
      {rows.map((row) => (
        <Text
          key={row}
          numberOfLines={1}
          adjustsFontSizeToFit
          minimumFontScale={0.5}
          style={[styles.line, { color: palette.accent }]}
        >
          {row}
        </Text>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  header: { gap: 10 },
  identity: { flexDirection: 'row', alignItems: 'center', gap: space.md },
  name: { flexShrink: 1 },
  heading: { fontFamily: font.display, fontSize: type.screenTitle.fontSize, letterSpacing: -0.8 },
  support: { fontFamily: font.body, fontSize: type.body.fontSize, lineHeight: 22.5 },
  card: {
    gap: space.xs,
    borderWidth: 1,
    borderRadius: radius.card,
    paddingHorizontal: 18,
    paddingVertical: 20,
  },
  line: { fontFamily: font.bodyEmphasis, fontSize: type.title.fontSize, letterSpacing: -0.4 },
});
