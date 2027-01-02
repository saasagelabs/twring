import { router, useFocusEffect, useNavigation } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactElement, ReactNode } from 'react';
import {
  BackHandler,
  I18nManager,
  Platform,
  StyleSheet,
  useWindowDimensions,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  makeMutable,
  runOnJS,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';

import {
  backSwipePlan,
  IDLE,
  runBack,
  SWIPE,
  swipeCommits,
  swipeDown,
  swipeMove,
  type SwipePlan,
  type Track,
} from '@/navigation/back-swipe';
import { radius, usePalette } from '@/theme/tokens';

import { Icon } from './Icon';

const PILL = 44;
const PILL_INSET = 12;
const FADE_MS = 120;

const iosMajor = Platform.OS === 'ios' ? parseInt(String(Platform.Version), 10) : 0;

/** A finger is on a `NoBackSwipe` zone. Kept on the UI thread, where the swipe is decided. */
const onOwnDrag = makeMutable(false);

/**
 * The screen's one back action: runs on Android's Back while the screen is in front, and turns the
 * iPhone's own swipe off where that would do something else. `run` is for the swipe.
 */
export function useBackAction(
  action: (() => void) | undefined,
  custom: boolean,
): SwipePlan & { run: () => void } {
  const navigation = useNavigation<{ setOptions: (o: { gestureEnabled: boolean }) => void }>();
  const [canGoBack, setCanGoBack] = useState(() => router.canGoBack());
  const hasAction = action !== undefined;
  const latest = useRef(action);
  const focused = useRef(false);
  useEffect(() => {
    latest.current = action;
  });

  const run = useCallback(() => {
    if (focused.current) latest.current?.();
  }, []);

  useFocusEffect(
    useCallback(() => {
      if (!hasAction) return undefined;
      focused.current = true;
      setCanGoBack(router.canGoBack());
      const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
        runBack(run);
        // Handled even inside the latch, or the navigator would pop the screen as well.
        return true;
      });
      return () => {
        focused.current = false;
        subscription.remove();
      };
    }, [hasAction, run]),
  );

  const plan = backSwipePlan({ os: Platform.OS, iosMajor, hasAction, custom, canGoBack });
  useEffect(() => {
    if (hasAction && Platform.OS === 'ios') navigation.setOptions({ gestureEnabled: plan.native });
  }, [hasAction, navigation, plan.native]);
  return { ...plan, run };
}

function backPan({
  fire,
  enabled,
  skipEdge,
  width,
  rtl,
  track,
  pull,
  top,
  armed,
}: {
  fire: () => void;
  enabled: boolean;
  skipEdge: number;
  width: number;
  rtl: boolean;
  track: SharedValue<Track>;
  /** How far the finger is toward going back, 0 to 1. */
  pull: SharedValue<number>;
  /** Where the arrow sits: the height the finger started at. */
  top: SharedValue<number>;
  /** Letting go now goes back. */
  armed: SharedValue<boolean>;
}) {
  return (
    Gesture.Pan()
      .enabled(enabled)
      // Until the swipe is sure, no touch is taken from lists, fields or rows.
      .manualActivation(true)
      .onTouchesDown((event, manager) => {
        const touch = event.allTouches[0];
        if (touch === undefined) return;
        const start = swipeDown(touch.x, touch.y, Date.now(), { skipEdge, width, rtl });
        // Android starts a failed gesture again for a second finger, whose id is not 0.
        const extra = event.numberOfTouches > 1 || touch.id !== 0;
        track.set(extra ? { ...start, phase: 'failed' } : start);
        if (track.get().phase === 'failed') manager.fail();
      })
      .onTouchesMove((event, manager) => {
        const before = track.get();
        const touch = event.allTouches[0];
        if (touch === undefined) return;
        const next = swipeMove(before, touch.x, touch.y, Date.now(), {
          rtl,
          blocked: onOwnDrag.get(),
          touches: event.numberOfTouches,
        });
        if (next.phase === before.phase) return;
        track.set(next);
        if (next.phase === 'failed') manager.fail();
        if (next.phase === 'active') {
          top.set(Math.max(0, next.y0 - PILL / 2));
          manager.activate();
        }
      })
      .onUpdate((event) => {
        const { phase, x0, y0 } = track.get();
        if (phase !== 'active') return;
        const dx = event.x - x0;
        pull.set(Math.min(1, Math.max(0, (rtl ? -dx : dx) / SWIPE.commit)));
        armed.set(swipeCommits({ dx, dy: event.y - y0, vx: 0 }, rtl));
      })
      // Not onEnd: on iPhone a very quick swipe can end before it is reported as started.
      .onFinalize((event, success) => {
        const { phase, x0, y0 } = track.get();
        track.set(IDLE);
        onOwnDrag.set(false);
        armed.set(false);
        pull.set(withTiming(0, { duration: FADE_MS }));
        const moved = { dx: event.x - x0, dy: event.y - y0, vx: event.velocityX };
        if (success && phase === 'active' && swipeCommits(moved, rtl)) runOnJS(fire)();
      })
  );
}

