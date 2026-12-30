import { router } from 'expo-router';
import type { ReactNode } from 'react';
import {
  KeyboardAvoidingView,
  Platform,
  RefreshControl,
  ScrollView,
  StatusBar,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useOnCall } from '@/call/on-call';
import { bottomEdge } from '@/theme/edges';
import { type, usePalette } from '@/theme/tokens';

import { BackSwipe } from './BackSwipe';
import { TwringLockup } from './Brand';
import { IconButton } from './IconButton';
import { OnCallChip } from './OnCallChip';

interface Props {
  title?: string;
  /**
   * The screen's one back action, for its Back control, Android's Back and the back swipe; `true`
   * leaves the screen, a function replaces that.
   */
  back?: boolean | (() => void);
  /** False hides the Back control on a step that only offers Done; the other two still work. */
  backButton?: boolean;
  /** Extra controls on the right of the header. */
  headerRight?: ReactNode;
  headerLeft?: ReactNode;
  /** With `title`: the Twring lockup row on top (extra controls on its right), the big title below. */
  brand?: boolean;
  refreshing?: boolean;
  onRefresh?: () => void;
  /** A finger started to scroll the content. */
  onScrollStart?: () => void;
  /** Where the scrolling content starts, under the fixed header. */
  onBodyTop?: (top: number) => void;
  /** Pinned below the scrolling content: the screen's primary action. */
  footer?: ReactNode;
  children: ReactNode;
}

export function goBack() {
  if (router.canGoBack()) router.back();
  else router.replace('/');
}

/** Safe-area page with a calm header, content that scrolls as text grows, and a pinned footer. */
export function Screen({
  title,
  back,
  backButton = true,
  headerRight,
  headerLeft,
  brand = false,
  refreshing,
  onRefresh,
  onScrollStart,
  onBodyTop,
  footer,
  children,
}: Props) {
  const palette = usePalette();
  const onBack = typeof back === 'function' ? back : goBack;
  const hasBack = back !== undefined && back !== false;
  const showBack = hasBack && backButton;
  const onCall = useOnCall();
  const chip = onCall.active ? <OnCallChip startedAt={onCall.connectedAt} /> : undefined;
  const branded = brand && title !== undefined;
  // The native SafeAreaView sometimes reported no top inset on Android, putting Back under the
  // clock (#248), and on iPhone it padded tab screens twice, leaving an empty band above the tabs.
  // So every edge comes from the provider; a branded screen is a tab, and its bar has the bottom.
  const insets = useSafeAreaInsets();
  const statusBarHeight = Platform.OS === 'android' ? (StatusBar.currentHeight ?? 0) : 0;
  const paddingTop = Math.max(insets.top, statusBarHeight);
  const swipes = hasBack && !branded;
  const page = (
    <>
      {branded ? (
        <View style={styles.brandHeader}>
          {/* Look v2: the lockup row on top, the big title under it (spec 2, 4). */}
          <View style={styles.lockupRow}>
            <TwringLockup size={20} />
            <View style={styles.lockupRight}>{chip ?? headerRight}</View>
          </View>
          <Text
            accessibilityRole="header"
            numberOfLines={1}
            adjustsFontSizeToFit
            minimumFontScale={0.6}
            style={[type.screenTitle, { color: palette.textPrimary }]}
          >
            {title}
          </Text>
        </View>
      ) : onCall.active || showBack || headerLeft !== undefined || headerRight !== undefined ? (
        <View style={styles.header}>
          <View style={styles.headerSlot}>
            {headerLeft ??
              (showBack ? (
                <IconButton icon="back" accessibilityLabel="Back" onPress={onBack} />
              ) : null)}
          </View>
          <View style={styles.headerCenter} />
          <View style={styles.headerSlot}>{chip ?? headerRight}</View>
        </View>
      ) : null}
      {/*
        Edge-to-edge Android (SDK 57) no longer resizes the window for the keyboard, so both
        platforms pad by the keyboard height; the footer's primary action stays above it.
      */}
      <KeyboardAvoidingView
        behavior="padding"
        // It measures itself against its parent: the swipe area starts below the top padding.
        keyboardVerticalOffset={swipes ? paddingTop : 0}
        onLayout={(event) => onBodyTop?.(event.nativeEvent.layout.y)}
        style={styles.body}
      >
        <ScrollView
          contentContainerStyle={[styles.content, branded && styles.brandContent]}
          keyboardShouldPersistTaps="handled"
          onScrollBeginDrag={onScrollStart}
          showsVerticalScrollIndicator={false}
          refreshControl={
            onRefresh ? (
              <RefreshControl refreshing={!!refreshing} onRefresh={onRefresh} />
            ) : undefined
          }
        >
          {title !== undefined && !branded && (
            <Text
              accessibilityRole="header"
              style={[type.screenTitle, { color: palette.textPrimary }]}
            >
              {title}
            </Text>
          )}
          {children}
        </ScrollView>
        {footer !== undefined && <View style={styles.footer}>{footer}</View>}
      </KeyboardAvoidingView>
    </>
  );
  return (
    <View
      testID="screen"
      style={[
        styles.container,
        { backgroundColor: palette.background },
        {
          paddingTop,
          paddingBottom: branded ? 0 : bottomEdge(insets.bottom),
          paddingLeft: insets.left,
          paddingRight: insets.right,
        },
      ]}
    >
      {swipes ? (
        <BackSwipe action={onBack} custom={typeof back === 'function'}>
          {page}
        </BackSwipe>
      ) : (
        page
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  body: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 18,
    paddingTop: 4,
    paddingBottom: 12,
  },
  brandHeader: { paddingHorizontal: 22, paddingTop: 8, gap: 6 },
  // The right slot grows for wider controls (search, the on-call chip).
  lockupRow: { minHeight: 48, flexDirection: 'row', alignItems: 'center', gap: 12 },
  lockupRight: { flex: 1, flexDirection: 'row', justifyContent: 'flex-end', alignItems: 'center' },
  headerSlot: { minWidth: 36, alignItems: 'center' },
  headerCenter: { flex: 1, alignItems: 'center' },
  content: { paddingHorizontal: 22, paddingVertical: 16, gap: 18 },
  brandContent: { paddingTop: 10, paddingBottom: 24 },
  footer: {
    paddingHorizontal: 22,
    paddingBottom: 14,
    paddingTop: 8,
    gap: 12,
  },
});
