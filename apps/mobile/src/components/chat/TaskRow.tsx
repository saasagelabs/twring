import type { Task } from '@twring/contracts';
import { Pressable, StyleSheet, Text } from 'react-native';

import { taskMeta } from '@/threads/tasks';
import { space, type, usePalette } from '@/theme/tokens';

/** One task: its title, the agent's note, and when it last moved. The agent's words are plain text. */
export function TaskRow({
  task,
  now,
  showState = false,
  onPress,
}: {
  task: Task;
  now: Date;
  /** Where no heading says it (a call's card): the state in words. */
  showState?: boolean;
  onPress: () => void;
}) {
  const palette = usePalette();
  const meta = taskMeta(task, now, showState);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[task.title, task.note, meta].filter(Boolean).join('. ')}
      accessibilityHint="Shows what you can do with it"
      onPress={onPress}
      style={({ pressed }) => [styles.row, { opacity: pressed ? 0.7 : 1 }]}
    >
      <Text numberOfLines={2} style={[type.bodyEmphasis, { color: palette.textPrimary }]}>
        {task.title}
      </Text>
      {!!task.note && (
        <Text numberOfLines={2} style={[type.support, { color: palette.textSecondary }]}>
          {task.note}
        </Text>
      )}
      <Text
        style={[
          type.caption,
          {
            color: showState && task.state === 'needs_you' ? palette.accent : palette.textTertiary,
          },
        ]}
      >
        {meta}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: { minHeight: 56, justifyContent: 'center', gap: 2, paddingVertical: space.sm },
});
