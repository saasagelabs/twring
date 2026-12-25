import { useRef } from 'react';
import { Pressable, StyleSheet, Text, View, type ViewStyle } from 'react-native';
import Animated, { useAnimatedStyle } from 'react-native-reanimated';

import { callPalette as palette } from '@/theme/tokens';

import { Icon } from './Icon';
import { menuSurface, useMenuPresence } from './menu-surface';
import type { PinMenuLayout } from './pin-menu-layout';

/** Closes the menu from the first touch, so a scroll closes it too. Not for screen readers. */
function Outside({ style, onClose }: { style: ViewStyle; onClose: () => void }) {
  return (
    <Pressable
      accessible={false}
      focusable={false}
      importantForAccessibility="no"
      onPressIn={onClose}
      style={[styles.outside, style]}
    />
  );
}

/**
 * The small menu of a long-pressed agent. Part of the Agents screen, not a Modal: it goes when the
 * screen goes, and its place needs no status bar correction. The pressed row stays bright.
 */
export function PinMenu({
  visible,
  layout,
  name,
  pinned,
  onChoose,
  onClose,
  onDismiss,
}: {
  visible: boolean;
  layout: PinMenuLayout;
  name: string;
  /** The agent is pinned now, so the choice is to unpin it. */
  pinned: boolean;
  onChoose: () => void;
  onClose: () => void;
  onDismiss: () => void;
}) {
  const focusRef = useRef<View>(null);
  const { mounted, progress, reducedMotion } = useMenuPresence({
    visible,
    focusRef,
    onClose,
    onDismiss,
  });
  const below = layout.side === 'below';
  const fade = useAnimatedStyle(() => ({ opacity: progress.value }));
  const rise = useAnimatedStyle(() => ({
    transform: reducedMotion
      ? []
      : [
          { translateY: (1 - progress.value) * (below ? -8 : 8) },
          { scale: 0.96 + 0.04 * progress.value },
        ],
  }));

  if (!mounted) return null;
  const { row } = layout;
  return (
    <Animated.View
      // While it fades out, taps already belong to the list again.
      pointerEvents={visible ? 'auto' : 'none'}
      accessibilityViewIsModal
      onAccessibilityEscape={onClose}
      style={[StyleSheet.absoluteFill, fade]}
    >
      <Outside
        onClose={onClose}
        style={{ top: 0, height: row.top, backgroundColor: palette.scrimSoft }}
      />
      <Pressable
        // The pressed row, bright. For a screen reader it is the way out of the menu.
        accessibilityRole="button"
        accessibilityLabel="Close menu"
        onPressIn={onClose}
        onPress={onClose}
        style={[styles.outside, row]}
      />
      <Outside
        onClose={onClose}
        style={{ top: row.top + row.height, bottom: 0, backgroundColor: palette.scrimSoft }}
      />
      <View
        pointerEvents="box-none"
        style={[
          styles.region,
          layout.region,
          { justifyContent: below ? 'flex-start' : 'flex-end' },
        ]}
      >
        <Animated.View
          style={[
            menuSurface.menu,
            { width: layout.width, transformOrigin: below ? 'top right' : 'bottom right' },
            rise,
          ]}
        >
          <Pressable
            ref={focusRef}
            accessibilityRole="menuitem"
            accessibilityLabel={pinned ? `Unpin ${name}` : `Pin ${name} to top`}
            onPress={onChoose}
            style={({ pressed }) => [menuSurface.row, { opacity: pressed ? 0.7 : 1 }]}
          >
            <Text style={[menuSurface.name, { color: palette.textPrimary }]}>
              {pinned ? 'Unpin' : 'Pin to top'}
            </Text>
            <Icon name={pinned ? 'pinOff' : 'pin'} size={22} color={palette.iconQuiet} />
          </Pressable>
        </Animated.View>
      </View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  outside: { position: 'absolute', left: 0, right: 0 },
  region: { position: 'absolute', alignItems: 'flex-end' },
});
