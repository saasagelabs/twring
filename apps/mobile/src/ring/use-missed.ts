import { useEffect, useMemo, useSyncExternalStore } from 'react';

import { loadMissedSeen, missedSnapshot, subscribeMissed } from './missed-seen';
import { unseenMissedAll } from './missed-store';

/** Agents with an unseen missed call, and how many unseen missed calls there are in all. */
export function useUnseenMissed(): { agents: ReadonlySet<string>; count: number } {
  useEffect(() => {
    void loadMissedSeen();
  }, []);
  const { entries, seen } = useSyncExternalStore(subscribeMissed, missedSnapshot);
  return useMemo(() => {
    const unseen = unseenMissedAll(entries, seen);
    return { agents: new Set(unseen.map((entry) => entry.agent_id)), count: unseen.length };
  }, [entries, seen]);
}
