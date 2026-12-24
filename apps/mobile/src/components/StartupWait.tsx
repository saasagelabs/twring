import { useEffect, useState } from 'react';
import { Image, StyleSheet, Text, View } from 'react-native';

import { STILL_CONNECTING_AFTER_MS } from '@/hooks/slow-start';
import { appSplash } from '@/startup/app-splash';
import { SPLASH_IMAGE_WIDTH } from '@/startup/splash';
import { space, type, usePalette } from '@/theme/tokens';

import splashIcon from '../../assets/images/splash-icon.png';

/**
 * Takes over from the native splash when a cold open waits over 3 s. It draws the same picture (the
 * launch's first point of light, see LaunchCover) at the same size and place on the same
 * background, so the switch cannot be seen; the native splash is
 * handed off once the logo has loaded. After 3 s more it says it is still connecting, below the
 * logo, without moving it.
 */
export function StartupWait() {
  const palette = usePalette();
  const [still, setStill] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setStill(true), STILL_CONNECTING_AFTER_MS);
    return () => clearTimeout(timer);
  }, []);
  return (
    <View style={[styles.page, { backgroundColor: palette.background }]}>
      <Image
        accessibilityLabel="Twring"
        accessibilityRole="image"
        fadeDuration={0}
        source={splashIcon}
        style={styles.logo}
        onLoad={() => appSplash.ready()}
        onError={() => appSplash.ready()}
      />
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
  logo: { width: SPLASH_IMAGE_WIDTH, height: SPLASH_IMAGE_WIDTH },
  // Below the centred logo, out of the layout, so the logo stays where the splash drew it.
  line: {
    position: 'absolute',
    top: '50%',
    marginTop: SPLASH_IMAGE_WIDTH / 2 + space.xl,
    left: space.xl,
    right: space.xl,
    textAlign: 'center',
  },
});
