import { Pressable, StyleSheet } from 'react-native';

import { usePalette } from '@/theme/tokens';

import { Icon } from './Icon';

interface Props {
  /** The agent that is offline. */
  name: string;
  onPress: () => void;
}

/** The "?" beside an offline agent: opens what to check, the same round as the Call button. */
export function HelpButton({ name, onPress }: Props) {
  const palette = usePalette();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Help: ${name} is offline`}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        { backgroundColor: palette.surfaceRaised, opacity: pressed ? 0.7 : 1 },
      ]}
    >
      <Icon name="help" size={23} strokeWidth={1.8} color={palette.textSecondary} />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: {
    width: 48,
    height: 48,
    borderRadius: 24,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
