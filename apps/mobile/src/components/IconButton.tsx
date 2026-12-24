import { Pressable, StyleSheet } from 'react-native';

import { usePalette, radius } from '@/theme/tokens';

import { Icon, type IconName } from './Icon';

interface Props {
  icon: IconName;
  onPress: () => void;
  accessibilityLabel: string;
  active?: boolean;
  size?: number;
}

export function IconButton({
  icon,
  onPress,
  accessibilityLabel,
  active = false,
  size = 36,
}: Props) {
  const palette = usePalette();
  const slop = Math.max(0, (48 - size) / 2);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ selected: active }}
      hitSlop={slop}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        {
          width: size,
          height: size,
          // Look v2: a bare icon on the background, a teal round only when active.
          backgroundColor: active ? palette.accentTintStrong : 'transparent',
          opacity: pressed ? 0.75 : 1,
        },
      ]}
    >
      <Icon
        name={icon}
        size={size * 0.62}
        strokeWidth={1.8}
        color={active ? palette.accent : palette.iconQuiet}
      />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: {
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