/**
 * Swiping from the leading side toward the other runs `action`. The page stays put; an arrow
 * slides in beside the finger and fills once letting go would go back.
 */
export function SwipeArea({
  action,
  enabled,
  skipEdge = Platform.OS === 'android' ? SWIPE.androidEdge : 0,
  style,
  children,
}: {
  action: () => void;
  enabled: boolean;
  skipEdge?: number;
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
}): ReactElement {
  const palette = usePalette();
  const reducedMotion = useReducedMotion();
  const { width } = useWindowDimensions();
  const rtl = I18nManager.isRTL;
  const track = useSharedValue<Track>(IDLE);
  const pull = useSharedValue(0);
  const top = useSharedValue(0);
  const armed = useSharedValue(false);

  const fire = useCallback(() => {
    runBack(action);
  }, [action]);
  const pan = useMemo(
    () => backPan({ fire, enabled, skipEdge, width, rtl, track, pull, top, armed }),
    [armed, enabled, fire, pull, rtl, skipEdge, top, track, width],
  );

  const pill = useAnimatedStyle(() => {
    const hidden = (rtl ? 1 : -1) * (PILL + PILL_INSET);
    return reducedMotion
      ? { top: top.get(), opacity: withTiming(armed.get() ? 1 : 0, { duration: FADE_MS }) }
      : {
          top: top.get(),
          opacity: pull.get(),
          transform: [{ translateX: hidden * (1 - pull.get()) }],
        };
  });
  const fill = useAnimatedStyle(() => ({
    opacity: withTiming(armed.get() ? 1 : 0, { duration: FADE_MS }),
  }));

  return (
    <GestureDetector gesture={pan}>
      <View onAccessibilityEscape={fire} style={[styles.area, style]}>
        {children}
        <Animated.View
          pointerEvents="none"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={[
            styles.pill,
            rtl ? { right: PILL_INSET } : { left: PILL_INSET },
            { backgroundColor: palette.surfaceRaised, borderColor: palette.border },
            pill,
          ]}
        >
          <Icon name="back" size={20} color={palette.textPrimary} />
          <Animated.View style={[styles.fill, { backgroundColor: palette.accent }, fill]}>
            <Icon name="back" size={20} color={palette.onAccent} />
          </Animated.View>
        </Animated.View>
      </View>
    </GestureDetector>
  );
}

/** Both, for a whole screen: `action` is what its Back button does. */
export function BackSwipe({
  action,
  custom,
  children,
}: {
  action: () => void;
  custom: boolean;
  children: ReactNode;
}): ReactElement {
  const { js, skipEdge, run } = useBackAction(action, custom);
  return (
    <SwipeArea action={run} enabled={js} skipEdge={skipEdge}>
      {children}
    </SwipeArea>
  );
}

/** Around one view whose sideways drag is its own (a seek track): a swipe there is never Back. */
export function NoBackSwipe({ children }: { children: ReactElement }): ReactElement {
  const hold = useMemo(
    () =>
      // Never activates, so the view keeps its touches.
      Gesture.Manual()
        .onTouchesDown(() => {
          onOwnDrag.set(true);
        })
        // Android keeps a gesture that is not ended by hand waiting for ever.
        .onTouchesUp((_event, manager) => {
          manager.fail();
        })
        .onFinalize(() => {
          onOwnDrag.set(false);
        }),
    [],
  );
  return <GestureDetector gesture={hold}>{children}</GestureDetector>;
}

const styles = StyleSheet.create({
  area: { flex: 1 },
  pill: {
    position: 'absolute',
    width: PILL,
    height: PILL,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  fill: { ...StyleSheet.absoluteFill, alignItems: 'center', justifyContent: 'center' },
});
