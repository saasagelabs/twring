import { Pressable, StyleSheet, Text, View } from 'react-native';

import { font } from '@/theme/fonts';
import { glow, radius, space, type, usePalette } from '@/theme/tokens';

import { Icon } from './Icon';

export function CallPill({
  onPress,
  accessibilityLabel,
  disabled = false,
  wide = false,
}: {
  onPress: () => void;
  accessibilityLabel: string;
  disabled?: boolean;
  /** Look v2 agent details: the full-width cyan Call button under the name. */
  wide?: boolean;
}) {
  const palette = usePalette();
  if (wide) {
    const ink = disabled ? palette.textMuted : palette.onAccent;
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        accessibilityState={{ disabled }}
        disabled={disabled}
        onPress={onPress}
        style={({ pressed }) => [
          styles.wide,
          {
            backgroundColor: disabled
              ? palette.surfaceRaised
              : pressed
                ? palette.accentDim
                : palette.accent,
            boxShadow: disabled ? undefined : glow.button,
          },
        ]}
      >
        <Icon name="phone" size={20} color={ink} strokeWidth={1.8} />
        <Text style={[styles.wideLabel, { color: ink }]}>{'Call'}</Text>
      </Pressable>
    );
  }
  const color = disabled ? palette.textMuted : palette.accent;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={styles.hitArea}
    >
      <View
        style={[
          styles.pill,
          {
            backgroundColor: disabled ? palette.surface : palette.accentTintStrong,
            boxShadow: disabled ? undefined : glow.accentFaint,
          },
        ]}
      >
        <Icon name="phone" size={13} color={color} strokeWidth={1.8} />
        <Text style={[styles.label, { color }]}>{'Call'}</Text>
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  hitArea: { minHeight: 48, minWidth: 48, justifyContent: 'center', alignItems: 'center' },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderRadius: 999,
  },
  label: { fontFamily: font.bodyEmphasis, fontSize: type.caption.fontSize },
  wide: {
    minHeight: 54,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space.md,
    paddingHorizontal: space.xl,
    paddingVertical: space.sm,
    borderRadius: radius.button,
  },
  wideLabel: { fontFamily: font.bodyEmphasis, fontSize: type.headline.fontSize },
});
