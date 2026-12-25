import { LinearGradient } from 'expo-linear-gradient';
import { useCallback, useEffect, useRef, useState, type ComponentProps } from 'react';
import { Image, StyleSheet, View } from 'react-native';
import Animated from 'react-native-reanimated';

import { LAUNCH_LIGHT, LAUNCH_PICTURES_CAP_MS } from '@/startup/launch';
import { launchLight } from '@/theme/tokens';

import launchStencil from '../../assets/images/launch-stencil.png';
import splashIcon from '../../assets/images/splash-icon.png';

/** STENCIL in the script, as shares of its 768 px picture. */
const STENCIL_TOP = 160 / 768;
const STENCIL_HEIGHT = 448 / 768;
/** The light stops this far inside the stencil, so none shows along the stencil's soft edge. */
const LIGHT_INSET = 2;

type AnimatedStyle = ComponentProps<typeof Animated.View>['style'];

/**
 * Twring's logo, exactly as the native splash shows it. For the light, a band moves over it under
 * the same picture see-through on the glass, so it shows only there. Made by
 * scripts/make-logo-pictures.mjs.
 */
export function LaunchPicture({
  size,
  onShown,
  light,
}: {
  size: number;
  /** All of it has loaded, or will not in time: the native splash can leave. Called once. */
  onShown: () => void;
  /** Moves the band of light; without it there is none. */
  light?: AnimatedStyle;
}) {
  const pictures = light === undefined ? 1 : 2;
  const ready = useRef(new Set<string>());
  const shown = useRef(false);
  // Without its stencil the light would be a bare bar over the logo.
  const [masked, setMasked] = useState(false);
  const show = useCallback(() => {
    if (shown.current) return;
    shown.current = true;
    onShown();
  }, [onShown]);
  useEffect(() => {
    const timer = setTimeout(show, LAUNCH_PICTURES_CAP_MS);
    return () => clearTimeout(timer);
  }, [show]);
  // By name, as a picture may report twice. Android says nothing for one that failed: the cap
  // above covers it.
  const loaded = (picture: string) => {
    ready.current.add(picture);
    if (ready.current.size === pictures) show();
  };
  const whole = { width: size, height: size };

  return (
    <View
      accessible
      accessibilityRole="image"
      accessibilityLabel="Twring"
      style={[styles.box, whole]}
    >
      <Image
        source={splashIcon}
        fadeDuration={0}
        style={[styles.layer, whole]}
        onLoadEnd={() => loaded('splash')}
      />
      {light !== undefined && (
        <View style={styles.band}>
          <View style={[styles.window, { opacity: masked ? 1 : 0 }]}>
            <Animated.View
              style={[
                styles.light,
                {
                  width: size * LAUNCH_LIGHT.width,
                  height: size * LAUNCH_LIGHT.height,
                  left: (-size * LAUNCH_LIGHT.width) / 2 - LIGHT_INSET,
                  top: size * ((1 - LAUNCH_LIGHT.height) / 2 - STENCIL_TOP) - LIGHT_INSET,
                },
                light,
              ]}
            >
              <LinearGradient
                colors={launchLight}
                locations={[0, 0.35, 0.65, 1]}
                start={{ x: 0, y: 0.5 }}
                end={{ x: 1, y: 0.5 }}
                style={StyleSheet.absoluteFill}
              />
            </Animated.View>
          </View>
          <Image
            source={launchStencil}
            fadeDuration={0}
            style={styles.stencil}
            onLoad={() => setMasked(true)}
            onLoadEnd={() => loaded('stencil')}
          />
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  box: { overflow: 'hidden' },
  layer: { position: 'absolute', left: 0, top: 0 },
  light: { position: 'absolute' },
  band: {
    position: 'absolute',
    left: 0,
    right: 0,
    top: `${STENCIL_TOP * 100}%`,
    height: `${STENCIL_HEIGHT * 100}%`,
  },
  window: {
    position: 'absolute',
    top: LIGHT_INSET,
    right: LIGHT_INSET,
    bottom: LIGHT_INSET,
    left: LIGHT_INSET,
    overflow: 'hidden',
  },
  stencil: { width: '100%', height: '100%' },
});
