import { Image, Pressable, StyleSheet, Text, View } from 'react-native';

import { font } from '@/theme/fonts';
import { cutEdge, radius, type, usePalette } from '@/theme/tokens';
import twringLogo from '../../../assets/images/twring-logo.png';
import { afterCallJobs } from '../../threads/after-call';

/**
 * Twring asked the agent to start the jobs a call left open (ADR-084). Drawn like the call card and
 * never as a bubble: neither the person nor the agent wrote it. The jobs themselves are in the call
 * card, with their state, so they are only counted here.
 */
export function FromTwringCard({
  text,
  name,
  time,
  highlighted = false,
  copied = false,
  actions,
  onAction,
  onLongPress,
}: {
  text: string;
  name: string;
  time: string;
  /** A message the chat just jumped to: tinted for a moment. */
  highlighted?: boolean;
  copied?: boolean;
  /** The long-press choices, offered to screen readers as actions too. */
  actions?: { name: string; label: string }[];
  onAction?: (name: string) => void;
  onLongPress?: () => void;
}) {
  const palette = usePalette();
  const line = `Asked ${name} to start ${afterCallJobs(text)}`;
  return (
    <View style={styles.wrap}>
      <Pressable
        accessible
        accessibilityLabel={`From Twring, ${time}: ${line}`}
        accessibilityActions={actions}
        onAccessibilityAction={(event) => onAction?.(event.nativeEvent.actionName)}
        onLongPress={onLongPress}
        style={[
          styles.card,
          {
            backgroundColor: highlighted ? palette.accentTint : palette.surface,
            borderColor: highlighted ? palette.accent : palette.border,
            boxShadow: cutEdge,
          },
        ]}
      >
        <Image source={twringLogo} style={styles.logo} resizeMode="contain" />
        <View style={styles.words}>
          <Text style={[type.rowLabel, { color: palette.textPrimary }]}>From Twring</Text>
          <Text style={[styles.line, { color: palette.textSecondary }]}>{line}</Text>
        </View>
        <Text style={[styles.time, { color: palette.textTertiary }]}>{time}</Text>
      </Pressable>
      {copied && (
        <Text
          accessibilityLiveRegion="polite"
          style={{ color: palette.accent, fontFamily: font.body }}
        >
          Copied
        </Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: 4, paddingVertical: 4 },
  card: {
    minHeight: 54,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    borderWidth: 1,
    borderRadius: radius.card,
    paddingHorizontal: 18,
    paddingVertical: 11,
  },
  // Wider than the call card's icon, on the same centre: the words of both cards line up.
  logo: { width: 30, height: 30, marginHorizontal: -5 },
  words: { flex: 1 },
  line: { ...type.support, lineHeight: 20 },
  time: {
    alignSelf: 'flex-start',
    marginTop: 1,
    fontFamily: font.body,
    fontSize: type.support.fontSize,
  },
});
