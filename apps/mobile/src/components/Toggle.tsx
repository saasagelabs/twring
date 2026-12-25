import { useEffect, useState } from 'react';
import { Animated, Easing, Pressable, StyleSheet } from 'react-native';
import { useReducedMotion } from 'react-native-reanimated';

import { glow, usePalette, radius } from '@/theme/tokens';

/** The knob rests at left 3 and slides this far when on (a transform, never a layout prop). */
export const KNOB_TRAVEL = 20;

interface Props {
  value: boolean;
  onValueChange: (value: boolean) => void;
  disabled?: boolean;
  accessibilityLabel: string;
}

/**
 * The knob slides on the native driver: the UI thread runs the whole slide, so a re-render or a
 * save finishing mid-slide cannot hold it back or make it jump (seen on Android with Reanimated).
 */
export function Toggle({ value, onValueChange, disabled, accessibilityLabel }: Props) {
  const palette = usePalette();
  const reducedMotion = useReducedMotion();
  const [position] = useState(() => new Animated.Value(value ? KNOB_TRAVEL : 0));
  useEffect(() => {
    const target = value ? KNOB_TRAVEL : 0;
    if (reducedMotion) {
      position.setValue(target);
      return undefined;
    }
    const slide = Animated.timing(position, {
      toValue: target,
      duration: 200,
      easing: Easing.out(Easing.quad),
      useNativeDriver: true,
    });
    slide.start();
    return () => slide.stop();
  }, [position, reducedMotion, value]);
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ checked: value, disabled: !!disabled }}
      disabled={disabled}
      onPress={() => onValueChange(!value)}
      hitSlop={{ top: 11, bottom: 11, left: 2, right: 2 }}
      style={[
        styles.track,
        {
          backgroundColor: value ? palette.accent : palette.toggleOff,
          boxShadow: value && !disabled ? glow.soft : undefined,
          opacity: disabled ? 0.5 : 1,
        },
      ]}
    >
      <Animated.View
        style={[
          styles.knob,
          {
            // Look v2: a white knob when off, a dark knob on the cyan track when on.
            backgroundColor: value ? palette.toggleKnobOn : palette.toggleKnobOff,
            transform: [{ translateX: position }],
          },
        ]}
      />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  track: { width: 48, height: 28, borderRadius: radius.pill, justifyContent: 'center' },
  knob: {
    position: 'absolute',
    top: 3,
    left: 3,
    width: 22,
    height: 22,
    borderRadius: radius.pill,
  },
});
