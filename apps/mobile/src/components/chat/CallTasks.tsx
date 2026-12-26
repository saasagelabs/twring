import type { Task } from '@twring/contracts';
import { StyleSheet, Text, View } from 'react-native';

import { WORK_COPY } from '@/threads/tasks';
import { type, usePalette } from '@/theme/tokens';

import { TaskRow } from './TaskRow';

/** Inside a call's card: what the agent wrote down on that call. Nothing when it wrote nothing. */
export function CallTasks({
  tasks,
  now,
  onOpen,
}: {
  tasks: readonly Task[];
  now: Date;
  onOpen: (task: Task) => void;
}) {
  const palette = usePalette();
  if (!tasks.length) return null;
  return (
    <View style={[styles.box, { borderColor: palette.border }]}>
      <Text accessibilityRole="header" style={[type.caption, { color: palette.textSecondary }]}>
        {WORK_COPY.onCall}
      </Text>
      {tasks.map((task) => (
        <TaskRow key={task.id} task={task} now={now} showState onPress={() => onOpen(task)} />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  box: {
    alignSelf: 'stretch',
    borderTopWidth: StyleSheet.hairlineWidth,
    marginHorizontal: 18,
    paddingTop: 12,
    paddingBottom: 6,
  },
});
