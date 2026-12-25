import { LinearGradient } from 'expo-linear-gradient';
import { useCallback, useEffect, useRef, type ComponentProps } from 'react';
import { Image, StyleSheet, View } from 'react-native';
import Animated from 'react-native-reanimated';

import { LAUNCH_LIGHT, LAUNCH_PICTURES_CAP_MS } from '@/startup/launch';
import { launchLight } from '@/theme/tokens';

import launchBase from '../../assets/images/launch-base.png';
import launchPupils from '../../assets/images/launch-pupils.png';
import launchStencil from '../../assets/images/launch-stencil.png';

type AnimatedStyle = ComponentProps<typeof Animated.View>['style'];

/**
 * Twring's face, exactly as the native splash shows it, in layers that only move and fade: the
 * drawing with its eyes shut, a band of light, the same drawing see-through on the glass (so the
 * light shows only there), and the pupils. Made by scripts/make-launch-pictures.mjs.
 */
export function LaunchPicture({
  size,
  onShown,
  light,
  pupils,
}: {
  size: number;
  /** All of it has loaded, or will not in time: the native splash can leave. Called once. */
  onShown: () => void;
  /** Moves the band of light; without it there is none. */
  light?: AnimatedStyle;
  pupils?: AnimatedStyle;
}) {
  const pictures = light === undefined ? 2 : 3;
  const ready = useRef(new Set<string>());
  const shown = useRef(false);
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
        source={launchBase}
        fadeDuration={0}
        style={[styles.layer, whole]}
        onLoadEnd={() => loaded('base')}
      />
      {light !== undefined && (
        <>
          <Animated.View
            style={[
              styles.light,
              {
                width: size * LAUNCH_LIGHT.width,
                height: size * LAUNCH_LIGHT.height,
                left: (-size * LAUNCH_LIGHT.width) / 2,
                top: (size * (1 - LAUNCH_LIGHT.height)) / 2,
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
          <Image
            source={launchStencil}
            fadeDuration={0}
            style={[styles.layer, whole]}
            onLoadEnd={() => loaded('stencil')}
          />
        </>
      )}
      <Animated.View style={[styles.pupils, pupils]}>
        <Image
          source={launchPupils}
          fadeDuration={0}
          style={styles.pupilsPicture}
          onLoadEnd={() => loaded('pupils')}
        />
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  box: { overflow: 'hidden' },
  layer: { position: 'absolute', left: 0, top: 0 },
  light: { position: 'absolute' },
  // PUPILS_BOX in the script, as shares of its 768 px picture. The pupils are at its middle, so
  // they shut in place.
  pupils: {
    position: 'absolute',
    left: `${(276 / 768) * 100}%`,
    top: `${(334 / 768) * 100}%`,
    width: `${(216 / 768) * 100}%`,
    height: `${(72 / 768) * 100}%`,
  },
  pupilsPicture: { width: '100%', height: '100%' },
});
