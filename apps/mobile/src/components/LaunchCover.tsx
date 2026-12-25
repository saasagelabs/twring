import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { Platform, StyleSheet, Text } from 'react-native';
import Animated, {
  runOnJS,
  useAnimatedStyle,
  useFrameCallback,
  useSharedValue,
  withTiming,
  type FrameInfo,
} from 'react-native-reanimated';

import { LaunchPicture } from '@/components/LaunchPicture';
import { firstScreen, subscribeFirstScreen } from '@/startup/first-screen';
import {
  LAUNCH_DONE_MS,
  LAUNCH_FADE_MS,
  LAUNCH_GIVE_UP_MS,
  LAUNCH_LIGHT,
  LAUNCH_PICTURE_WIDTH,
  LAUNCH_ROWS_CAP_MS,
  LAUNCH_SPLASH_LEAVES_MS,
  LAUNCH_STILL_MS,
  launchAppReady,
  launchClock,
  launchCoverLifts,
  launchFrame,
  launchShowsStillConnecting,
  type LaunchMode,
} from '@/startup/launch';
import { SPLASH_IMAGE_WIDTH } from '@/startup/splash';
import { space, type, usePalette } from '@/theme/tokens';

const PHONE = Platform.OS === 'ios' ? 'ios' : 'android';
/** The picture starts at the native splash's size: smaller on Android, whose splash is a circle. */
const SPLASH_SCALE = SPLASH_IMAGE_WIDTH[PHONE] / LAUNCH_PICTURE_WIDTH;

/**
 * The launch, drawn over the app while it loads. It starts on the native splash's own picture, at
 * the same size and place, then hands the native splash off and blinks. The app mounts and loads
 * under it as before; the cover lifts once the blink is done and the first screen is drawn, and at
 * once when a ring screen is waiting. A slow app keeps the picture with "Still connecting...".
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
  const [shown, setShown] = useState(false);
  const [played, setPlayed] = useState(false);
  const [ring, setRing] = useState(false);
  const [capped, setCapped] = useState(false);
  const screen = useSyncExternalStore(subscribeFirstScreen, firstScreen);
  const appReady = launchAppReady({ mounted, firstRunOpening, agentsFirst, screen, capped });
  const clock = useSharedValue(mode === 'still' ? LAUNCH_DONE_MS : -LAUNCH_SPLASH_LEAVES_MS[PHONE]);
  const cover = useSharedValue(1);

  // One function for every render: a new one would register again and lose a frame of the blink.
  const tick = useCallback(
    (frame: FrameInfo) => {
      'worklet';
      const now = clock.get();
      if (now >= LAUNCH_DONE_MS) return;
      const next = launchClock(now, frame.timeSincePreviousFrame ?? 0);
      clock.set(next);
      if (next >= LAUNCH_DONE_MS) runOnJS(setPlayed)(true);
    },
    [clock],
  );
  const frames = useFrameCallback(tick, false);

  useEffect(() => {
    if (!shown) return;
    const still = mode === 'still';
    if (!still) frames.setActive(true);
    // The clock says when the blink is done; the timer is the way out if frames never come.
    const timer = setTimeout(() => setPlayed(true), still ? LAUNCH_STILL_MS : LAUNCH_GIVE_UP_MS);
    return () => {
      clearTimeout(timer);
      frames.setActive(false);
    };
  }, [shown, mode, frames]);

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

  const lifts = launchCoverLifts({ logoDone: played, appReady, ringQueued: ring });
  useEffect(() => {
    if (!lifts) return;
    // A ring can lift the cover before its pictures have loaded.
    onLaidOut();
    const fade = ring || mode === 'still' ? 0 : LAUNCH_FADE_MS;
    cover.value = withTiming(0, { duration: fade }, (finished) => {
      if (finished) runOnJS(onDone)();
    });
    // The fade says when it is over; the timer is the way out if frames never come.
    const timer = setTimeout(onDone, fade === 0 ? 0 : fade + 100);
    return () => clearTimeout(timer);
  }, [lifts, ring, mode, cover, onDone, onLaidOut]);

  const coverStyle = useAnimatedStyle(() => ({ opacity: cover.value }));
  // Reduced motion keeps the native splash's size, so nothing moves at all.
  const pictureStyle = useAnimatedStyle(() => {
    const { grow } = mode === 'still' ? { grow: 0 } : launchFrame(clock.value);
    return { transform: [{ scale: SPLASH_SCALE + (1 - SPLASH_SCALE) * grow }] };
  });
  const lightStyle = useAnimatedStyle(() => {
    const { sweep } = launchFrame(clock.value);
    const middle = LAUNCH_LIGHT.from + (LAUNCH_LIGHT.to - LAUNCH_LIGHT.from) * sweep;
    return {
      opacity: sweep > 0 && sweep < 1 ? 1 : 0,
      transform: [{ translateX: LAUNCH_PICTURE_WIDTH * middle }, { rotate: LAUNCH_LIGHT.lean }],
    };
  });
  const pupilsStyle = useAnimatedStyle(() => ({
    transform: [{ scaleY: launchFrame(clock.value).eyes }],
  }));

  // Drawn, so the native splash can leave and the blink can start.
  const onShown = useCallback(() => {
    onLaidOut();
    setShown(true);
  }, [onLaidOut]);

  return (
    <Animated.View
      // Once it is leaving, a tap belongs to the app under it.
      pointerEvents={lifts ? 'none' : 'auto'}
      style={[
        StyleSheet.absoluteFill,
        styles.page,
        { backgroundColor: palette.background },
        coverStyle,
      ]}
    >
      <Animated.View style={pictureStyle}>
        <LaunchPicture
          size={LAUNCH_PICTURE_WIDTH}
          onShown={onShown}
          light={mode === 'still' ? undefined : lightStyle}
          pupils={pupilsStyle}
        />
      </Animated.View>
      {launchShowsStillConnecting({ logoDone: played, slow }) && (
        <Text
          accessibilityLiveRegion="polite"
          accessibilityRole="text"
          style={[type.body, styles.line, { color: palette.textSecondary }]}
        >
          Still connecting...
        </Text>
      )}
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  page: { alignItems: 'center', justifyContent: 'center' },
  // Below the centred picture, out of the layout, so the picture stays where the splash drew it.
  line: {
    position: 'absolute',
    top: '50%',
    marginTop: LAUNCH_PICTURE_WIDTH / 2 + space.lg,
    left: space.xl,
    right: space.xl,
    textAlign: 'center',
  },
});
