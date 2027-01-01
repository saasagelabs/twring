import { AFTER_CALL_JOBS_FEATURE } from '@twring/contracts';

import type { WorkReach } from '../conversation/presence';
import type { RingService } from '../ring/service';
import type { AgentRecord, AgentRepository } from '../store/repositories';
import type { ThreadService } from '../threads/service';

/** Work that outlives a call is stopped by the computer after 30 minutes (ADR-030). */
const WORK_AFTER_CALL_MAX_MS = 30 * 60_000;
/** With less calling time left than this, a ring could come to someone who cannot answer it. */
const MIN_SECONDS_LEFT = 60;

export interface WorkReachCall {
  userId: string;
  agentId: string;
  /** Calling seconds left if the call ended now; Infinity without a limit. */
  secondsLeft: number;
}

export interface WorkReachOptions {
  /** The person's own agents; one that another person shares with them is not found. */
  agents: Pick<AgentRepository, 'get'>;
  /** Whether the agent's computer, connected now, said that it has this feature. */
  computerSupports(record: AgentRecord, feature: string): boolean;
  /** Undefined without chats: nothing could be delivered. */
  threads(): Pick<ThreadService, 'isPrivate'> | undefined;
  ring(): Pick<RingService, 'workReach'>;
}

/**
 * Whether a person may be told that they can hang up (ADR-028): how the work an agent goes on with
 * after the call reaches them, or undefined when it might not.
 */
export function createWorkReach(
  options: WorkReachOptions,
): (call: WorkReachCall) => Promise<WorkReach | undefined> {
  return async ({ userId, agentId, secondsLeft }) => {
    const threads = options.threads();
    const record = await options.agents.get(userId, agentId);
    if (threads === undefined || record?.protocol !== 'cord-connector') return undefined;
    // Every connector and Hermes plugin that says this also finishes a call's work after the hang-up
    // and delivers it, a failure too: that came first (ADR-030, 2027-01-01). Older ones do not say it.
    if (!options.computerSupports(record, AFTER_CALL_JOBS_FEATURE)) return undefined;
    if (await threads.isPrivate(userId, agentId)) return undefined;
    const reach = await options.ring().workReach(userId, agentId, WORK_AFTER_CALL_MAX_MS);
    return reach === 'ring' && secondsLeft < MIN_SECONDS_LEFT ? undefined : reach;
  };
}
