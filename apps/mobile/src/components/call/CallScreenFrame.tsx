import type { ReactNode } from 'react';
import { Platform, StatusBar, View, type StyleProp, type ViewStyle } from 'react-native';
import { useSafeAreaInsets, type EdgeInsets } from 'react-native-safe-area-context';

/**
 * The padding that keeps a call screen clear of the status bar, the navigation bar and any cutout.
 *
 * The app draws edge to edge, so the top of a call screen is always under the status bar: on
 * Android the top padding never drops below the status bar's height, even if the safe area
 * reports zero for a moment (the window still settling as the screen fades in over a ring).
 */
export function callFramePadding(
  insets: EdgeInsets,
  horizontal: number,
  statusBarHeight = 0,
): { paddingTop: number; paddingBottom: number; paddingLeft: number; paddingRight: number } {
  return {
    paddingTop: Math.max(insets.top, statusBarHeight),
    paddingBottom: insets.bottom,
    paddingLeft: horizontal + insets.left,
    paddingRight: horizontal + insets.right,
  };
}

/** The padding a call screen has now; for what must be placed inside its frame. */
export function useCallFramePadding(horizontal: number) {
  const insets = useSafeAreaInsets();
  const statusBarHeight = Platform.OS === 'android' ? (StatusBar.currentHeight ?? 0) : 0;
  return callFramePadding(insets, horizontal, statusBarHeight);
}

/**
 * The outer frame of the live call, the ended call and the incoming ring.
 *
 * A plain View padded from the root safe-area provider, not the native SafeAreaView: on Android
 * that view sometimes kept a zero top inset for the whole call, so Back sat on the status bar clock.
 */
export function CallScreenFrame({
  children,
  style,
  horizontalPadding,
}: {
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
  horizontalPadding: number;
}) {
  const padding = useCallFramePadding(horizontalPadding);
  return (
    <View testID="call-screen-frame" style={[style, padding]}>
      {children}
    </View>
  );
}
