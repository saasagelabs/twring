import type { Agent } from '@twring/contracts';
import { router } from 'expo-router';
import { StyleSheet, Text, View } from 'react-native';
import Animated, { FadeIn, useReducedMotion } from 'react-native-reanimated';

import { TextButton } from '@/components/TextButton';
import { callPalette as palette, space, type } from '@/theme/tokens';
import { useAgentTasks } from '@/threads/chats';
import { CALL_ENDED_TITLES, tasksOfCall, WORK_COPY } from '@/threads/tasks';

/** What the agent wrote down on the call that just ended: the first titles, to read only. */
export function CallWorkView({
  titles,
  name,
  onOpenChat,
}: {
  titles: readonly string[];
  name: string;
  onOpenChat: () => void;
}) {
  const shown = titles.slice(0, CALL_ENDED_TITLES);
  const more = titles.length - shown.length;
  const lines = [...shown, ...(more > 0 ? [`and ${more} more`] : [])];
  return (
    <View style={styles.box}>
      <View accessible accessibilityLabel={[WORK_COPY.callEnded, ...lines].join('. ')}>
        <Text style={[type.caption, styles.heading]}>{WORK_COPY.callEnded}</Text>
        {shown.map((title, index) => (
          <Text key={index} numberOfLines={2} style={[type.body, styles.title]}>
            {title}
          </Text>
        ))}
        {more > 0 && <Text style={[type.body, styles.heading]}>{lines[lines.length - 1]}</Text>}
      </View>
      <View style={styles.open}>
        <TextButton
          label={WORK_COPY.openChat}
          accessibilityHint={`Opens your chat with ${name}`}
          onPress={onOpenChat}
        />
      </View>
    </View>
  );
}

/** Shows itself once the list arrives, if the agent wrote anything down; the screen never waits. */
export function CallWork({ agent, callId }: { agent: Pick<Agent, 'id' | 'name'>; callId: string }) {
  const reducedMotion = useReducedMotion();
  const tasks = tasksOfCall(useAgentTasks(agent.id), callId);
  if (!tasks.length) return null;
  return (
    <Animated.View
      entering={reducedMotion ? undefined : FadeIn.duration(200)}
      style={styles.container}
    >
      <CallWorkView
        titles={tasks.map((task) => task.title)}
        name={agent.name}
        onOpenChat={() =>
          router.push({ pathname: '/chats/[agentId]', params: { agentId: agent.id } })
        }
      />
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  container: { width: '100%' },
  box: { width: '100%', gap: space.xs },
  heading: { color: palette.textSecondary },
  title: { color: palette.textPrimary, marginTop: space.xs },
  // The button's own padding is taken back, so its words line up with the titles.
  open: { alignItems: 'flex-start', marginLeft: -space.sm },
});
