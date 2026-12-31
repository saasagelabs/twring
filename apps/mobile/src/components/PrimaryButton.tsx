import { Pressable, StyleSheet, Text } from 'react-native';

import { font } from '@/theme/fonts';
import { glow, space, usePalette, radius, type } from '@/theme/tokens';

interface Props {
  label: string;
  onPress: () => void;
  tone?: 'accent' | 'neutral';
  disabled?: boolean;
  accessibilityHint?: string;
}

/** Flat, high-contrast primary action with a comfortably large hit area. */
export function PrimaryButton({
  label,
  onPress,
  tone = 'accent',
  disabled,
  accessibilityHint,
}: Props) {
  const palette = usePalette();
  const color = disabled
    ? palette.textMuted
    : tone === 'accent'
      ? palette.onAccent
      : palette.textPrimary;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: !!disabled }}
      accessibilityHint={accessibilityHint}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        disabled
          ? { backgroundColor: palette.surfaceRaised }
          : tone === 'accent'
            ? {
                backgroundColor: pressed ? palette.accentDim : palette.accent,
                boxShadow: glow.button,
              }
            : { backgroundColor: palette.accentTintStrong },
        { transform: [{ scale: pressed && !disabled ? 0.97 : 1 }] },
      ]}
    >
      <Text style={[styles.label, { color }]}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: {
    minHeight: 56,
    borderRadius: radius.button,
    paddingHorizontal: space.xl,
    alignItems: 'center',
    justifyContent: 'center',
  },
  label: {
    fontFamily: font.bodyEmphasis,
    fontSize: type.rowLabel.fontSize,
    textAlign: 'center',
  },
});
