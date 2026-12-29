import { useEffect } from 'react';
import { StyleSheet, View } from 'react-native';
import Svg, { Path } from 'react-native-svg';
import Animated, {
  useAnimatedProps,
  useDerivedValue,
  useFrameCallback,
  useReducedMotion,
  useSharedValue,
} from 'react-native-reanimated';

import { ORB_START_S, orbPaths } from '@/theme/orb';

const AnimatedPath = Animated.createAnimatedComponent(Path);

/** How far the orb reaches past its own line, above and below, so it never makes a row taller. */
const OVERHANG = 5;

/**
 * The small turning globe beside "Working". Draw it only while the agent is really working. It says
 * nothing to a screen reader (the words beside it do) and stands still with reduced motion.
 */
export function WorkingOrb({ size, color }: { size: number; color: string }) {
  const still = useReducedMotion();
  const seconds = useSharedValue(ORB_START_S);
  const frame = useFrameCallback(({ timeSincePreviousFrame }) => {
    seconds.value += (timeSincePreviousFrame ?? 0) / 1000;
  }, false);
  useEffect(() => {
    frame.setActive(!still);
    return () => frame.setActive(false);
  }, [frame, still]);
  const paths = useDerivedValue(() => orbPaths(size, seconds.value), [size]);
  const track = useAnimatedProps(() => ({ d: paths.value.track }));
  const travellers = useAnimatedProps(() => ({ d: paths.value.travellers }));
  return (
    <View
      importantForAccessibility="no-hide-descendants"
      accessibilityElementsHidden
      style={styles.orb}
    >
      <Svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} accessible={false}>
        <AnimatedPath animatedProps={track} fill={color} fillOpacity={0.24} />
        <AnimatedPath animatedProps={travellers} fill={color} fillOpacity={0.9} />
      </Svg>
    </View>
  );
}

const styles = StyleSheet.create({ orb: { marginVertical: -OVERHANG } });
