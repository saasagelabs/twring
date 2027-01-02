import {
  inQuietHours,
  MAX_PLANNED_RINGS_PER_USER,
  parseConnectorEndpoint,
  PLANNED_RING_MAX_AHEAD_MS,
  PLANNED_RING_MIN_AHEAD_MS,
  sanitizeRingText,
  stripHangupMarkers,
  truncateRingText,
  type ConnectorEndpoint,
  type PlannedRing,
} from '@twring/contracts';

import type { AgentFactory } from '../calls/agents';
import type { Scheduler } from '../calls/scheduler';
import { toSafeError } from '../redact';
import type { AgentRecord, AgentRepository } from '../store/repositories';

import {
  newPlannedRingId,
  type PlannedRingRecord,
  type PlannedRingRepository,
} from './planned-store';
import { runQuietTurn } from './quiet-turn';
import type { RingBlock, RingLogger, RingService } from './service';
import type { InviteRecord, InviteRepository } from './store';

/** The agent is asked this long before the time, so that its line is there when the phone rings. */
export const PREP_LEAD_MS = 180_000;
/** Its whole turn. With a slow one the ring comes when the reply is there. */
export const PREP_TURN_MAX_MS = 270_000;
/** With less than this left the agent is not asked: its line would come too late. */
export const PREP_TURN_MIN_MS = 30_000;
/** A computer that wakes a little late still rings; later than this nothing does. */
export const LATE_MS = 15 * 60_000;
/** A server that was away longer than this says nothing about what it missed. */
export const FORGET_MS = 24 * 60 * 60_000;
/** How soon to look again: a computer that is off, a call, another ring. */
export const WAIT_POLL_MS = 15_000;

export const PLANNED_RING_PROMPT =
  '[Twring note, not typed by your owner. After your last call your owner asked you to ring them at this time. Twring will ring their phone in a few minutes. Reply with one short sentence, under 140 characters, for them to see while it rings and hear when they answer: the most useful thing you have for them, such as finished work, news, or something that waits on them. Use only what you already know or can check right now. Never invent anything. If you have nothing new, say so plainly and ask what is on for today. Plain words only: no markdown and no lists. Do not ring or message them yourself for this, and do not ask for approval.]';

export type NotRungWhy = RingBlock | 'agent_offline' | 'agent_failed' | 'ring_pending' | 'too_late';

/** What the missed-call card says. No clock time: the server does not know the phone's zone. */
export const NOT_RUNG_TEXT: Record<NotRungWhy, string> = {
  owner_unavailable: 'Did not ring as planned: Do Not Disturb or quiet hours was on.',
  no_minutes: 'Did not ring as planned: no voice minutes left.',
  no_ring_phone: 'Could not ring as planned: no phone is signed in that can ring.',
  ring_rate_limited: 'Did not ring as planned: it has rung 6 times in the last hour.',
  ring_pending: 'Could not ring as planned: your phone was busy.',
  agent_offline: 'Could not ring as planned: its computer was off.',
  agent_failed: 'Could not ring as planned: it did not answer in time.',
  too_late: 'Could not ring as planned: Twring was not available then.',
};

/** Ended without a word: the person is with the agent, or there is no agent to ring for. */
type DroppedWhy = 'called_agent' | 'agent_gone' | 'private';

/** The agent and the computer it runs on, or why it can no longer ring. */
type Found = { record: AgentRecord; computer: ConnectorEndpoint } | 'agent_gone' | 'private';

