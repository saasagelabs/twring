import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { StyleSheet, Text, View, type LayoutChangeEvent } from 'react-native';
import Animated, {
  runOnJS,
  useAnimatedProps,
  useAnimatedStyle,
  useFrameCallback,
  useSharedValue,
  withTiming,
  type FrameInfo,
} from 'react-native-reanimated';
import Svg, { Circle, Defs, Path, RadialGradient, Stop } from 'react-native-svg';

import { TwringWordmark } from '@/components/Brand';
import { firstScreen, subscribeFirstScreen } from '@/startup/first-screen';
import {
  LAUNCH_DONE_MS,
  LAUNCH_FADE_MS,
  LAUNCH_GEOMETRY,
  LAUNCH_GIVE_UP_MS,
  LAUNCH_PATH,
  LAUNCH_PATH_LENGTH,
  LAUNCH_ROWS_CAP_MS,
  LAUNCH_SPLASH_LEAVES_MS,
  LAUNCH_STILL_MS,
  LAUNCH_STROKE,
  LAUNCH_TIP,
  LAUNCH_VIEWBOX,
  launchAppReady,
  launchClock,
  launchCoverLifts,
  launchFrame,
  launchShowsStillConnecting,
  type LaunchMode,
} from '@/startup/launch';
import { font } from '@/theme/fonts';
import { space, type, usePalette } from '@/theme/tokens';

const AnimatedCircle = Animated.createAnimatedComponent(Circle);
const AnimatedPath = Animated.createAnimatedComponent(Path);

/** Path units around the mark for the wide glow strokes. */
const PAD = 9;
const UNIT = LAUNCH_GEOMETRY.markWidth / LAUNCH_VIEWBOX.width;
const MARK_BOX = {
  width: (LAUNCH_VIEWBOX.width + PAD * 2) * UNIT,
  height: (LAUNCH_VIEWBOX.height + PAD * 2) * UNIT,
};
/** Soft glow copies under the stroke, without a blur filter, so every frame stays cheap. */
const GLOW_STROKES = [3.6, 3, 2.5, 2.1, 1.7, 1.35] as const;
const GLOW_STROKE_OPACITY = 0.07;
const WORDMARK_LINE = Math.round(LAUNCH_GEOMETRY.wordmarkSize * 1.25);

/**
 * The launch (spec 9), drawn over the app while it loads. It starts on the native splash's first
 * point of light, at the same size and place, then hands the native splash off. The app mounts and
 * loads under it as before; the cover lifts once the logo is done and the first screen is drawn, and at once
 * when a ring screen is waiting. A slow app keeps the finished logo with "Still connecting...".
 */
export function LaunchCover({
  mode,
  mounted,
  firstRunOpening,
  agentsFirst,
  slow,
  ringQueued,
  onLaidOut,
  onDone,
}: {
  mode: Exclude<LaunchMode, 'skip'>;
  /** The app is mounted under the cover. */
  mounted: boolean;
  firstRunOpening: boolean;
  /** This open lands on Agents: the cover waits for its rows. */
  agentsFirst: boolean;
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
  const [capped, setCapped] = useState(false);
  const screen = useSyncExternalStore(subscribeFirstScreen, firstScreen);
  const appReady = launchAppReady({ mounted, firstRunOpening, agentsFirst, screen, capped });
  const clock = useSharedValue(mode === 'still' ? LAUNCH_DONE_MS : -LAUNCH_SPLASH_LEAVES_MS);
  const cover = useSharedValue(1);

  // One function for every render: a new one would register again and lose a frame of the drawing.
  const tick = useCallback(
    (frame: FrameInfo) => {
      'worklet';
      const now = clock.get();
      if (now >= LAUNCH_DONE_MS) return;
      const next = launchClock(now, frame.timeSincePreviousFrame ?? 0);
      clock.set(next);
      if (next >= LAUNCH_DONE_MS) runOnJS(setLogoDone)(true);
    },
    [clock],
  );
  const frames = useFrameCallback(tick, false);

  const started = size !== undefined;
  useEffect(() => {
    if (!started) return;
    const still = mode === 'still';
    // The clock says when the logo is done; the timer is the way out if frames never come.
    const timer = setTimeout(() => setLogoDone(true), still ? LAUNCH_STILL_MS : LAUNCH_GIVE_UP_MS);
    return () => {
      clearTimeout(timer);
      frames.setActive(false);
    };
  }, [started, mode, frames]);

  // A slow read of the rows never holds the app for long.
  useEffect(() => {
    if (!mounted) return;
    const timer = setTimeout(() => setCapped(true), LAUNCH_ROWS_CAP_MS);
    return () => clearTimeout(timer);
  }, [mounted]);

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
    cover.value = withTiming(0, { duration: fade }, (finished) => {
      if (finished) runOnJS(onDone)();
    });
    // The fade says when it is over; the timer is the way out if frames never come.
    const timer = setTimeout(onDone, fade === 0 ? 0 : fade + 100);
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

  // Drawn, so the native splash can leave; the logo starts from the splash's own point of light.
  const onDrawn = () => {
    onLaidOut();
    if (mode === 'play') frames.setActive(true);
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
        <View style={StyleSheet.absoluteFill} onLayout={onDrawn}>
          <Svg width={size.width} height={size.height} style={StyleSheet.absoluteFill}>
            <Defs>
              <RadialGradient
                id="launchGlow"
                gradientUnits="userSpaceOnUse"
                cx={cx}
                cy={cy}
                r={LAUNCH_GEOMETRY.glowRadius}
              >
                <Stop offset="0" stopColor={palette.accent} stopOpacity={0.18} />
                <Stop offset="0.5" stopColor={palette.accent} stopOpacity={0.08} />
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
              {GLOW_STROKES.map((widen) => (
                <AnimatedPath
                  key={widen}
                  d={LAUNCH_PATH}
                  fill="none"
                  stroke={palette.accent}
                  strokeOpacity={GLOW_STROKE_OPACITY}
                  strokeWidth={LAUNCH_STROKE * widen}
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
                strokeLinecap="square"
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
            <TwringWordmark
              size={LAUNCH_GEOMETRY.wordmarkSize}
              color={palette.accent}
              face={font.body}
              tracking={-0.05}
              centred
            />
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
  wordmark: { position: 'absolute', left: 0, right: 0 },
  line: { position: 'absolute', left: space.xl, right: space.xl, textAlign: 'center' },
});
