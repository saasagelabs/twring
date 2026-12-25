import { Pressable, StyleSheet, Text, View } from 'react-native';

import { Icon, type IconName } from './Icon';
import { font } from '@/theme/fonts';
import { usePalette, radius, type, glow } from '@/theme/tokens';

export function CallControl({
  icon,
  label,
  onPress,
  accessibilityLabel,
  variant = 'default',
  size = 'default',
}: {
  icon: IconName;
  label: string;
  onPress: () => void;
  accessibilityLabel: string;
  /** `accent` is a control whose menu is open. */
  variant?: 'default' | 'active' | 'danger' | 'accent';
  /** `large` is for End: the one control that must never be missed. */
  size?: 'default' | 'large';
}) {
  const palette = usePalette();
  const large = size === 'large';
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ selected: variant === 'active' }}
      onPress={onPress}
      style={styles.control}
    >
      <View
        style={[
          styles.circle,
          large && styles.circleLarge,
          {
            backgroundColor:
              variant === 'danger'
                ? palette.dangerFill
                : variant === 'active'
                  ? palette.textPrimary
                  : variant === 'accent'
                    ? palette.accent
                    : palette.accentTintStrong,
            boxShadow:
              variant === 'danger' ? glow.danger : variant === 'accent' ? glow.button : undefined,
          },
        ]}
      >
        <Icon
          name={icon}
          size={large ? 28 : 20}
          strokeWidth={1.7}
          color={
            variant === 'active'
              ? palette.background
              : variant === 'danger'
                ? palette.onDanger
                : variant === 'accent'
                  ? palette.onAccent
                  : palette.iconQuiet
          }
        />
      </View>
      <Text
        style={[
          styles.label,
          {
            color:
              variant === 'danger'
                ? palette.danger
                : variant === 'active' || variant === 'accent'
                  ? palette.textPrimary
                  : palette.textTertiary,
          },
        ]}
      >
        {label}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  control: { minWidth: 64, alignItems: 'center', gap: 6 },
  circle: {
    width: 48,
    height: 48,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  circleLarge: { width: 72, height: 72 },
  label: { fontFamily: font.interMedium, fontSize: type.microLabel.fontSize, letterSpacing: 0.2 },
});
