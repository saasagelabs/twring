import { useState, useSyncExternalStore } from 'react';

import { twringApi } from '@/api';
import {
  createPlannedRing,
  type PlannedRingModel,
  type PlannedRingState,
} from '@/call/planned-ring-model';
import { useFocusRefresh } from '@/hooks/foreground';

const OFF: PlannedRingState = { phase: 'off', planned: null, quiet: null, busy: false };
const noSubscribe = () => () => undefined;
const readOff = () => OFF;

export interface PlannedRingView {
  state: PlannedRingState;
  /** Undefined when this screen shows no planned ring at all. */
  model: PlannedRingModel | undefined;
}

/**
 * What is planned with this agent, read again when the screen comes back into view. The agent is
 * the one the screen opened with; undefined for none. `settleMs` as in `createPlannedRing`.
 */
export function usePlannedRing(agentId: string | undefined, settleMs?: number): PlannedRingView {
  const [model] = useState(() => {
    const api = twringApi();
    if (agentId === undefined || api === undefined) return undefined;
    return createPlannedRing({ agentId, api, ...(settleMs !== undefined && { settleMs }) });
  });
  const state = useSyncExternalStore(model?.subscribe ?? noSubscribe, model?.getState ?? readOff);
  useFocusRefresh(() => model?.load());
  return { state, model };
}
