import { DEMO_AGENT_ID } from '@twring/contracts';
import { useEffect, useState } from 'react';
import { Image, StyleSheet, Text, View } from 'react-native';
import Animated, {
  cancelAnimation,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withDelay,
  withRepeat,
  withTiming,
} from 'react-native-reanimated';

import { avatarInitial } from '@/theme/call-visuals';
import { cachedAgentAvatar } from '@/agents/avatar-cache';
import { twringApi } from '@/api';
import { avatarColours } from '@/theme/avatar-colour';
import { font } from '@/theme/fonts';
import { usePalette, glow, callPalette } from '@/theme/tokens';

import twringGuide from '../../assets/images/twring-guide.png';

function PulseRing({
  size,
  delay,
  reducedMotion,
}: {
  size: number;
  delay: number;
  reducedMotion: boolean;
}) {
  const progress = useSharedValue(0);
  useEffect(() => {
    if (reducedMotion) {
      cancelAnimation(progress);
      progress.value = 0;
    } else {
      progress.value = withDelay(delay, withRepeat(withTiming(1, { duration: 1800 }), -1));
    }
    return () => cancelAnimation(progress);
  }, [delay, progress, reducedMotion]);
  const motion = useAnimatedStyle(() => ({
    opacity: reducedMotion ? 0.55 : 0.7 * (1 - progress.value),
    transform: [{ scale: reducedMotion ? (delay ? 1.2 : 1) : 1 + progress.value * 0.4 }],
  }));
  return (
    <Animated.View
      style={[
        styles.ring,
        { width: size + 16, height: size + 16, borderRadius: (size + 16) / 2 },
        motion,
      ]}
    />
  );
}

/** The agent's photo, or its letter on its own colours (the Twring guide wears the logo), with an optional presence indicator. Decorative: the name is always nearby. */
export function Avatar({
  id,
  name,
  avatarVersion,
  size = 52,
  online,
  ringing = false,
}: {
  id: string;
  name: string;
  avatarVersion?: number;
  size?: number;
  online?: boolean;
  ringing?: boolean;
}) {
  const palette = usePalette();
  const [photo, setPhoto] = useState<{ version: number; uri: string } | undefined>();
  useEffect(() => {
    let active = true;
    const api = twringApi();
    if (avatarVersion === undefined || api === undefined) return;
    void cachedAgentAvatar(api, id, avatarVersion).then(
      (uri) => {
        if (active) setPhoto({ version: avatarVersion, uri });
      },
      () => {
        if (active) setPhoto(undefined);
      },
    );
    return () => {
      active = false;
    };
  }, [avatarVersion, id]);
  const reducedMotion = useReducedMotion();
  const colours = avatarColours(id);
  const guide = id === DEMO_AGENT_ID;
  // The guide's black disc needs an edge on the black page.
  const ring = online ? 2 : guide ? 1 : 0;
  const inside = size - 2 * ring;
  const dotSize = Math.max(8, size * 0.2);
  return (
    <View
      importantForAccessibility="no-hide-descendants"
      accessibilityElementsHidden
      style={{ width: size, height: size }}
    >
      {ringing && <PulseRing size={size} delay={0} reducedMotion={reducedMotion} />}
      {ringing && <PulseRing size={size} delay={900} reducedMotion={reducedMotion} />}
      <View
        style={[
          styles.avatar,
          {
            width: size,
            height: size,
            borderRadius: size / 2,
            backgroundColor: guide ? palette.background : colours.fill,
            borderColor: online ? palette.accent : palette.border,
            borderWidth: ring,
            boxShadow: online ? glow.online : undefined,
          },
        ]}
      >
        {photo !== undefined && photo.version === avatarVersion ? (
          <Image
            source={{ uri: photo.uri }}
            style={{ width: size, height: size, borderRadius: size / 2 }}
            onError={() => setPhoto(undefined)}
          />
        ) : guide ? (
          <Image
            source={twringGuide}
            fadeDuration={0}
            style={{ width: inside, height: inside, borderRadius: inside / 2 }}
          />
        ) : (
          <Text
            allowFontScaling={false}
            style={{ fontFamily: font.title, color: colours.letter, fontSize: size * 0.42 }}
          >
            {avatarInitial(name)}
          </Text>
        )}
      </View>
      {online !== undefined && !ringing && (
        <View
          style={[
            styles.dot,
            {
              width: dotSize,
              height: dotSize,
              borderRadius: dotSize / 2,
              right: size * 0.02,
              bottom: size * 0.02,
              backgroundColor: online ? palette.accent : palette.dotOffline,
              boxShadow: online ? `0 0 8px ${palette.accent}` : undefined,
            },
          ]}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  avatar: { alignItems: 'center', justifyContent: 'center' },
  ring: {
    position: 'absolute',
    top: -8,
    left: -8,
    borderWidth: 2,
    borderColor: callPalette.ringOutline,
  },
  dot: {
    position: 'absolute',
    borderWidth: 2,
    borderColor: callPalette.background,
  },
});
