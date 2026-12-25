import { Pressable, StyleSheet, Text } from 'react-native';

import { font } from '@/theme/fonts';
import { usePalette, radius, type } from '@/theme/tokens';

interface Props {
  label: string;
  onPress: () => void;
  tone?: 'neutral' | 'accent' | 'danger';
  disabled?: boolean;
  accessibilityHint?: string;
}

export function GhostButton({
  label,
  onPress,
  tone = 'neutral',
  disabled,
  accessibilityHint,
}: Props) {
  const palette = usePalette();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: !!disabled }}
      accessibilityHint={accessibilityHint}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        {
          // A solid fill with one fine edge; the accent second button sits on the teal tint.
          backgroundColor: tone === 'accent' ? palette.accentTintStrong : palette.surface,
          borderColor: tone === 'accent' ? palette.borderAccent : palette.border,
          opacity: disabled ? 0.5 : pressed ? 0.8 : 1,
        },
      ]}
    >
      <Text
        style={[
          styles.label,
          {
            color:
              tone === 'danger'
                ? palette.danger
                : tone === 'accent'
                  ? palette.accent
                  : palette.textPrimary,
          },
        ]}
      >
        {label}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: {
    minHeight: 50,
    borderRadius: radius.button,
    borderWidth: 1,
    paddingHorizontal: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },
  label: { fontFamily: font.bodyEmphasis, fontSize: type.rowLabel.fontSize },
});
