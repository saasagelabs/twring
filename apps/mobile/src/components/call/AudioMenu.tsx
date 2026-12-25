import type { ReactNode, RefObject } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import Animated, { useAnimatedStyle } from 'react-native-reanimated';

import type { AudioMenuLayout } from './audio-menu-layout';
import { routeLabel, type AudioOutput } from '@/call/audio-routes';
import { CallControl } from '@/components/CallControl';
import { Icon, type IconName } from '@/components/Icon';
import { menuSurface, useMenuPresence } from '../menu-surface';
import { callPalette as palette, type } from '@/theme/tokens';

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
              menuSurface.row,
              {
                backgroundColor: selected ? palette.accent : 'transparent',
                opacity: pressed ? 0.7 : 1,
              },
            ]}
          >
            <Text
              style={[
                menuSurface.name,
                { color: selected ? palette.onAccent : palette.textPrimary },
              ]}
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
        <View ref={focusRef} accessible style={menuSurface.row}>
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
          style={({ pressed }) => [menuSurface.row, { opacity: pressed ? 0.7 : 1 }]}
        >
          <Text style={[menuSurface.name, { color: palette.textPrimary }]}>
            Bluetooth &amp; more
          </Text>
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
  const { mounted, progress, reducedMotion } = useMenuPresence({
    visible,
    focusRef,
    onClose,
    onDismiss,
  });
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
        <Animated.View style={[menuSurface.menu, styles.grow, { width: layout.width }, rise]}>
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
  grow: { transformOrigin: 'bottom right' },
  button: { position: 'absolute', alignItems: 'center' },
});
