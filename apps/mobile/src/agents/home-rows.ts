import type { Agent, ThreadSummary } from '@twring/contracts';

import { isAiApp } from './ai-app';
import { rowLine, rowTime } from '../threads/presentation';

export type HomeRowAction = 'call' | 'help' | 'chat';

export const CONNECT_ANOTHER = 'Connect another agent';
export const CONNECT_FIRST = 'Connect an agent';
export const BROKEN_BUILD =
  "This copy of Twring can't start. Install the latest version from the store.";

/** The offline line says where to look: the computer, or the agent's web address. */
export function offlineLine(agent: Agent): string {
  return agent.protocol === 'cord-connector'
    ? 'Offline: check your computer is on'
    : "Its web address isn't answering";
}

/** The agent's computer is away or no longer linked. A web address reports nothing. */
export const isOffline = (agent: Agent): boolean =>
  agent.connector_online === false || agent.connector_removed === true;

export interface HomeRow {
  line: string;
  /** A status or next step may wrap to two lines; a chat preview stays on one. */
  lineLines: 1 | 2;
  lineTone: 'secondary' | 'accent' | 'danger' | 'working';
  time: string;
  unread: number;
  offline: boolean;
  aiApp: boolean;
  /** What the right column offers: a call, help for an offline agent, or the chat. */
  action: HomeRowAction;
  /** Whether the agent has a missed ring the owner has not seen. */
  missed: boolean;
  accessibilityLabel: string;
}

/** One Home row: the line under the name, its tone, the badge and the call column. */
export function homeRow(
  agent: Agent,
  thread: ThreadSummary | undefined,
  unseenMissedAgents: ReadonlySet<string>,
  chatsOff: boolean,
  now: Date = new Date(),
  /** A private chat's opened last-message preview, when the phone has one. */
  opened?: string,
): HomeRow {
  const offline = isOffline(agent);
  const aiApp = isAiApp(agent);
  const missed = unseenMissedAgents.has(agent.id);
  let line: string;
  let lineTone: HomeRow['lineTone'];
  if (missed) {
    line = 'Missed call';
    lineTone = 'danger';
  } else if (chatsOff) {
    line = offline ? offlineLine(agent) : 'Ready to call';
    lineTone = 'secondary';
  } else {
    const preview = rowLine(thread?.last_message, opened);
    line = preview.text;
    lineTone =
      line === 'Working…' ? 'working' : preview.tone === 'normal' ? 'secondary' : preview.tone;
  }
  const time = rowTime(thread?.last_message_at ?? agent.updated_at, now);
  const unread = thread?.unread ?? 0;
  return {
    line,
    lineLines: missed || chatsOff ? 2 : 1,
    lineTone,
    time,
    unread,
    offline,
    aiApp,
    action: aiApp ? 'chat' : offline ? 'help' : 'call',
    missed,
    accessibilityLabel: `${agent.name}, ${aiApp ? 'AI app' : offline ? 'offline' : 'online'}, ${unread} unread, ${line}, ${time}`,
  };
}
