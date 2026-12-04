import type { HistoryEntry, MissedInviteHistoryItem } from './protocol';

/** When missed calls were last seen: all of them, or one agent's (epoch ms). */
export interface MissedSeen {
  all?: number;
  agents: Readonly<Record<string, number>>;
}

export const NOTHING_SEEN: MissedSeen = { agents: {} };

const positive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0;

/** The stored record; an older build stored one "seen all at" timestamp under another key. */
export function parseMissedSeen(stored: string | null, legacy: string | null): MissedSeen {
  if (stored !== null) {
    try {
      const value: unknown = JSON.parse(stored);
      if (typeof value === 'object' && value !== null) {
        const record = value as { all?: unknown; agents?: unknown };
        const agents: Record<string, number> = {};
        if (typeof record.agents === 'object' && record.agents !== null)
          for (const [id, at] of Object.entries(record.agents as Record<string, unknown>))
            if (positive(at)) agents[id] = at;
        return positive(record.all) ? { all: record.all, agents } : { agents };
      }
    } catch {
      return NOTHING_SEEN;
    }
    return NOTHING_SEEN;
  }
  const old = legacy === null ? NaN : Number(legacy);
  return positive(old) ? { all: old, agents: {} } : NOTHING_SEEN;
}

function isMissed(entry: HistoryEntry): entry is MissedInviteHistoryItem {
  return entry.kind === 'missed_invite';
}

export function isMissedSeen(entry: MissedInviteHistoryItem, seen: MissedSeen): boolean {
  const at = Date.parse(entry.started_at);
  const mark = Math.max(seen.all ?? 0, seen.agents[entry.agent_id] ?? 0);
  return at <= mark;
}

/** Every missed ring not seen yet, newest first. */
export function unseenMissedAll(
  entries: readonly HistoryEntry[],
  seen: MissedSeen,
): MissedInviteHistoryItem[] {
  return entries
    .filter(isMissed)
    .filter((entry) => Number.isFinite(Date.parse(entry.started_at)))
    .filter((entry) => !isMissedSeen(entry, seen))
    .sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at));
}

/** The later of the phone's clock and a server time, so a server ahead of the phone is still seen. */
function latest(now: number, entries: readonly HistoryEntry[], agentId?: string): number {
  let at = now;
  for (const entry of entries) {
    if (!isMissed(entry) || (agentId !== undefined && entry.agent_id !== agentId)) continue;
    const started = Date.parse(entry.started_at);
    if (Number.isFinite(started) && started > at) at = started;
  }
  return at;
}

export function seeAgent(
  seen: MissedSeen,
  agentId: string,
  now: number,
  entries: readonly HistoryEntry[] = [],
): MissedSeen {
  return { ...seen, agents: { ...seen.agents, [agentId]: latest(now, entries, agentId) } };
}

export function seeAll(
  seen: MissedSeen,
  now: number,
  entries: readonly HistoryEntry[] = [],
): MissedSeen {
  const at = latest(now, entries);
  const agents: Record<string, number> = {};
  for (const [id, mark] of Object.entries(seen.agents)) if (mark > at) agents[id] = mark;
  return { all: at, agents };
}
