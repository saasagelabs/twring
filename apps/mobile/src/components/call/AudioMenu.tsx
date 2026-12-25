import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import {
  AccessibilityInfo,
  BackHandler,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import Animated, {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';

import type { AudioMenuLayout } from './audio-menu-layout';
import { routeLabel, type AudioOutput } from '@/call/audio-routes';
import { CallControl } from '@/components/CallControl';
import { Icon, type IconName } from '@/components/Icon';
import { callPalette as palette, cutEdge, menuShadow, radius, space, type } from '@/theme/tokens';

const OPEN_MS = 180;
const CLOSE_MS = 120;
const MENU_PAD = 6;
const ROW_HEIGHT = 54;

export function routeIcon(output: AudioOutput | undefined): IconName {
  switch (output) {
    case 'speaker':
      return 'volume';
    case 'earpiece':
      return 'phone';
    case 'bluetooth':
      return 'bluetooth';
    case 'headset':
      return 'headset';
    case undefined:
      return 'volume';
  }
}

/** The choices: the phone's outputs in order, then iPhone's own Bluetooth picker when given. */
export function AudioMenuRows({
  outputs,
  current,
  onChoose,
  onMore,
  focusRef,
}: {
  outputs: readonly AudioOutput[];
  current: AudioOutput | undefined;
  onChoose: (output: AudioOutput) => void;
  onMore?: () => void;
  /** Where a screen reader starts: the output in use, else the first row. */
  focusRef?: RefObject<View | null>;
}) {
  const start = current !== undefined && outputs.includes(current) ? current : outputs[0];
  return (
    <View accessibilityRole="radiogroup" accessibilityLabel="Audio output">
      {outputs.map((output) => {
        const selected = output === current;
        return (
          <Pressable
            key={output}
            ref={output === start ? focusRef : undefined}
            accessibilityRole="radio"
            accessibilityLabel={routeLabel(output)}
            accessibilityState={{ checked: selected }}
            onPress={() => onChoose(output)}
            style={({ pressed }) => [
              styles.row,
              {
                backgroundColor: selected ? palette.accent : 'transparent',
                opacity: pressed ? 0.7 : 1,
              },
            ]}
          >
            <Text
              style={[styles.name, { color: selected ? palette.onAccent : palette.textPrimary }]}
            >
              {routeLabel(output)}
            </Text>
            <Icon
              name={routeIcon(output)}
              size={22}
              color={selected ? palette.onAccent : palette.iconQuiet}
            />
          </Pressable>
        );
      })}
      {outputs.length === 0 && (
        <View ref={focusRef} accessible style={styles.row}>
          <Text style={[type.caption, { color: palette.textTertiary }]}>
            Looking for audio outputs…
          </Text>
        </View>
      )}
      {onMore !== undefined && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Bluetooth and more"
          onPress={onMore}
          style={({ pressed }) => [styles.row, { opacity: pressed ? 0.7 : 1 }]}
        >
          <Text style={[styles.name, { color: palette.textPrimary }]}>Bluetooth &amp; more</Text>
          <Icon name="bluetooth" size={22} color={palette.iconQuiet} />
        </Pressable>
      )}
    </View>
  );
}

/**
 * A small menu over the Audio button. Part of the call screen, not a Modal: an approval can still
 * cover it, it goes when the call goes, and its place needs no window measuring.
 */
export function AudioMenu({
  visible,
  layout,
  icon,
  focusRef,
  onClose,
  onDismiss,
  children,
}: {
  visible: boolean;
  layout: AudioMenuLayout;
  icon: IconName;
  focusRef: RefObject<View | null>;
  onClose: () => void;
  /** The menu has left the screen (after its fade). */
  onDismiss: () => void;
  children: ReactNode;
}) {
  const reducedMotion = useReducedMotion();
  const progress = useSharedValue(0);
  // Stays on screen for the closing fade.
  const [mounted, setMounted] = useState(visible);
  if (visible && !mounted) setMounted(true);

  const dismissed = useRef(onDismiss);
  useEffect(() => {
    dismissed.current = onDismiss;
  }, [onDismiss]);

  useEffect(() => {
    if (!mounted) return;
    progress.value = withTiming(visible ? 1 : 0, { duration: visible ? OPEN_MS : CLOSE_MS });
    if (visible) {
      // Once it can be seen: a screen reader may skip what is still transparent.
      const focus = setTimeout(() => {
        if (focusRef.current) AccessibilityInfo.sendAccessibilityEvent(focusRef.current, 'focus');
      }, OPEN_MS);
      return () => clearTimeout(focus);
    }
    const gone = setTimeout(() => {
      setMounted(false);
      dismissed.current();
    }, CLOSE_MS);
    return () => clearTimeout(gone);
  }, [focusRef, mounted, progress, visible]);

  useEffect(() => {
    if (!visible) return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      onClose();
      return true;
    });
    return () => subscription.remove();
  }, [onClose, visible]);

  const fade = useAnimatedStyle(() => ({ opacity: progress.value }));
  const rise = useAnimatedStyle(() => ({
    transform: reducedMotion
      ? []
      : [{ translateY: (1 - progress.value) * 8 }, { scale: 0.96 + 0.04 * progress.value }],
  }));

  if (!mounted) return null;
  return (
    // The fade is on the whole layer: on one shadowed view, Android would cut the shadow off.
    <Animated.View
      // While it fades out, taps already belong to the call again.
      pointerEvents={visible ? 'auto' : 'none'}
      accessibilityViewIsModal
      onAccessibilityEscape={onClose}
      style={[StyleSheet.absoluteFill, fade]}
    >
      <Pressable
        // Not for screen readers, which close it with the Audio button.
        accessible={false}
        focusable={false}
        importantForAccessibility="no"
        onPress={onClose}
        style={[StyleSheet.absoluteFill, { backgroundColor: palette.scrimSoft }]}
      />
      <View pointerEvents="box-none" style={[styles.region, layout.region]}>
        <Animated.View style={[styles.menu, { width: layout.width }, rise]}>
          <ScrollView showsVerticalScrollIndicator={false} bounces={false}>
            {children}
          </ScrollView>
        </Animated.View>
      </View>
      <View style={[styles.button, layout.button]}>
        <CallControl
          icon={icon}
          label="Audio"
          accessibilityLabel="Close audio menu"
          variant="accent"
          onPress={onClose}
        />
      </View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  region: { position: 'absolute', alignItems: 'flex-end', justifyContent: 'flex-end' },
  menu: {
    maxHeight: '100%',
    padding: MENU_PAD,
    // The rows' corners plus the padding, so both curves share a centre.
    borderRadius: radius.lg + MENU_PAD,
    backgroundColor: palette.surfaceRaised,
    boxShadow: `${cutEdge}, ${menuShadow}`,
    transformOrigin: 'bottom right',
  },
  row: {
    minHeight: ROW_HEIGHT,
    paddingHorizontal: space.lg,
    paddingVertical: space.sm,
    borderRadius: radius.lg,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space.md,
  },
  name: { ...type.rowLabel, flexShrink: 1 },
  button: { position: 'absolute', alignItems: 'center' },
});
