import { router } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text } from 'react-native';
import Animated, { FadeIn, useReducedMotion } from 'react-native-reanimated';

import { systemTimers, type Timers } from '@/call/timers';
import { Icon } from '@/components/Icon';
import { callPalette as palette, radius, space, type } from '@/theme/tokens';
import { useAgentTasks } from '@/threads/chats';
import { callEndedLine, tasksOfCall } from '@/threads/tasks';

/** After this long the finished screen stays as it is: the person may be reaching for the stars. */
export const CALL_WORK_WINDOW_MS = 1000;

/** One line under the call's length: what the agent wrote down on it. Opens the chat. */
export function CallWorkView({
  titles,
  name,
  onOpenChat,
}: {
  /** At least one. */
  titles: readonly string[];
  name: string;
  onOpenChat: () => void;
}) {
  const line = callEndedLine(titles);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={line}
      accessibilityHint={`Opens your chat with ${name}`}
      onPress={onOpenChat}
      style={({ pressed }) => [styles.pill, { opacity: pressed ? 0.7 : 1 }]}
    >
      <Text numberOfLines={2} style={[type.bodyEmphasis, styles.words]}>
        {line}
      </Text>
      <Icon name="chev" size={18} color={palette.textSecondary} />
    </Pressable>
  );
}

/**
 * Shows the line only when the list is there within a second of the finished screen appearing, and
 * then keeps it as it was, so it never moves the rating under a finger. What comes later is on the
 * call's card in the chat. Mount it with the screen: the second counts from there.
 */
export function CallWork({
  agentId,
  name,
  callId,
  timers = systemTimers,
}: {
  agentId: string;
  name: string;
  callId: string;
  timers?: Timers;
}) {
  const reducedMotion = useReducedMotion();
  const live = tasksOfCall(useAgentTasks(agentId), callId).map((task) => task.title);
  const latest = useRef<readonly string[]>(live);
  useEffect(() => {
    latest.current = live;
  });
  const [kept, setKept] = useState<readonly string[]>();
  useEffect(() => timers.setTimeout(() => setKept(latest.current), CALL_WORK_WINDOW_MS), [timers]);
  const titles = kept ?? live;
  if (!titles.length) return null;
  return (
    <Animated.View
      entering={reducedMotion ? undefined : FadeIn.duration(200)}
      style={styles.container}
    >
      <CallWorkView
        titles={titles}
        name={name}
        onOpenChat={() => router.push({ pathname: '/chats/[agentId]', params: { agentId } })}
      />
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  container: { maxWidth: '100%', marginTop: space.md },
  pill: {
    alignSelf: 'center',
    minHeight: 48,
    maxWidth: '100%',
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    paddingHorizontal: 18,
    paddingVertical: space.sm,
    borderRadius: radius.pill,
    borderWidth: 1,
    borderColor: palette.border,
    backgroundColor: palette.surface,
  },
  words: { color: palette.textPrimary, flexShrink: 1 },
});