/** Plain words: no hang-up marker, markdown signs, control characters or line breaks. */
function plainWords(text: string): string {
  return sanitizeRingText(
    stripHangupMarkers(text)
      .replace(/^[ \t]*(?:(?:#{1,6}|[-*+]|\d{1,3}[.)])[ \t]+|>[ \t]?)+/gmu, '')
      .replace(/`+|\*\*|__/gu, ''),
  );
}

/** Where a sentence ends: Latin, Arabic and Indic marks before a space, Chinese and Japanese ones. */
const SENTENCE_END = /[.!?؟।](?= |$)|[。！？]/gu;
/** What a ring's reason holds. */
const LINE_MAX = 140;

/**
 * The ring's reason: the reply, or as many of its first sentences as fit ("Good morning." alone
 * would say nothing). Undefined when it has no words.
 */
export function plannedRingLine(reply: string): string | undefined {
  const plain = plainWords(reply);
  const ends = [...plain.matchAll(SENTENCE_END)].map((end) => end.index + 1);
  const whole = ends.findLast((end) => end <= LINE_MAX);
  const line =
    plain.length <= LINE_MAX || whole === undefined
      ? truncateRingText(plain, LINE_MAX, '…')
      : plain.slice(0, whole);
  return /[\p{L}\p{N}]/u.test(line) ? line : undefined;
}

/** What the agent said, and what the ring says of it. */
interface Said {
  line: string;
  /** The whole reply, when it is more than the line. */
  rest?: string;
}

/** A planned ring in this process: its timer, then its run. */
interface Plan {
  row: PlannedRingRecord;
  cancelTimer?: () => void;
  /** The run has begun: from here a call to the agent takes its place. */
  running: boolean;
  /** Cancelled, moved or dropped: whoever set it also removes the row. */
  over: boolean;
  /** Ends the wait it is in. */
  wake?: () => void;
  turn?: AbortController;
  /** The last ring placed or card written. Settles, never rejects. */
  writing?: Promise<void>;
}

/** A planned ring that rang, until it is answered or not. */
interface Rang {
  row: PlannedRingRecord;
  agentName: string;
  rest?: string;
  /** It waits for a call with another agent to end. */
  held: boolean;
}

export type PlanRefusal = 'bad_time' | 'quiet_hours' | 'unavailable' | 'limit';

export interface PlannedRingsOptions {
  store: PlannedRingRepository;
  ring: Pick<RingService, 'ring' | 'cancel' | 'whyNotAt' | 'cannotRing' | 'settings'>;
  invites: Pick<InviteRepository, 'list'>;
  /** The person's own agents. */
  agents: Pick<AgentRepository, 'get'>;
  /** The computer is still linked to this person. */
  computerLinked(userId: string, connectorId: string): Promise<boolean>;
  agentFactory(userId: string, record: AgentRecord, control?: boolean): AgentFactory;
  agentStatus(userId: string, record: AgentRecord): 'online' | 'offline' | 'agent_missing';
  hasLiveCallToAgent(userId: string, agentId: string): boolean;
  isPrivate(userId: string, agentId: string): Promise<boolean>;
  /** Leaves a missed-call card that says why, with its notification. */
  recordUnrung(userId: string, agentId: string, agentName: string, text: string): Promise<void>;
  /** Puts what the person did not hear in the chat, quietly. `key`: once only. */
  deliverRest(
    userId: string,
    agentId: string,
    agentName: string,
    text: string,
    key: string,
  ): Promise<void>;
  scheduler: Pick<Scheduler, 'setTimeout'>;
  now?: () => Date;
  logger: RingLogger;
}

/**
 * "Ring me tomorrow" (ADR-081): a person picks one time and their agent rings them then, once.
 * Shortly before, Twring asks the agent one fixed question; the start of the answer is the ring's
 * reason. The ring itself is an ordinary one, with every rule of `RingService`.
 *
 * It rings at most once: the row is claimed on disk before the agent is asked, a claimed row never
 * starts again after a restart, and whoever removes the row (a ring, a card, a cancel, a new time)
 * ends it. What the agent said is only in memory and never in a log.
 */
export class PlannedRings {
  private readonly now: () => Date;
  private readonly plans = new Map<string, Plan>();
  private readonly rang = new Map<string, Rang>();
  /** Rings that ended before `ring()` had even answered, while one is being placed. */
  private readonly settledEarly = new Map<string, InviteRecord>();
  private placing = 0;
  private readonly background = new Set<Promise<void>>();
  private closed = false;

  constructor(private readonly options: PlannedRingsOptions) {
    this.now = options.now ?? (() => new Date());
  }

  /** Takes up what was planned before a restart. A file it cannot read does not stop the server. */
  async recover(): Promise<void> {
    let rows: readonly PlannedRingRecord[] = [];
    try {
      rows = await this.options.store.all();
    } catch (error) {
      this.options.logger.warn(
        { event: 'planned_ring_failed', err: toSafeError(error) },
        'planned ring step failed',
      );
    }
    for (const row of rows) {
      try {
        const missedBy = this.now().getTime() - Date.parse(row.due_at);
        if (missedBy > FORGET_MS || (row.claimed_at !== undefined && (await this.rangSince(row))))
          await this.options.store.remove(row.id);
        else this.arm(row);
      } catch (error) {
        this.failed(row, error);
      }
    }
  }

  /** Whether this agent can ring this person at a time they pick, as far as is known now. */
  async canPlan(userId: string, record: AgentRecord): Promise<boolean> {
    return (
      record.user_id === userId &&
      (await this.computerOf(record)) !== undefined &&
      !(await this.options.isPrivate(userId, record.id)) &&
      (await this.options.ring.cannotRing(userId)) === undefined
    );
  }

  /** What the app shows: the planned ring, unless its agent can no longer ring at all. */
  async view(
    userId: string,
    record: AgentRecord,
  ): Promise<{ planned: PlannedRing | null; can_plan: boolean }> {
    let row = await this.options.store.get(userId, record.id);
    if (row !== undefined) {
      const found = await this.agentOf(row);
      if (typeof found === 'string') {
        await this.drop(row, found);
        row = undefined;
      }
    }
    const canPlan = await this.canPlan(userId, record);
    this.options.logger.info({
      event: 'planned_ring_offer',
      agent_id: record.id,
      can_plan: canPlan,
    });
    return { planned: row === undefined ? null : toPlannedRing(row), can_plan: canPlan };
  }

  /** Plans the ring, or moves the one there is. */
  async plan(
    userId: string,
    record: AgentRecord,
    dueAt: Date,
  ): Promise<{ planned: PlannedRing } | { refused: PlanRefusal }> {
    const now = this.now();
    const ahead = dueAt.getTime() - now.getTime();
    if (ahead < PLANNED_RING_MIN_AHEAD_MS || ahead > PLANNED_RING_MAX_AHEAD_MS)
      return { refused: 'bad_time' };
    const { quiet_hours: quiet } = await this.options.ring.settings(userId);
    if (inQuietHours(quiet, dueAt)) return { refused: 'quiet_hours' };
    if (!(await this.canPlan(userId, record))) return { refused: 'unavailable' };
    const saved = await this.options.store.put(
      {
        id: newPlannedRingId(),
        user_id: userId,
        agent_id: record.id,
        due_at: dueAt.toISOString(),
        created_at: now.toISOString(),
      },
      MAX_PLANNED_RINGS_PER_USER,
    );
    if (saved === 'limit') return { refused: 'limit' };
    if (saved.created) {
      // Only now: until the new time was saved, the old one still stood.
      const old = saved.replaced === undefined ? undefined : this.plans.get(saved.replaced);
      if (old !== undefined) this.end(old);
      this.arm(saved.record);
      this.options.logger.info({
        event: 'planned_ring_booked',
        agent_id: record.id,
        ahead_min: Math.round(ahead / 60_000),
        replaced: saved.replaced !== undefined,
      });
    }
    return { planned: toPlannedRing(saved.record) };
  }

  /**
   * Ends what this person planned, with one agent or all. When it resolves nothing of it rings any
   * more; a ring that had started ringing goes on, as any other.
   */
  async cancel(
    userId: string,
    agentId: string | undefined,
    by: 'owner' | 'agent_deleted' | 'data_deleted',
  ): Promise<number> {
    // The row first: a run asks for it right before it rings.
    const removed = await this.options.store.removeFor(userId, agentId);
    const mine = ({ row }: { row: PlannedRingRecord }) =>
      row.user_id === userId && (agentId === undefined || row.agent_id === agentId);
    const plans = [...this.plans.values()].filter(mine);
    for (const plan of plans) this.end(plan);
    await Promise.all(plans.map((plan) => plan.writing ?? Promise.resolve()));
    // One that waits for the person's other call has not rung yet.
    for (const [inviteId, rang] of [...this.rang])
      if (rang.held && mine(rang)) await this.options.ring.cancel(rang.row.user_id, inviteId);
    // The chat goes too, and with it the reply that was meant for it.
    if (by !== 'owner')
      for (const [inviteId, rang] of [...this.rang]) if (mine(rang)) this.rang.delete(inviteId);
    if (removed > 0) this.options.logger.info({ event: 'planned_ring_cancelled', by });
    return removed;
  }

  /** The person called the agent: a planned ring about to come has no reason any more. */
  callStarted(userId: string, agentId: string): void {
    for (const plan of [...this.plans.values()]) {
      if (plan.running && plan.row.user_id === userId && plan.row.agent_id === agentId)
        this.track(this.drop(plan.row, 'called_agent'));
    }
  }

  /** A ring ended (`RingService` `onSettled`). Not taken, the rest of the reply goes to the chat. */
  async ringSettled(invite: InviteRecord): Promise<void> {
    const rang = this.rang.get(invite.id);
    if (rang === undefined) {
      if (this.placing > 0) this.settledEarly.set(invite.id, invite);
      return;
    }
    this.rang.delete(invite.id);
    this.options.logger.info({
      event: 'planned_ring_outcome',
      invite_id: invite.id,
      status: invite.status,
    });
    if (invite.status === 'missed' || invite.status === 'declined')
      await this.deliverRest(rang.row, rang.agentName, rang.rest);
  }

  /**
   * Shutdown: nothing rings from now on, and a turn that runs is stopped. The rows stay for
   * `recover`; `idle` resolves once the last write is done.
   */
  close(): void {
    this.closed = true;
    for (const plan of this.plans.values()) this.stop(plan);
    this.plans.clear();
  }

  /** Resolves once no run and no write is left. */
  async idle(): Promise<void> {
    while (this.background.size > 0) await Promise.allSettled([...this.background]);
  }

  private arm(row: PlannedRingRecord): void {
    if (this.closed) return;
    const plan: Plan = { row, running: false, over: false };
    this.plans.set(row.id, plan);
    const wait = () => Date.parse(row.due_at) - PREP_LEAD_MS - this.now().getTime();
    const set = (): void => {
      plan.cancelTimer = this.options.scheduler.setTimeout(
        () => {
          // Timers and the clock drift apart over two days.
          if (wait() > 0) return set();
          plan.running = true;
          this.track(this.run(plan).finally(() => this.forget(plan)));
        },
        Math.max(0, wait()),
      );
    };
    set();
  }

  private async run(plan: Plan): Promise<void> {
    if (plan.row.claimed_at !== undefined) {
      // A restart came while the agent was being asked. It may have answered: never ask twice.
      await this.notRung(plan, 'too_late');
      return;
    }
    const said = await this.ask(plan);
    if (said !== undefined) await this.place(plan, said);
  }

  /** Waits until the agent can be asked, and asks it once. Undefined: it is over. */
  private async ask(plan: Plan): Promise<Said | undefined> {
    const { row } = plan;
    const last = Date.parse(row.due_at) + LATE_MS;
    let why: NotRungWhy = 'too_late';
    for (;;) {
      if (this.stopped(plan)) return undefined;
      const left = last - this.now().getTime();
      if (left < PREP_TURN_MIN_MS) {
        await this.notRung(plan, why);
        return undefined;
      }
      const check = await this.check(plan);
      if (this.stopped(plan)) return undefined;
      if (check.kind === 'over') return undefined;
      if (check.kind === 'wait') why = check.why;
      else if (this.options.agentStatus(row.user_id, check.record) !== 'online')
        why = 'agent_offline';
      else {
        const asked = await this.askNow(plan, check.record, Math.min(PREP_TURN_MAX_MS, left));
        if (asked !== 'again') return asked;
        why = 'agent_offline';
      }
      await this.sleep(plan, this.nextLook(row));
    }
  }

  private async askNow(
    plan: Plan,
    record: AgentRecord,
    maxMs: number,
  ): Promise<Said | 'again' | undefined> {
    const { row } = plan;
    try {
      if (!(await this.options.store.claim(row.id, this.now()))) return undefined;
    } catch (error) {
      this.failed(row, error);
      return 'again';
    }
    const controller = new AbortController();
    plan.turn = controller;
    // Cancelled or shut down while the claim was being saved.
    if (this.stopped(plan)) controller.abort();
    const started = this.now().getTime();
    const result = await runQuietTurn({
      userId: row.user_id,
      agentId: row.agent_id,
      record,
      agentFactory: (...args) => this.options.agentFactory(...args),
      text: PLANNED_RING_PROMPT,
      maxMs,
      signal: controller.signal,
      scheduler: this.options.scheduler,
    });
    plan.turn = undefined;
    const line = result.ok ? plannedRingLine(result.last) : undefined;
    this.options.logger.info({
      event: 'planned_ring_prep',
      agent_id: row.agent_id,
      outcome: result.ok ? (line === undefined ? 'empty' : 'ok') : result.why,
      sent: result.ok || result.sent,
      ms: this.now().getTime() - started,
      reply_chars: result.ok ? result.text.length : 0,
      approvals_denied: result.approvalsDenied,
    });
    // Shut down too: a claim the agent never heard of is given back, so it rings after the restart.
    if (!result.ok && !result.sent && !plan.over)
      return (await this.options.store.unclaim(row.id)) ? 'again' : undefined;
    if (this.stopped(plan)) return undefined;
    if (!result.ok || line === undefined) {
      await this.notRung(plan, 'agent_failed');
      return undefined;
    }
    return { line, ...(plainWords(result.text) !== line && { rest: result.text }) };
  }

  /** Rings at the planned time, or as soon after it as the phone is free. */
  private async place(plan: Plan, said: Said): Promise<void> {
    const { row } = plan;
    const due = Date.parse(row.due_at);
    let why: NotRungWhy = 'agent_failed';
    await this.untilDue(plan);
    for (;;) {
      if (this.stopped(plan)) return;
      if (this.now().getTime() > due + LATE_MS) return this.notRung(plan, why, said);
      const check = await this.check(plan, said);
      if (this.stopped(plan) || check.kind === 'over') return;
      if (check.kind === 'ready') {
        const { record, computer } = check;
        const refused = await this.write(plan, () => this.ring(plan, record, computer, said));
        if (refused === 'over' || this.stopped(plan)) return;
        if (refused !== undefined && refused !== 'ring_pending')
          return this.notRung(plan, refused, said);
        why = refused ?? 'too_late';
      }
      await this.sleep(plan, WAIT_POLL_MS);
    }
  }

  /** `over`: it rang, or it must not any more. */
  private async ring(
    plan: Plan,
    record: AgentRecord,
    computer: ConnectorEndpoint,
    said: Said,
  ): Promise<NotRungWhy | 'over'> {
    const { row } = plan;
    const { store, ring, logger } = this.options;
    // Cancelled or moved since. A cancel that comes later still finds `plan.over` below.
    if (!(await store.holds(row.id)) || this.stopped(plan)) return 'over';
    this.placing += 1;
    let invite: InviteRecord;
    let early: InviteRecord | undefined;
    let held = false;
    try {
      const result = await ring.ring({
        userId: row.user_id,
        agentId: row.agent_id,
        connectorId: computer.connectorId,
        localAgent: computer.localAgent,
        agentName: record.name,
        reason: said.line,
        hold: true,
      });
      if ('invite' in result) invite = result.invite;
      else if (result.held !== undefined) {
        invite = result.held;
        held = true;
      } else {
        switch (result.refused) {
          case 'owner_busy':
            // Only for a call with this very agent: another agent's call holds the ring.
            await this.drop(row, 'called_agent');
            return 'over';
          case 'agent_not_saved':
            await this.drop(row, 'agent_gone');
            return 'over';
          case 'owner_unavailable':
          case 'no_minutes':
          case 'no_ring_phone':
          case 'ring_rate_limited':
          case 'ring_pending':
            return result.refused;
        }
      }
      if (plan.over) {
        await ring.cancel(row.user_id, invite.id);
        return 'over';
      }
      // It rings: from here a cancel or a call no longer stops it.
      this.plans.delete(row.id);
      this.rang.set(invite.id, { row, agentName: record.name, rest: said.rest, held });
      early = this.settledEarly.get(invite.id);
    } catch (error) {
      // Whether it rings is not known, so it is not tried again.
      this.failed(row, error);
      return 'too_late';
    } finally {
      this.placing -= 1;
      if (this.placing === 0) this.settledEarly.clear();
    }
    logger.info({
      event: 'planned_ring_rang',
      agent_id: row.agent_id,
      invite_id: invite.id,
      late_ms: this.now().getTime() - Date.parse(row.due_at),
      held,
    });
    if (early !== undefined) await this.ringSettled(early);
    // A row left behind is claimed: after a restart `recover` finds its ring and removes it.
    await store.remove(row.id).catch((error: unknown) => this.failed(row, error));
    return 'over';
  }

  /**
   * Whether the ring can go on now. Before its time everything is worth waiting for; from then on
   * what would refuse the ring ends it, before the agent is asked for nothing.
   */
  private async check(
    plan: Plan,
    said?: Said,
  ): Promise<
    | { kind: 'ready'; record: AgentRecord; computer: ConnectorEndpoint }
    | { kind: 'wait'; why: NotRungWhy }
    | { kind: 'over' }
  > {
    const { row } = plan;
    const due = Date.parse(row.due_at);
    let block: RingBlock | undefined;
    let found: Found;
    try {
      found = await this.agentOf(row);
      const at = new Date(Math.max(due, this.now().getTime()));
      block = await this.options.ring.whyNotAt(row.user_id, row.agent_id, at);
    } catch (error) {
      this.failed(row, error);
      return { kind: 'wait', why: 'too_late' };
    }
    if (this.stopped(plan)) return { kind: 'over' };
    if (typeof found === 'string') {
      await this.drop(row, found);
      return { kind: 'over' };
    }
    const early = this.now().getTime() < due;
    if (this.options.hasLiveCallToAgent(row.user_id, row.agent_id)) {
      if (early) return { kind: 'wait', why: 'too_late' };
      await this.drop(row, 'called_agent');
      return { kind: 'over' };
    }
    if (block === undefined) return { kind: 'ready', ...found };
    if (early) return { kind: 'wait', why: block };
    await this.notRung(plan, block, said);
    return { kind: 'over' };
  }

  /** The agent this ring is for and its computer, or why it can no longer ring. */
  private async agentOf(row: PlannedRingRecord): Promise<Found> {
    const record = await this.options.agents.get(row.user_id, row.agent_id);
    const computer = record && (await this.computerOf(record));
    if (record === undefined || computer === undefined) return 'agent_gone';
    if (await this.options.isPrivate(row.user_id, row.agent_id)) return 'private';
    return { record, computer };
  }

  /** The linked computer an agent runs on; undefined for every other kind of agent. */
  private async computerOf(record: AgentRecord): Promise<ConnectorEndpoint | undefined> {
    if (record.protocol !== 'cord-connector') return undefined;
    const endpoint = parseConnectorEndpoint(record.endpoint_url);
    if (endpoint === undefined) return undefined;
    return (await this.options.computerLinked(record.user_id, endpoint.connectorId))
      ? endpoint
      : undefined;
  }

  /** At the planned time, a card that says why it did not ring. Once: only who removes the row. */
  private async notRung(plan: Plan, why: NotRungWhy, said?: Said): Promise<void> {
    const { row } = plan;
    await this.untilDue(plan);
    if (this.stopped(plan)) return;
    await this.write(plan, async () => {
      const found = await this.agentOf(row);
      if (!(await this.options.store.remove(row.id))) return;
      if (typeof found === 'string') {
        this.options.logger.info({ event: 'planned_ring_dropped', why: found });
        return;
      }
      this.options.logger.info({ event: 'planned_ring_not_rung', agent_id: row.agent_id, why });
      const { name } = found.record;
      await this.options.recordUnrung(row.user_id, row.agent_id, name, NOT_RUNG_TEXT[why]);
      await this.deliverRest(row, name, said?.rest);
    });
  }

  private async deliverRest(
    row: PlannedRingRecord,
    agentName: string,
    rest: string | undefined,
  ): Promise<void> {
    if (rest === undefined) return;
    try {
      // Made private since: nothing readable goes into that chat any more.
      if (await this.options.isPrivate(row.user_id, row.agent_id)) return;
      const key = `planned:${row.id}`;
      await this.options.deliverRest(row.user_id, row.agent_id, agentName, rest, key);
    } catch (error) {
      this.failed(row, error);
    }
  }

  /** Ends a planned ring without a word. */
  private async drop(row: PlannedRingRecord, why: DroppedWhy): Promise<void> {
    const plan = this.plans.get(row.id);
    // First: the agent must be free for the person's call at once.
    if (plan !== undefined) this.end(plan);
    if (await this.options.store.remove(row.id))
      this.options.logger.info({ event: 'planned_ring_dropped', agent_id: row.agent_id, why });
  }

  private end(plan: Plan): void {
    plan.over = true;
    this.stop(plan);
    this.forget(plan);
  }

  private stop(plan: Plan): void {
    plan.cancelTimer?.();
    plan.turn?.abort();
    plan.wake?.();
  }

  private forget(plan: Plan): void {
    if (this.plans.get(plan.row.id) === plan) this.plans.delete(plan.row.id);
  }

  private stopped(plan: Plan): boolean {
    return this.closed || plan.over;
  }

  /** Something that must finish before a cancel may say it is done. */
  private async write<T>(plan: Plan, work: () => Promise<T>): Promise<T | undefined> {
    const writing = work().catch((error: unknown) => {
      this.failed(plan.row, error);
      return undefined;
    });
    plan.writing = writing.then(() => undefined);
    return writing;
  }

  private async untilDue(plan: Plan): Promise<void> {
    for (;;) {
      const left = Date.parse(plan.row.due_at) - this.now().getTime();
      if (left <= 0 || this.stopped(plan)) return;
      await this.sleep(plan, left);
    }
  }

  /** Never past the planned time: from then on the same look has another answer. */
  private nextLook(row: PlannedRingRecord): number {
    const left = Date.parse(row.due_at) - this.now().getTime();
    return left > 0 ? Math.min(left, WAIT_POLL_MS) : WAIT_POLL_MS;
  }

  private sleep(plan: Plan, ms: number): Promise<void> {
    if (this.stopped(plan)) return Promise.resolve();
    return new Promise((resolve) => {
      const wake = () => {
        cancel();
        plan.wake = undefined;
        resolve();
      };
      const cancel = this.options.scheduler.setTimeout(wake, ms);
      plan.wake = wake;
    });
  }

  /** A ring by the agent since it was claimed: this one, or its own. The phone rang either way. */
  private async rangSince(row: PlannedRingRecord): Promise<boolean> {
    const invites = await this.options.invites.list(row.user_id);
    return invites.some(
      (invite) => invite.agent_id === row.agent_id && invite.created_at >= (row.claimed_at ?? ''),
    );
  }

  private failed(row: PlannedRingRecord, error: unknown): void {
    this.options.logger.warn(
      { event: 'planned_ring_failed', agent_id: row.agent_id, err: toSafeError(error) },
      'planned ring step failed',
    );
  }

  private track(work: Promise<void>): void {
    const tracked = work
      .catch((error: unknown) => {
        this.options.logger.warn(
          { event: 'planned_ring_failed', err: toSafeError(error) },
          'planned ring step failed',
        );
      })
      .finally(() => this.background.delete(tracked));
    this.background.add(tracked);
  }
}

function toPlannedRing(row: PlannedRingRecord): PlannedRing {
  return { id: row.id, agent_id: row.agent_id, due_at: row.due_at, created_at: row.created_at };
}
