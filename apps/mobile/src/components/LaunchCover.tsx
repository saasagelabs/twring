import { useEffect, useState } from 'react';
import { StyleSheet, Text, View, type LayoutChangeEvent } from 'react-native';
import Animated, {
  Easing,
  useAnimatedProps,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import Svg, { Circle, Defs, Path, RadialGradient, Stop } from 'react-native-svg';

import { TwringWordmark } from '@/components/Brand';
import {
  LAUNCH_DONE_MS,
  LAUNCH_FADE_MS,
  LAUNCH_GEOMETRY,
  LAUNCH_PATH,
  LAUNCH_PATH_LENGTH,
  LAUNCH_STILL_MS,
  LAUNCH_STROKE,
  LAUNCH_TIP,
  LAUNCH_VIEWBOX,
  launchCoverLifts,
  launchFrame,
  launchShowsStillConnecting,
  type LaunchMode,
} from '@/startup/launch';
import { space, type, usePalette } from '@/theme/tokens';

const AnimatedCircle = Animated.createAnimatedComponent(Circle);
const AnimatedPath = Animated.createAnimatedComponent(Path);

/** Path units around the mark for the wide glow strokes. */
const PAD = 6;
const UNIT = LAUNCH_GEOMETRY.markWidth / LAUNCH_VIEWBOX.width;
const MARK_BOX = {
  width: (LAUNCH_VIEWBOX.width + PAD * 2) * UNIT,
  height: (LAUNCH_VIEWBOX.height + PAD * 2) * UNIT,
};
/** Soft glow copies under the stroke, without a blur filter, so every frame stays cheap. */
const GLOW_STROKES = [
  { widen: 3.2, opacity: 0.12 },
  { widen: 2, opacity: 0.25 },
] as const;
const WORDMARK_LINE = Math.round(LAUNCH_GEOMETRY.wordmarkSize * 1.25);

/**
 * The launch (spec 9), drawn over the app while it loads. It starts on the native splash's first
 * point of light, at the same size and place, then hands the native splash off. The app mounts and
 * loads under it as before; the cover lifts once the logo is done and the app is ready, and at once
 * when a ring screen is waiting. A slow app keeps the finished logo with "Still connecting...".
 */
export function LaunchCover({
  mode,
  appReady,
  slow,
  ringQueued,
  onLaidOut,
  onDone,
}: {
  mode: Exclude<LaunchMode, 'skip'>;
  appReady: boolean;
  slow: boolean;
  /** Read while the cover is up: a ring or notification screen waiting to open. */
  ringQueued: () => boolean;
  /** The cover is drawn: the native splash can leave. */
  onLaidOut: () => void;
  onDone: () => void;
}) {
  const palette = usePalette();
  const [size, setSize] = useState<{ width: number; height: number } | undefined>(undefined);
  const [logoDone, setLogoDone] = useState(false);
  const [ring, setRing] = useState(false);
  const clock = useSharedValue(mode === 'still' ? LAUNCH_DONE_MS : 0);
  const cover = useSharedValue(1);

  // Starts once drawn, so the first frame is the native splash's point of light.
  const started = size !== undefined;
  useEffect(() => {
    if (!started) return;
    const still = mode === 'still';
    if (!still) {
      clock.value = withTiming(LAUNCH_DONE_MS, { duration: LAUNCH_DONE_MS, easing: Easing.linear });
    }
    const timer = setTimeout(() => setLogoDone(true), still ? LAUNCH_STILL_MS : LAUNCH_DONE_MS);
    return () => clearTimeout(timer);
  }, [started, mode, clock]);

  // A ring screen queued while the cover is up must open at once.
  useEffect(() => {
    if (ring) return;
    const poll = setInterval(() => {
      if (ringQueued()) setRing(true);
    }, 100);
    return () => clearInterval(poll);
  }, [ring, ringQueued]);

  const lifts = launchCoverLifts({ logoDone, appReady, ringQueued: ring });
  useEffect(() => {
    if (!lifts) return;
    const fade = ring || mode === 'still' ? 0 : LAUNCH_FADE_MS;
    cover.value = withTiming(0, { duration: fade });
    const timer = setTimeout(onDone, fade);
    return () => clearTimeout(timer);
  }, [lifts, ring, mode, cover, onDone]);

  const coverStyle = useAnimatedStyle(() => ({ opacity: cover.value }));
  const markStyle = useAnimatedStyle(() => {
    const { settle } = launchFrame(clock.value);
    return {
      transform: [
        { translateY: -LAUNCH_GEOMETRY.settledRise * settle },
        { scale: 1 - (1 - LAUNCH_GEOMETRY.settledScale) * settle },
      ],
    };
  });
  const wordmarkStyle = useAnimatedStyle(() => ({ opacity: launchFrame(clock.value).wordmark }));
  const glowProps = useAnimatedProps(() => ({ opacity: launchFrame(clock.value).glow }));
  const ringProps = useAnimatedProps(() => {
    const frame = launchFrame(clock.value);
    return { r: frame.ringRadius, strokeOpacity: frame.ringOpacity };
  });
  const strokeProps = useAnimatedProps(() => ({
    strokeDashoffset: LAUNCH_PATH_LENGTH * (1 - launchFrame(clock.value).drawn),
  }));
  const tipProps = useAnimatedProps(() => {
    const frame = launchFrame(clock.value);
    return {
      strokeDashoffset: LAUNCH_TIP - LAUNCH_PATH_LENGTH * frame.drawn,
      strokeOpacity: frame.tip,
    };
  });

  const onLayout = (event: LayoutChangeEvent) => {
    const { width, height } = event.nativeEvent.layout;
    if (size === undefined) setSize({ width, height });
  };

  const cx = (size?.width ?? 0) / 2;
  const cy = (size?.height ?? 0) / 2;
  const settledY = cy - LAUNCH_GEOMETRY.settledRise;
  const wordmarkTop = settledY + LAUNCH_GEOMETRY.wordmarkBelow - WORDMARK_LINE / 2;
  const still = launchShowsStillConnecting({ logoDone, slow });
  const dash = [LAUNCH_PATH_LENGTH, LAUNCH_PATH_LENGTH];
  const viewBox = `${LAUNCH_VIEWBOX.x - PAD} ${LAUNCH_VIEWBOX.y - PAD} ${LAUNCH_VIEWBOX.width + PAD * 2} ${LAUNCH_VIEWBOX.height + PAD * 2}`;

  return (
    <Animated.View
      // Once it is leaving, a tap belongs to the app under it.
      pointerEvents={lifts ? 'none' : 'auto'}
      style={[StyleSheet.absoluteFill, { backgroundColor: palette.background }, coverStyle]}
      onLayout={onLayout}
    >
      {size !== undefined && (
        <View style={StyleSheet.absoluteFill} onLayout={onLaidOut}>
          <Svg width={size.width} height={size.height} style={StyleSheet.absoluteFill}>
            <Defs>
              <RadialGradient id="launchGlow" cx={cx} cy={cy} r={LAUNCH_GEOMETRY.glowRadius}>
                <Stop offset="0" stopColor={palette.accent} stopOpacity={0.2} />
                <Stop offset="1" stopColor={palette.accent} stopOpacity={0} />
              </RadialGradient>
            </Defs>
            <AnimatedCircle
              cx={cx}
              cy={cy}
              r={LAUNCH_GEOMETRY.glowRadius}
              fill="url(#launchGlow)"
              animatedProps={glowProps}
            />
            <AnimatedCircle
              cx={cx}
              cy={cy}
              fill="none"
              stroke={palette.accent}
              strokeWidth={1}
              animatedProps={ringProps}
            />
          </Svg>
          <Animated.View
            accessible
            accessibilityRole="image"
            accessibilityLabel="Twring"
            style={[
              styles.mark,
              { left: cx - MARK_BOX.width / 2, top: cy - MARK_BOX.height / 2 },
              markStyle,
            ]}
          >
            <Svg width={MARK_BOX.width} height={MARK_BOX.height} viewBox={viewBox}>
              {GLOW_STROKES.map((layer) => (
                <AnimatedPath
                  key={layer.widen}
                  d={LAUNCH_PATH}
                  fill="none"
                  stroke={palette.accent}
                  strokeOpacity={layer.opacity}
                  strokeWidth={LAUNCH_STROKE * layer.widen}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeDasharray={dash}
                  animatedProps={strokeProps}
                />
              ))}
              <AnimatedPath
                d={LAUNCH_PATH}
                fill="none"
                stroke={palette.accent}
                strokeWidth={LAUNCH_STROKE}
                strokeLinecap="square"
                strokeLinejoin="miter"
                strokeDasharray={dash}
                animatedProps={strokeProps}
              />
              <AnimatedPath
                d={LAUNCH_PATH}
                fill="none"
                stroke={palette.textPrimary}
                strokeWidth={LAUNCH_STROKE}
                strokeLinecap="butt"
                strokeLinejoin="miter"
                strokeDasharray={[LAUNCH_TIP, LAUNCH_PATH_LENGTH * 2]}
                animatedProps={tipProps}
              />
            </Svg>
          </Animated.View>
          <Animated.View
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            style={[styles.wordmark, { top: wordmarkTop }, wordmarkStyle]}
          >
            <TwringWordmark size={LAUNCH_GEOMETRY.wordmarkSize} color={palette.accent} />
          </Animated.View>
          {still && (
            <Text
              accessibilityLiveRegion="polite"
              accessibilityRole="text"
              style={[
                type.body,
                styles.line,
                { top: wordmarkTop + WORDMARK_LINE + space.xl, color: palette.textSecondary },
              ]}
            >
              Still connecting...
            </Text>
          )}
        </View>
      )}
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  mark: { position: 'absolute', width: MARK_BOX.width, height: MARK_BOX.height },
  wordmark: { position: 'absolute', left: 0, right: 0, alignItems: 'center' },
  line: { position: 'absolute', left: space.xl, right: space.xl, textAlign: 'center' },
});
