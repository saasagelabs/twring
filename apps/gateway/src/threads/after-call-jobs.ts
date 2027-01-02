import { randomUUID } from 'node:crypto';

import type { TwringAgentAdapter } from '@twring/agent-adapter';
import { AFTER_CALL_JOBS_FEATURE } from '@twring/contracts';

import type { AgentFactory } from '../calls/agents';
import type { Scheduler } from '../calls/scheduler';
import { toSafeError } from '../redact';
import { closeBounded } from '../ring/quiet-turn';
import type { AgentRecord, AgentRepository } from '../store/repositories';

import type { AfterCallSent, ThreadService } from './service';

/** From the end of the call to the first look: the agent may still be writing its last line. */
export const AFTER_CALL_DELAY_MS = 20_000;
/** After a restart, so that computers can connect again first. */
export const AFTER_CALL_RECOVER_MS = 60_000;
/** How soon to look again at a computer that is off, or while another call goes on. */
export const AFTER_CALL_LOOK_MS = 60_000;
export const AFTER_CALL_BUSY_LOOK_MS = 30_000;
/** How long after the call a computer that is off is waited for; after a restart too. */
export const AFTER_CALL_OFFLINE_MAX_MS = 30 * 60_000;
/** Work that outlives a call is stopped by the computer after 30 minutes (ADR-030). */
export const AFTER_CALL_BUSY_MAX_MS = 31 * 60_000;
/** The whole of asking an agent whether it is busy. */
const PROBE_MS = 10_000;

export interface AfterCallJobsOptions {
  threads: Pick<ThreadService, 'callsLeftOpen' | 'openAfterCall' | 'sendAfterCall'>;
  /** The person's own agents; one that another person shares with them is not found. */
  agents: Pick<AgentRepository, 'get'>;
  /** A server agent other people use too. */
  isShared?(record: AgentRecord): Promise<boolean>;
  agentFactory(userId: string, record: AgentRecord, control?: boolean): AgentFactory;
  agentStatus(userId: string, record: AgentRecord): 'online' | 'offline' | 'agent_missing';
  /** Whether the agent's computer, connected now, said that it has this feature. */
  computerSupports(record: AgentRecord, feature: string): boolean;
  hasLiveCallToAgent(userId: string, agentId: string): boolean;
  scheduler: Pick<Scheduler, 'setTimeout'>;
  now?: () => Date;
  logger: {
    info(obj: Record<string, unknown>, msg: string): void;
    warn(obj: Record<string, unknown>, msg: string): void;
  };
}

type Outcome =
  | 'sent'
  | 'none'
  | 'private'
  | 'shared'
  | 'ai_app'
  | 'agent_gone'
  | 'not_supported'
  | 'offline_gave_up'
  | 'busy_gave_up';

/** One person's calls with one agent whose open jobs the agent was not yet asked to do. */
interface Watch {
  userId: string;
  agentId: string;
  callIds: string[];
  /** When the last of them ended (epoch ms). */
  since: number;
  /** Goes up with each call that ends: a look that began before it stops. */
  round: number;
  cancelTimer?: () => void;
  probe?: AbortController;
}

const keyOf = (userId: string, agentId: string) => `${userId}\0${agentId}`;

/**
 * The jobs a call left open (ADR-084): shortly after the call Twring gives them to the agent once,
 * as a message in the chat that says it is from Twring. Everything here is a timer in memory; that a
 * call was dealt with is in the database, written together with the message, so neither a restart nor
 * another call makes a second one. Twring never changes a task, and nothing here can hold up a call.
 */
export class AfterCallJobs {
  private readonly now: () => Date;
  private readonly watches = new Map<string, Watch>();
  private readonly background = new Set<Promise<void>>();
  private closed = false;

  constructor(private readonly options: AfterCallJobsOptions) {
    this.now = options.now ?? (() => new Date());
  }

