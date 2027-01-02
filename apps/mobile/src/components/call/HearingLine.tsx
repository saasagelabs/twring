import { useEffect } from 'react';
import { AccessibilityInfo, Pressable, StyleSheet, Text } from 'react-native';

import { font } from '@/theme/fonts';
import { type, usePalette } from '@/theme/tokens';

/** The call switched language by itself: which one, and one tap to say that is wrong. */
export function HearingLine({ language, onWrong }: { language: string; onWrong: () => void }) {
  const palette = usePalette();
  const heard = `Hearing you in ${language}.`;
  // Announced, not a live region: iPhones have none.
  useEffect(() => {
    AccessibilityInfo.announceForAccessibility(heard);
  }, [heard]);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${heard} Not right?`}
      accessibilityHint="Goes back to English"
      onPress={onWrong}
      style={({ pressed }) => [styles.line, { opacity: pressed ? 0.6 : 1 }]}
    >
      <Text style={[type.caption, styles.text, { color: palette.textSecondary }]}>
        {heard} <Text style={[styles.wrong, { color: palette.accent }]}>Not right?</Text>
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  line: { minHeight: 48, alignSelf: 'center', justifyContent: 'center' },
  text: { textAlign: 'center' },
  wrong: { fontFamily: font.interMedium },
});
