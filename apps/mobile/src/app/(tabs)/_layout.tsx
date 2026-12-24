import { Redirect, Tabs } from 'expo-router';
import { useSyncExternalStore } from 'react';
import { StyleSheet, Text, useWindowDimensions, View, type ColorValue } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { totalUnread } from '@/agents/order';
import { Icon, type IconName } from '@/components/Icon';
import { firstRunOpening, subscribeFirstRunOpening } from '@/onboarding/state';
import { useUnseenMissed } from '@/ring/use-missed';
import { useChatList } from '@/threads/chats';
import { radius, type, usePalette } from '@/theme/tokens';

/** Tab names grow with the phone's text size up to here; the bar grows with them. */
const LABEL_MAX_SCALE = 1.6;
const LABEL_LINE = 16;
/** The icon's slot and the space around it and the name. */
const BAR_ROOM = 42;

export default function TabsLayout() {
  const palette = usePalette();
  const insets = useSafeAreaInsets();
  const { fontScale } = useWindowDimensions();
  const labelHeight = Math.ceil(LABEL_LINE * Math.min(Math.max(fontScale, 1), LABEL_MAX_SCALE));
  const { threads } = useChatList();
  const unread = totalUnread(threads);
  const { count: missedCount } = useUnseenMissed();
  // Opening straight on first run: the tabs are never drawn first (spec 5.3).
  const opening = useSyncExternalStore(subscribeFirstRunOpening, firstRunOpening);
  const icon = (name: IconName) =>
    function TabIcon({ color, focused }: { color: ColorValue; focused: boolean }) {
      // The active tab sits on a soft pill behind its icon (look v2, spec 3).
      return (
        <View
          style={[styles.pill, focused && { backgroundColor: palette.accentTintStrong }]}
          importantForAccessibility="no"
          accessibilityElementsHidden
        >
          <Icon name={name} color={String(color)} size={24} />
        </View>
      );
    };

  if (opening !== undefined) return <Redirect href="/onboarding" />;
  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        tabBarShowLabel: true,
        tabBarActiveTintColor: palette.accent,
        tabBarInactiveTintColor: palette.textSecondary,
        tabBarStyle: {
          // The default height is fixed, so large text ran under the phone's own bar.
          height: BAR_ROOM + labelHeight + insets.bottom,
          backgroundColor: palette.surface,
          borderTopColor: palette.border,
          borderTopWidth: StyleSheet.hairlineWidth,
        },
        tabBarLabel: ({ color, children }) => (
          <Text
            numberOfLines={1}
            maxFontSizeMultiplier={LABEL_MAX_SCALE}
            style={[type.tabLabel, { color }]}
          >
            {children}
          </Text>
        ),
        tabBarIconStyle: styles.iconSlot,
      }}
    >
      <Tabs.Screen
        name="index"
        options={{
          title: 'Agents',
          tabBarIcon: icon('agents'),
          tabBarBadge: unread > 0 ? unread : undefined,
          tabBarBadgeStyle: { backgroundColor: palette.accent, color: palette.onAccent },
        }}
      />
      <Tabs.Screen
        name="history"
        options={{
          title: 'Recents',
          tabBarIcon: icon('history'),
          tabBarBadge: missedCount > 0 ? (missedCount > 99 ? '99+' : missedCount) : undefined,
          tabBarBadgeStyle: { backgroundColor: palette.dangerFill, color: palette.onDanger },
          tabBarAccessibilityLabel:
            missedCount > 0
              ? `Recents, ${missedCount} missed ${missedCount === 1 ? 'call' : 'calls'}`
              : 'Recents',
        }}
      />
      <Tabs.Screen name="settings" options={{ title: 'Settings', tabBarIcon: icon('settings') }} />
    </Tabs>
  );
}

const styles = StyleSheet.create({
  iconSlot: { width: 64, height: 32 },
  pill: {
    width: 60,
    height: 30,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
