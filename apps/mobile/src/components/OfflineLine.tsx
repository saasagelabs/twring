import { StyleSheet, Text, View } from 'react-native';

import { radius, space, type, usePalette } from '@/theme/tokens';

import { Icon } from './Icon';

/** A small quiet line over a list from before, while the server cannot be reached. */
export function OfflineLine({ text }: { text: string }) {
  const palette = usePalette();
  return (
    <View
      accessible
      accessibilityLiveRegion="polite"
      accessibilityLabel={text}
      style={[styles.line, { backgroundColor: palette.surface, borderColor: palette.border }]}
    >
      <Icon name="offline" size={16} color={palette.textSecondary} />
      <Text style={[type.caption, styles.text, { color: palette.textSecondary }]}>{text}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  line: {
    alignSelf: 'center',
    maxWidth: '100%',
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    borderRadius: radius.pill,
    borderWidth: 1,
    paddingVertical: space.sm,
    paddingHorizontal: space.lg,
  },
  text: { flexShrink: 1 },
});