  /** A call ended (`CallRegistry` `onCallOver`). Nothing to do for one the person was not on. */
  callOver(call: { ownerId: string; agentId?: string; callId?: string }): void {
    if (call.agentId === undefined || call.callId === undefined) return;
    this.watch(call.ownerId, call.agentId, call.callId, this.now().getTime(), AFTER_CALL_DELAY_MS);
  }

  /** Takes up the calls that ended shortly before a restart. Never throws. */
  recover(): void {
    try {
      const since = new Date(this.now().getTime() - AFTER_CALL_OFFLINE_MAX_MS);
      for (const call of this.options.threads.callsLeftOpen(since))
        this.watch(
          call.userId,
          call.agentId,
          call.callId,
          Date.parse(call.endedAt),
          AFTER_CALL_RECOVER_MS,
        );
    } catch (error) {
      this.failed(error);
    }
  }

  /** The chat, the agent or the person is being deleted: nothing of theirs is waited for. */
  forget(userId: string, agentId?: string): void {
    for (const watch of [...this.watches.values()])
      if (watch.userId === userId && (agentId === undefined || watch.agentId === agentId))
        this.drop(watch);
  }

  /** Shutdown: no look starts from now on. `recover` takes up what was waiting. */
  close(): void {
    this.closed = true;
    for (const watch of [...this.watches.values()]) this.drop(watch);
  }

  /** Resolves once no look is under way. */
  async idle(): Promise<void> {
    while (this.background.size > 0) await Promise.allSettled([...this.background]);
  }

  private watch(userId: string, agentId: string, callId: string, endedAt: number, ms: number) {
    if (this.closed) return;
    const key = keyOf(userId, agentId);
    let watch = this.watches.get(key);
    if (watch === undefined) {
      watch = { userId, agentId, callIds: [], since: endedAt, round: 0 };
      this.watches.set(key, watch);
    }
    if (!watch.callIds.includes(callId)) watch.callIds.push(callId);
    watch.since = Math.max(watch.since, endedAt);
    watch.round += 1;
    watch.probe?.abort();
    this.arm(watch, ms);
  }

  private arm(watch: Watch, ms: number): void {
    watch.cancelTimer?.();
    watch.cancelTimer = this.options.scheduler.setTimeout(() => {
      watch.cancelTimer = undefined;
      const look = this.look(watch)
        .catch((error: unknown) => {
          this.failed(error, watch);
          this.drop(watch);
        })
        .finally(() => this.background.delete(look));
      this.background.add(look);
    }, ms);
  }

  private async look(watch: Watch): Promise<void> {
    const { userId, agentId } = watch;
    const { threads } = this.options;
    const { round } = watch;
    const current = () => this.holds(watch) && watch.round === round;

    const record = await this.options.agents.get(userId, agentId);
    const shared = record !== undefined && (await this.options.isShared?.(record)) === true;
    if (!current()) return;
    if (record === undefined) return this.end(watch, 'agent_gone');
    if (record.protocol === 'mcp-app') return this.end(watch, 'ai_app');
    if (shared) return this.end(watch, 'shared');
    // They are talking again: the jobs wait for the end of that call, with its own.
    if (this.options.hasLiveCallToAgent(userId, agentId))
      return this.arm(watch, AFTER_CALL_LOOK_MS);

    const open = threads.openAfterCall(userId, agentId, watch.callIds);
    if (open === 'private') return this.end(watch, 'private');
    if (open === 0) return this.end(watch, 'none');
    if (this.options.agentStatus(userId, record) !== 'online') return this.later(watch, 'offline');

    // One from before this cannot say that it still works on the call, so it is left alone.
    if (
      record.protocol === 'cord-connector' &&
      !this.options.computerSupports(record, AFTER_CALL_JOBS_FEATURE)
    )
      return this.end(watch, 'not_supported');

    const busy = await this.probe(watch, record);
    if (!current()) return;
    if (busy !== 'free') return this.later(watch, busy);

    // Looks at everything again at the moment it stores the message.
    const sent = await threads.sendAfterCall(userId, agentId, watch.callIds, current);
    this.settle(watch, current(), sent);
  }

