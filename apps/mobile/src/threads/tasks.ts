import { isOpenTask, type Task, type TaskState, type ThreadMessage } from '@twring/contracts';

import { COMPOSER_LIMIT } from '../components/chat/composer-state';

/** The work list's words and rules (ADR-064). The agent writes the list; the phone only shows it. */

/** An open task the agent said nothing about for this long says so. */
export const STALE_AFTER_MS = 60 * 60_000;
const TITLE_CHARS = 140;

export const WORK_COPY = {
  empty: 'Nothing here now.',
  onCall: 'Written down on this call',
  back: 'Back to the list',
} as const;

export type TaskGroupKey = 'needs_you' | 'working' | 'done';
export const GROUP_LABELS: Record<TaskGroupKey, string> = {
  needs_you: 'Needs you',
  working: 'Working',
  done: 'Done',
};
export const STATE_LABELS: Record<TaskState, string> = { ...GROUP_LABELS, stopped: 'Stopped' };

export interface TaskGroup {
  key: TaskGroupKey;
  label: string;
  tasks: Task[];
}

export const workTitle = (name: string) => `${name}'s work`;

/** Needs you, Working, Done; empty groups are left out. Stopped tasks sit with the done ones. */
export function taskGroups(tasks: readonly Task[]): TaskGroup[] {
  const groupOf = (task: Task): TaskGroupKey => (task.state === 'stopped' ? 'done' : task.state);
  return (['needs_you', 'working', 'done'] as const).flatMap((key) => {
    const found = tasks.filter((task) => groupOf(task) === key);
    return found.length ? [{ key, label: GROUP_LABELS[key], tasks: found }] : [];
  });
}

export interface WorkBarPart {
  key: TaskGroupKey | 'silent';
  text: string;
}

const BAR_WORDS: Record<Exclude<WorkBarPart['key'], 'needs_you'>, string> = {
  working: 'working',
  silent: 'no update',
  done: 'done',
};

/**
 * What the bar says: "1 needs you", "2 working", "1 no update", "3 done", without the zeros. Work
 * the agent has said nothing about for a while is not called working: it may have been forgotten.
 */
export function workBarParts(tasks: readonly Task[], now: number): WorkBarPart[] {
  return taskGroups(tasks).flatMap(({ key, tasks: found }): WorkBarPart[] => {
    if (key === 'needs_you')
      return [{ key, text: `${found.length} ${found.length === 1 ? 'needs' : 'need'} you` }];
    const silent = key === 'working' ? found.filter((task) => isStale(task, now)).length : 0;
    return [
      { key, count: found.length - silent },
      { key: 'silent' as const, count: silent },
    ].flatMap((part) =>
      part.count === 0 ? [] : [{ key: part.key, text: `${part.count} ${BAR_WORDS[part.key]}` }],
    );
  });
}

export function isStale(task: Pick<Task, 'state' | 'updated_at'>, now: number): boolean {
  return isOpenTask(task.state) && now - Date.parse(task.updated_at) >= STALE_AFTER_MS;
}

/** The time as this phone writes it, with the date in front when it was not today. */
export function phoneTime(iso: string, now: Date, locale?: string): string {
  const date = new Date(iso);
  const time = date.toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' });
  if (date.toDateString() === now.toDateString()) return time;
  return `${date.toLocaleDateString(locale, { day: 'numeric', month: 'short' })}, ${time}`;
}

/** The small line under a task: its state when no heading says it, then when it last moved. */
export function taskMeta(task: Task, now: Date, withState: boolean, locale?: string): string {
  const time = phoneTime(task.updated_at, now, locale);
  const when = isStale(task, now.getTime()) ? `No update since ${time}` : time;
  return withState || task.state === 'stopped' ? `${STATE_LABELS[task.state]} · ${when}` : when;
}

export type TaskAction = 'open' | 'fix' | 'stop' | 'ask_stop' | 'remove';
export const TASK_ACTION_LABELS: Record<TaskAction, string> = {
  open: 'Open in chat',
  fix: 'Fix this',
  stop: 'Stop',
  ask_stop: 'Ask to stop',
  remove: 'Remove',
};

/** What a task's row offers; the first is the main button. */
export function taskActions(
  task: Task,
  options: {
    now: number;
    /** The message whose answer is running now, if any. */
    runningMessageId?: string;
    /** On a call with this agent: the message box is off, so nothing that writes to it. */
    onCall?: boolean;
  },
): TaskAction[] {
  const actions: TaskAction[] = ['open'];
  if (!options.onCall) actions.push('fix');
  if (task.state === 'working') {
    if (
      task.source?.kind === 'message' &&
      options.runningMessageId !== undefined &&
      task.source.message_id === options.runningMessageId
    )
      actions.push('stop');
    else if (!options.onCall) actions.push('ask_stop');
  }
  if (!isOpenTask(task.state) || isStale(task, options.now)) actions.push('remove');
  return actions;
}

/**
 * The agent's title inside a message from the person: one line, no double quotes or hidden
 * characters, so it cannot end its own quotation, and at most 140 characters.
 */
export function quotedTitle(title: string): string {
  const clean = title
    .replace(/["\u201C-\u201F\u00AB\u00BB\u2033\u2036\u301D-\u301F\uFF02]/g, '')
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/[\u061C\u200B\u200E\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  // Never half of an emoji.
  return clean
    .slice(0, TITLE_CHARS)
    .replace(/[\uD800-\uDBFF]$/, '')
    .trim();
}

export const stopRequest = (title: string) => `Please stop this: "${quotedTitle(title)}"`;

/** The message box after "Fix this": the task named in front, whatever was typed kept after it. */
export function fixDraft(title: string, draft: string): string {
  const about = `About "${quotedTitle(title)}": `;
  // Tapped twice, or no room left: what the person typed is never cut.
  if (draft.startsWith(about) || about.length + draft.length > COMPOSER_LIMIT) return draft;
  return about + draft;
}

/** The one line on the call-ended screen. */
export const callEndedLine = (titles: readonly string[]) =>
  titles.length === 1 ? `Written down: ${titles[0]}` : `${titles.length} things written down`;

export function tasksOfCall(tasks: readonly Task[], callId: string): Task[] {
  return tasks.filter((task) => task.source?.kind === 'call' && task.source.call_id === callId);
}

/** The message or call card a task came from, when it is known. */
export function taskMessageId(task: Task, messages: readonly ThreadMessage[]): string | undefined {
  const { source } = task;
  if (source?.message_id !== undefined) return source.message_id;
  if (source?.kind !== 'call') return undefined;
  // The list may have been read just before the call's card was made.
  return messages.find((m) => m.kind === 'call' && m.call_id === source.call_id)?.id;
}
