import { useCallback, useEffect, useState } from 'react';
import { Platform, StyleSheet, Text, View } from 'react-native';

import { LaunchPicture } from '@/components/LaunchPicture';
import { STILL_CONNECTING_AFTER_MS } from '@/hooks/slow-start';
import { appSplash } from '@/startup/app-splash';
import { SPLASH_IMAGE_WIDTH } from '@/startup/splash';
import { space, type, usePalette } from '@/theme/tokens';

const PICTURE_WIDTH = SPLASH_IMAGE_WIDTH[Platform.OS === 'ios' ? 'ios' : 'android'];

/**
 * Takes over from the native splash when a cold open waits over 3 s. It draws the same picture at
 * the same size and place on the same background, so the switch cannot be seen; the native splash is
 * handed off once the picture has loaded. After 3 s more it says it is still connecting, below the
 * picture, without moving it.
 */
export function StartupWait() {
  const palette = usePalette();
  const [still, setStill] = useState(false);
  const handOff = useCallback(() => appSplash.ready(), []);
  useEffect(() => {
    const timer = setTimeout(() => setStill(true), STILL_CONNECTING_AFTER_MS);
    return () => clearTimeout(timer);
  }, []);
  return (
    <View style={[styles.page, { backgroundColor: palette.background }]}>
      <LaunchPicture size={PICTURE_WIDTH} onShown={handOff} />
      {still && (
        <Text
          accessibilityLiveRegion="polite"
          accessibilityRole="text"
          style={[type.body, styles.line, { color: palette.textSecondary }]}
        >
          Still connecting...
        </Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  // Below the centred picture, out of the layout, so the picture stays where the splash drew it.
  line: {
    position: 'absolute',
    top: '50%',
    marginTop: PICTURE_WIDTH / 2 + space.xl,
    left: space.xl,
    right: space.xl,
    textAlign: 'center',
  },
});
