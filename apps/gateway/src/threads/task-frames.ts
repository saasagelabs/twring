import type { ThreadSocketFrame } from '@twring/contracts';

import { systemScheduler, type Scheduler } from '../calls/scheduler';

/** At most one `tasks.changed` per person and agent in this time. */
export const TASK_FRAME_GAP_MS = 2_000;

/**
 * Tells a person's phones that an agent's work list changed (ADR-064). Every phone answers with a
 * fetch, so an agent that updates often is thinned out: the first change goes at once, and changes
 * within the gap after a frame become one more frame at its end.
 */
export class TaskFrames {
  /** Agents within the gap after a frame, by person. */
  private readonly gaps = new Map<string, Map<string, { again: boolean; cancel: () => void }>>();

  constructor(
    private readonly notify: (userId: string, frame: ThreadSocketFrame) => void,
    private readonly scheduler: Scheduler = systemScheduler,
  ) {}

  changed(userId: string, agentId: string): void {
    const gap = this.gaps.get(userId)?.get(agentId);
    if (gap) gap.again = true;
    else this.send(userId, agentId);
  }

  private send(userId: string, agentId: string): void {
    const agents =
      this.gaps.get(userId) ?? new Map<string, { again: boolean; cancel: () => void }>();
    this.gaps.set(userId, agents);
    const gap = {
      again: false,
      cancel: this.scheduler.setTimeout(() => {
        this.clear(userId, agentId);
        if (gap.again) this.send(userId, agentId);
      }, TASK_FRAME_GAP_MS),
    };
    agents.set(agentId, gap);
    this.notify(userId, { type: 'tasks.changed', agent_id: agentId });
  }

  /** Drops frames still to come: of one agent, of a person, or all of them (shutdown). */
  clear(userId?: string, agentId?: string): void {
    for (const [user, agents] of this.gaps) {
      if (userId !== undefined && user !== userId) continue;
      for (const [agent, gap] of agents) {
        if (agentId !== undefined && agent !== agentId) continue;
        gap.cancel();
        agents.delete(agent);
      }
      if (agents.size === 0) this.gaps.delete(user);
    }
  }
}
