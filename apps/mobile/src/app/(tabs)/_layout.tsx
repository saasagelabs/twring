import { Redirect, Tabs } from 'expo-router';
import { useSyncExternalStore } from 'react';
import type { ColorValue } from 'react-native';

import { totalUnread } from '@/agents/order';
import { Icon, type IconName } from '@/components/Icon';
import { firstRunOpening, subscribeFirstRunOpening } from '@/onboarding/state';
import { useUnseenMissed } from '@/ring/use-missed';
import { useChatList } from '@/threads/chats';
import { usePalette } from '@/theme/tokens';

export default function TabsLayout() {
  const palette = usePalette();
  const { threads } = useChatList();
  const unread = totalUnread(threads);
  const { count: missedCount } = useUnseenMissed();
  // Opening straight on first run: the tabs are never drawn first (spec 5.3).
  const opening = useSyncExternalStore(subscribeFirstRunOpening, firstRunOpening);
  const icon = (name: IconName) =>
    function TabIcon({ color, size }: { color: ColorValue; size: number }) {
      return <Icon name={name} color={String(color)} size={size} />;
    };

  if (opening !== undefined) return <Redirect href="/onboarding" />;
  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        tabBarShowLabel: true,
        tabBarActiveTintColor: palette.accent,
        tabBarInactiveTintColor: palette.textSecondary,
        tabBarStyle: { backgroundColor: palette.background, borderTopColor: palette.border },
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
          tabBarBadgeStyle: { backgroundColor: palette.danger, color: palette.onAccent },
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
