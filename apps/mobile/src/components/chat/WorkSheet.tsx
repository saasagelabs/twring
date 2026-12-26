import type { Task } from '@twring/contracts';
import { useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { apiErrorCopy, type ErrorCopy } from '@/api/errors';
import { ErrorNotice } from '@/components/ErrorNotice';
import { GhostButton } from '@/components/GhostButton';
import { PrimaryButton } from '@/components/PrimaryButton';
import { Sheet } from '@/components/Sheet';
import { TextButton } from '@/components/TextButton';
import { space, type, usePalette } from '@/theme/tokens';
import {
  stopRequest,
  TASK_ACTION_LABELS,
  taskActions,
  taskGroups,
  taskMeta,
  WORK_COPY,
  workTitle,
  type TaskAction,
} from '@/threads/tasks';

import { TaskRow } from './TaskRow';

/**
 * What the sheet shows. One sheet changes its content: a second one opened over it would not
 * appear on an iPhone while the first is still closing.
 */
export type WorkView =
  { step: 'list' } | { step: 'task' | 'ask_stop'; taskId: string; fromList: boolean };

export interface WorkSheetContentProps {
  name: string;
  tasks: readonly Task[];
  now: Date;
  view: WorkView;
  onView: (view: WorkView | undefined) => void;
  /** The message whose answer is running now, if any. */
  runningMessageId?: string;
  onCall?: boolean;
  onAction: (action: TaskAction, task: Task) => void;
  /** Remove is on its way. */
  busy?: boolean;
  error?: ErrorCopy;
}

/** The sheet's inside: the list, one task with its actions, or the stop question. */
export function WorkSheetContent({
  name,
  tasks,
  now,
  view,
  onView,
  runningMessageId,
  onCall = false,
  onAction,
  busy = false,
  error,
}: WorkSheetContentProps) {
  const palette = usePalette();
  const task = view.step === 'list' ? undefined : tasks.find((entry) => entry.id === view.taskId);
  if (view.step === 'list' || !task) {
    // A task that left the list while its actions were open leads back to what is still there.
    const groups = taskGroups(tasks);
    if (!groups.length)
      return <Text style={[type.body, { color: palette.textSecondary }]}>{WORK_COPY.empty}</Text>;
    return (
      <View style={styles.groups}>
        {groups.map((group) => (
          <View key={group.key}>
            <Text
              accessibilityRole="header"
              style={[
                type.sectionLabel,
                { color: group.key === 'needs_you' ? palette.accent : palette.textSecondary },
              ]}
            >
              {group.label}
            </Text>
            {group.tasks.map((entry) => (
              <TaskRow
                key={entry.id}
                task={entry}
                now={now}
                onPress={() => onView({ step: 'task', taskId: entry.id, fromList: true })}
              />
            ))}
          </View>
        ))}
      </View>
    );
  }
  if (view.step === 'ask_stop')
    return (
      <View style={styles.block}>
        <Text style={[type.body, { color: palette.textSecondary }]}>
          {name} will get this message from you:
        </Text>
        <Text style={[type.body, { color: palette.textPrimary }]}>{stopRequest(task.title)}</Text>
        <View style={styles.actions}>
          <PrimaryButton
            label={TASK_ACTION_LABELS.ask_stop}
            onPress={() => onAction('ask_stop', task)}
          />
          <TextButton label="Cancel" onPress={() => onView({ ...view, step: 'task' })} />
        </View>
      </View>
    );
  const [main, ...others] = taskActions(task, { now: now.getTime(), runningMessageId, onCall });
  return (
    <View style={styles.block}>
      <Text accessibilityRole="header" style={[type.bodyEmphasis, { color: palette.textPrimary }]}>
        {task.title}
      </Text>
      {!!task.note && (
        <Text style={[type.body, { color: palette.textSecondary }]}>{task.note}</Text>
      )}
      <Text style={[type.caption, { color: palette.textTertiary }]}>
        {taskMeta(task, now, true)}
      </Text>
      {error !== undefined && <ErrorNotice error={error} />}
      <View style={styles.actions}>
        <PrimaryButton
          label={TASK_ACTION_LABELS[main]}
          disabled={busy}
          onPress={() => onAction(main, task)}
        />
        {others.map((action) => (
          <GhostButton
            key={action}
            label={TASK_ACTION_LABELS[action]}
            tone={action === 'remove' ? 'danger' : 'neutral'}
            disabled={busy}
            onPress={() =>
              action === 'ask_stop' ? onView({ ...view, step: 'ask_stop' }) : onAction(action, task)
            }
          />
        ))}
        {view.fromList && (
          <TextButton
            label={WORK_COPY.back}
            disabled={busy}
            onPress={() => onView({ step: 'list' })}
          />
        )}
      </View>
    </View>
  );
}

/** The agent's work list, opened from the bar, or one task of it from a call's card. */
export function WorkSheet({
  view,
  onView,
  onOpen,
  onFix,
  onStop,
  onAskToStop,
  onRemove,
  ...rest
}: Omit<WorkSheetContentProps, 'view' | 'onAction' | 'busy' | 'error'> & {
  /** Undefined while the sheet is closed. */
  view: WorkView | undefined;
  onOpen: (task: Task) => void;
  onFix: (task: Task) => void;
  /** Stops the running answer to this message, as Stop above the message box does. */
  onStop: (messageId: string) => void;
  onAskToStop: (task: Task) => void;
  onRemove: (task: Task) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ErrorCopy>();
  const show = (next: WorkView | undefined) => {
    setError(undefined);
    onView(next);
  };
  const open = view !== undefined;
  const latest = useRef(view);
  /** One choice each time the sheet opens: a quick second tap must not send twice. */
  const acted = useRef(false);
  useEffect(() => {
    latest.current = view;
  }, [view]);
  useEffect(() => {
    if (open) acted.current = false;
  }, [open]);
  const act = (action: TaskAction, task: Task) => {
    if (acted.current) return;
    acted.current = true;
    if (action === 'remove') {
      const back: WorkView | undefined =
        view?.step !== 'list' && view?.fromList ? { step: 'list' } : undefined;
      // The sheet may have been closed meanwhile (a call came in): the answer must not open it.
      const stillHere = () =>
        latest.current !== undefined &&
        latest.current.step !== 'list' &&
        latest.current.taskId === task.id;
      setError(undefined);
      setBusy(true);
      onRemove(task)
        .then(
          () => {
            if (stillHere()) show(back);
          },
          (reason: unknown) => {
            if (stillHere()) setError(apiErrorCopy(reason));
          },
        )
        .finally(() => {
          acted.current = false;
          setBusy(false);
        });
      return;
    }
    show(undefined);
    if (action === 'open') onOpen(task);
    else if (action === 'fix') onFix(task);
    else if (action === 'ask_stop') onAskToStop(task);
    else if (task.source?.kind === 'message') onStop(task.source.message_id);
  };
  // A task that left the list while its actions were open: the sheet shows the list again, or
  // closes when it was opened from a call's card.
  const gone =
    view !== undefined &&
    view.step !== 'list' &&
    !rest.tasks.some((task) => task.id === view.taskId);
  const closing = gone && !view.fromList;
  useEffect(() => {
    if (closing) onView(undefined);
  }, [closing, onView]);
  // A call that starts turns the message box off, and the question with it.
  const shown: WorkView | undefined =
    view?.step === 'ask_stop' && rest.onCall ? { ...view, step: 'task' } : view;
  const title =
    shown?.step === 'list' || gone
      ? workTitle(rest.name)
      : shown?.step === 'ask_stop'
        ? `Ask ${rest.name} to stop this?`
        : undefined;
  return (
    <Sheet
      visible={open && !closing}
      title={title}
      onClose={() => {
        if (!busy) show(undefined);
      }}
    >
      {shown !== undefined && !closing && (
        <WorkSheetContent
          {...rest}
          view={shown}
          onView={show}
          onAction={act}
          busy={busy}
          error={error}
        />
      )}
    </Sheet>
  );
}

const styles = StyleSheet.create({
  groups: { gap: space.lg },
  block: { gap: space.sm },
  actions: { gap: space.sm, paddingTop: space.lg },
});
