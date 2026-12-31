import type { ReactNode } from 'react';
import { useEffect, useMemo } from 'react';
import {
  Modal,
  PanResponder,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from 'react-native';
import Animated, {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';

import { font } from '@/theme/fonts';
import { usePalette, radius, type, callPalette } from '@/theme/tokens';

/** How far down a swipe goes before it closes the sheet. */
const SWIPE_CLOSE = 70;

export function Sheet({
  visible,
  title,
  onClose,
  onDismiss,
  swipeToClose = false,
  children,
}: {
  visible: boolean;
  title?: string;
  onClose: () => void;
  onDismiss?: () => void;
  /** A swipe down on the handle and title, or on content already at its top, closes the sheet. */
  swipeToClose?: boolean;
  children: ReactNode;
}) {
  const palette = usePalette();
  const reducedMotion = useReducedMotion();
  const progress = useSharedValue(0);
  const dragged = useSharedValue(0);
  useEffect(() => {
    if (visible) {
      dragged.value = 0;
      progress.value = 0;
      progress.value = withTiming(1, { duration: reducedMotion ? 250 : 300 });
    }
  }, [dragged, progress, reducedMotion, visible]);
  const motion = useAnimatedStyle(() => ({
    opacity: progress.value,
    transform: [
      { translateY: reducedMotion ? dragged.value : (1 - progress.value) * 320 + dragged.value },
    ],
  }));
  const swipe = useMemo(
    () =>
      swipeToClose
        ? PanResponder.create({
            onMoveShouldSetPanResponder: (_, { dx, dy }) => dy > 6 && dy > Math.abs(dx),
            onPanResponderMove: (_, { dy }) => {
              if (!reducedMotion) dragged.set(Math.max(0, dy));
            },
            onPanResponderRelease: (_, { dy, vy }) => {
              if (dy > SWIPE_CLOSE || (dy > 20 && vy > 0.8)) onClose();
              else dragged.set(withTiming(0, { duration: 150 }));
            },
            onPanResponderTerminate: () => {
              dragged.set(withTiming(0, { duration: 150 }));
            },
          })
        : undefined,
    [dragged, onClose, reducedMotion, swipeToClose],
  );
  // On an iPhone the content itself is pulled down past its top.
  const pulled = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    if (event.nativeEvent.contentOffset.y < -SWIPE_CLOSE) onClose();
  };
  return (
    <Modal
      visible={visible}
      transparent
      statusBarTranslucent
      animationType="none"
      onRequestClose={onClose}
      onDismiss={onDismiss}
    >
      <View style={styles.modal}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Close sheet"
          onPress={onClose}
          style={styles.overlay}
        />
        <Animated.View
          accessibilityViewIsModal
          onAccessibilityEscape={swipeToClose ? onClose : undefined}
          style={[styles.sheet, { backgroundColor: palette.sheet }, motion]}
        >
          <View {...swipe?.panHandlers}>
            <View style={styles.handle} />
            {title && (
              <Text
                accessibilityRole="header"
                style={[styles.title, { color: palette.textPrimary }]}
              >
                {title}
              </Text>
            )}
          </View>
          <ScrollView
            contentContainerStyle={styles.content}
            showsVerticalScrollIndicator={false}
            onScrollEndDrag={swipeToClose ? pulled : undefined}
          >
            {children}
          </ScrollView>
        </Animated.View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  modal: { flex: 1, justifyContent: 'flex-end' },
  overlay: { ...StyleSheet.absoluteFill, backgroundColor: callPalette.scrim },
  sheet: {
    maxHeight: '80%',
    paddingTop: 12,
    paddingBottom: 26,
    borderTopLeftRadius: radius.xxl,
    borderTopRightRadius: radius.xxl,
  },
  handle: {
    alignSelf: 'center',
    width: 36,
    height: 4,
    borderRadius: 2,
    backgroundColor: callPalette.inactive,
    marginBottom: 16,
  },
  title: {
    fontFamily: font.title,
    fontSize: type.headline.fontSize,
    letterSpacing: -0.4,
    paddingHorizontal: 24,
  },
  content: { paddingTop: 18, paddingHorizontal: 22 },
});
