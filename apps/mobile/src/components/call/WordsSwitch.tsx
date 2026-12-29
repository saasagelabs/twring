import { Pressable, StyleSheet } from 'react-native';

import { Icon } from '@/components/Icon';
import { callPalette as palette } from '@/theme/tokens';

/** Shows or hides the words on the live call. Sits opposite Back, out of the way of the controls. */
export function WordsSwitch({ on, onToggle }: { on: boolean; onToggle: () => void }) {
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityLabel="Words on screen"
      accessibilityState={{ checked: on }}
      onPress={onToggle}
      hitSlop={4}
      style={({ pressed }) => [styles.button, pressed && styles.pressed]}
    >
      <Icon
        name={on ? 'words' : 'wordsOff'}
        size={24}
        color={on ? palette.textPrimary : palette.textTertiary}
      />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: { width: 48, height: 48, alignItems: 'flex-end', justifyContent: 'center' },
  pressed: { opacity: 0.6 },
});
