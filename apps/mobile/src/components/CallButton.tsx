import { Pressable, StyleSheet } from 'react-native';

import { warmCall } from '@/call/warmup';
import { glow, usePalette } from '@/theme/tokens';

import { Icon } from './Icon';

interface Props {
  name: string;
  onPress: () => void;
  /** The agent is offline: the button stays visible but greyed out. */
  disabled?: boolean;
  variant?: 'outline' | 'fill';
}

/** The round Call control beside an agent: one look in lists, headers and history. */
export function CallButton({ name, onPress, disabled = false, variant = 'outline' }: Props) {
  const palette = usePalette();
  const fill = variant === 'fill' && !disabled;
  // The main one glows; the quiet one sits on the teal tint with a thin cyan edge.
  const background = fill
    ? palette.accent
    : disabled
      ? palette.surfaceRaised
      : palette.accentTintStrong;
  const iconColor = disabled ? palette.textMuted : fill ? palette.onAccent : palette.accent;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={disabled ? `Call ${name}, offline` : `Call ${name}`}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      onPressIn={disabled ? undefined : warmCall}
      style={({ pressed }) => [
        styles.button,
        {
          backgroundColor: background,
          borderColor: fill || disabled ? 'transparent' : palette.borderAccent,
          boxShadow: fill ? glow.button : undefined,
          opacity: pressed ? 0.7 : 1,
        },
      ]}
    >
      <Icon name="phone" size={22} color={iconColor} />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: {
    width: 48,
    height: 48,
    borderRadius: 24,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
