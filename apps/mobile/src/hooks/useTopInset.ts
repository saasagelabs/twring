import { Platform, StatusBar } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

/**
 * The top padding a screen needs below the clock: the provider's inset, or the status bar height
 * when the native inset reads zero on Android (#248). Same rule as `Screen`.
 */
export function useTopInset(): number {
  const insets = useSafeAreaInsets();
  const statusBarHeight = Platform.OS === 'android' ? (StatusBar.currentHeight ?? 0) : 0;
  return Math.max(insets.top, statusBarHeight);
}
