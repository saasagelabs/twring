import { Pressable, StyleSheet, Text } from 'react-native';

import { font } from '@/theme/fonts';
import { usePalette, radius, space, type } from '@/theme/tokens';

interface Props {
  label: string;
  onPress: () => void;
  tone?: 'neutral' | 'accent' | 'danger';
  disabled?: boolean;
  accessibilityHint?: string;
  /** On a card, which is the colour of a button: a raised fill, and room for two in a row. */
  raised?: boolean;
}

export function GhostButton({
  label,
  onPress,
  tone = 'neutral',
  disabled,
  accessibilityHint,
  raised = false,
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
        raised && styles.raised,
        {
          // A solid fill with one fine edge; the accent second button sits on the teal tint.
          backgroundColor:
            tone === 'accent'
              ? palette.accentTintStrong
              : raised
                ? palette.surfaceRaised
                : palette.surface,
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
  raised: { paddingHorizontal: space.sm },
  label: {
    fontFamily: font.bodyEmphasis,
    fontSize: type.rowLabel.fontSize,
    textAlign: 'center',
  },
});
