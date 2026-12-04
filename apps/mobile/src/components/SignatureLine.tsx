import { useEffect } from 'react';
import { StyleSheet, View } from 'react-native';
import Animated, {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';

import { radius, usePalette } from '@/theme/tokens';

/** The cyan line from the logo, drawn in once (spec 5.3). Still and full with reduced motion. */
export function SignatureLine({ width = 120 }: { width?: number }) {
  const palette = usePalette();
  const reduceMotion = useReducedMotion();
  const progress = useSharedValue(reduceMotion ? 1 : 0);
  useEffect(() => {
    if (!reduceMotion) progress.value = withTiming(1, { duration: 700 });
  }, [progress, reduceMotion]);
  const drawn = useAnimatedStyle(() => ({ width: width * progress.value }));
  return (
    <View accessible={false} importantForAccessibility="no" style={[styles.track, { width }]}>
      <Animated.View style={[styles.line, { backgroundColor: palette.accent }, drawn]} />
    </View>
  );
}

const styles = StyleSheet.create({
  track: { height: 3 },
  line: { height: 3, borderRadius: radius.pill },
});