  private settle(watch: Watch, current: boolean, sent: AfterCallSent): void {
    if (sent.kind === 'sent') {
      // Logged even when another call ended meanwhile. That call's own look goes on.
      this.log(watch, 'sent', sent.count);
      if (current) this.drop(watch);
      return;
    }
    if (!current) return;
    switch (sent.kind) {
      case 'on_call':
        return this.arm(watch, AFTER_CALL_LOOK_MS);
      case 'offline':
        return this.later(watch, 'offline');
      case 'private':
      case 'none':
        return this.end(watch, sent.kind);
      case 'moved_on':
        return;
      default: {
        const never: never = sent;
        return never;
      }
    }
  }

  /**
   * Asks the agent whether it still works on something, without a turn: the work of the call itself
   * may go on after it. An agent that does not say counts as free.
   */
  private async probe(watch: Watch, record: AgentRecord): Promise<'free' | 'busy' | 'offline'> {
    const { scheduler } = this.options;
    const controller = new AbortController();
    watch.probe = controller;
    const cancelTimer = scheduler.setTimeout(() => controller.abort(), PROBE_MS);
    const stopped = new Promise<never>((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(new Error('probe_stopped')), {
        once: true,
      });
    });
    stopped.catch(() => undefined);
    let adapter: TwringAgentAdapter | undefined;
    try {
      const callId = `after_call_${randomUUID()}`;
      // A control turn's adapter: a new conversation the owner asked for waits for a real turn.
      const made = this.options.agentFactory(watch.userId, record, true)(callId);
      made.then(
        (late) => {
          if (controller.signal.aborted && adapter === undefined)
            void late.close().catch(() => undefined);
        },
        () => undefined,
      );
      adapter = await Promise.race([made, stopped]);
      await Promise.race([
        adapter.connect({ callId, sessionId: watch.agentId }, controller.signal),
        stopped,
      ]);
      return adapter.busy === true ? 'busy' : 'free';
    } catch {
      // Gone, or not ready yet: the same as a computer that is off.
      return 'offline';
    } finally {
      cancelTimer();
      if (watch.probe === controller) watch.probe = undefined;
      await closeBounded(adapter, scheduler);
    }
  }

  private later(watch: Watch, why: 'offline' | 'busy'): void {
    const waited = this.now().getTime() - watch.since;
    if (waited >= (why === 'busy' ? AFTER_CALL_BUSY_MAX_MS : AFTER_CALL_OFFLINE_MAX_MS))
      return this.end(watch, `${why}_gave_up`);
    this.arm(watch, why === 'busy' ? AFTER_CALL_BUSY_LOOK_MS : AFTER_CALL_LOOK_MS);
  }

  private holds(watch: Watch): boolean {
    return !this.closed && this.watches.get(keyOf(watch.userId, watch.agentId)) === watch;
  }

  private end(watch: Watch, outcome: Outcome): void {
    this.log(watch, outcome, 0);
    this.drop(watch);
  }

  private drop(watch: Watch): void {
    watch.cancelTimer?.();
    watch.probe?.abort();
    const key = keyOf(watch.userId, watch.agentId);
    if (this.watches.get(key) === watch) this.watches.delete(key);
  }

  private log(watch: Watch, outcome: Outcome, count: number): void {
    this.options.logger.info(
      {
        event: 'after_call_jobs',
        agent_id: watch.agentId,
        call_id: watch.callIds.at(-1),
        calls: watch.callIds.length,
        outcome,
        count,
      },
      'after_call_jobs',
    );
  }

  private failed(error: unknown, watch?: Watch): void {
    this.options.logger.warn(
      {
        event: 'after_call_jobs',
        ...(watch && { agent_id: watch.agentId, call_id: watch.callIds.at(-1) }),
        outcome: 'failed',
        err: toSafeError(error),
      },
      'after_call_jobs',
    );
  }
}
