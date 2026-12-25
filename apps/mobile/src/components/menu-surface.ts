import { useEffect, useRef, useState, type RefObject } from 'react';
import { AccessibilityInfo, BackHandler, StyleSheet, type View } from 'react-native';
import { useReducedMotion, useSharedValue, withTiming } from 'react-native-reanimated';

import { callPalette as palette, cutEdge, menuShadow, radius, space, type } from '@/theme/tokens';

const OPEN_MS = 180;
const CLOSE_MS = 120;
export const MENU_PAD = 6;
export const MENU_ROW_HEIGHT = 54;

/** What the small pop-up menus share: they fade in and out, take focus, and close on Back. */
export function useMenuPresence({
  visible,
  focusRef,
  onClose,
  onDismiss,
}: {
  visible: boolean;
  focusRef: RefObject<View | null>;
  onClose: () => void;
  /** The menu has left the screen (after its fade). */
  onDismiss: () => void;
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

  return { mounted, progress, reducedMotion };
}

export const menuSurface = StyleSheet.create({
  menu: {
    maxHeight: '100%',
    padding: MENU_PAD,
    // The rows' corners plus the padding, so both curves share a centre.
    borderRadius: radius.lg + MENU_PAD,
    backgroundColor: palette.surfaceRaised,
    boxShadow: `${cutEdge}, ${menuShadow}`,
  },
  row: {
    minHeight: MENU_ROW_HEIGHT,
    paddingHorizontal: space.lg,
    paddingVertical: space.sm,
    borderRadius: radius.lg,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space.md,
  },
  name: { ...type.rowLabel, flexShrink: 1 },
});
