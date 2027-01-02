import { randomBytes } from 'node:crypto';

import {
  DEMO_AGENT_ID,
  inQuietHours,
  RING_INVITE_TTL_MS,
  RING_RATE_PER_AGENT_PER_HOUR,
  userRef,
  type Invite,
  type InviteStatus,
  type MessagePush,
  type RingSettings,
} from '@twring/contracts';

import type { Scheduler } from '../calls/scheduler';
import { PRIVATE_RING_REASON } from '../e2e/guard';
import { toSafeError } from '../redact';
import type { CallHistoryRepository } from '../store/repositories';

import type { PushPayload, PushSender, PushTarget } from '@twring/push';
import { isHeld, neverRang, type InviteRecord, type RingStores } from './store';

/**
 * The agent rings the owner (ADR-024). Owns invites from the ring to their end: the 30 s expiry
 * (a missed ring leaves a voicemail entry in call history), the answer race, declines with a note,
 * cancels, the connector's long-poll, and the pushes that make the phone ring and stop ringing.
 * Invites live in a file collection, so a restart keeps them; `recover` settles what expired
 * while the gateway was down.
 *
 * A ring that comes while the owner is on another call can be held (ADR-063): nothing is sent, and
 * after that call it rings once, or becomes a missed call.
 *
 * A ring about a message (`untilSeen`, ADR-073) is over as soon as the owner has seen it: it is not
 * started, not released, and stops on every phone.
 */

export interface RingLogger {
  info(fields: Record<string, unknown>, message?: string): void;
  warn(fields: Record<string, unknown>, message?: string): void;
}

/** Why a ring was refused; each maps to a 404/409 with a message the connector prints. */
export type RingRefusal =
  | 'agent_not_saved'
  | 'owner_unavailable'
  | 'owner_busy'
  | 'no_ring_phone'
  | 'no_minutes'
  | 'ring_pending'
  | 'ring_rate_limited';

/** The refusals that waiting for a call or another ring to end does not help. */
export type RingBlock = Extract<
  RingRefusal,
  'owner_unavailable' | 'no_minutes' | 'no_ring_phone' | 'ring_rate_limited'
>;

/** One phone a push goes to; `forget` drops its address after the push service called it invalid. */
export interface RingPhone {
  target: PushTarget;
  forget(): Promise<void>;
}
export type RingPhones = (userId: string) => Promise<RingPhone[]>;

export interface RingServiceOptions {
  stores: RingStores;
  /**
   * Where a person's phones are pushed. Default: the ring push registrations (`stores.devices`);
   * a self-hosted server passes its paired phones' relay handles.
   */
  phones?: RingPhones;
  history?: CallHistoryRepository;
  /** Undefined when FCM is not configured: invites still work, the phone sees them via GET. */
  push?: PushSender;
  /**
   * Refuse a ring (`no_ring_phone`) when the owner has no Android phone registered: nothing could
   * ring, so the agent should message instead. On wherever push is configured in production.
   */
  requireRingPhone?: boolean;
  /** Platforms whose phones can be rung (default Android); iOS joins when APNs is configured. */
  ringPlatforms?: readonly ('android' | 'ios')[];
  /** Whether the owner is on a call right now (a call nobody is on does not count). */
  inCall: (userId: string) => boolean;
  /**
   * Whether the owner has any call that is not over, one still connecting included (default
   * `inCall`). A held ring never rings during one.
   */
  hasLiveCall?: (userId: string) => boolean;
  /** Whether the owner's call is with this agent: its rings are then refused, never held. */
  inCallWith?: (userId: string, agentId: string) => boolean;
  scheduler: Pick<Scheduler, 'setTimeout'>;
  now?: () => Date;
  logger: RingLogger;
  newInviteId?: () => string;
  onSettled?: (invite: InviteRecord) => Promise<void>;
  /**
   * Whether this person's chat with the agent is private (ADR-044): then the ring, its push and
   * every record of it carry PRIVATE_RING_REASON, never the agent's own words.
   */
  privateChat?: (userId: string, agentId: string) => Promise<boolean>;
  /**
   * Paid plans: whether this person has no voice minutes left (no minutes, no rings). Undefined
   * while billing is off. A check that fails lets the ring through.
   */
  noMinutes?: (userId: string) => Promise<boolean>;
  /**
   * Whether this message still waits for the owner: there, unread and unanswered (ADR-073). Asked
   * under the invite lock, so it must answer at once. Default: it does.
   */
  messageWaits?: (userId: string, agentId: string, messageId: string) => boolean;
}

export interface RingTarget {
  userId: string;
  connectorId?: string;
  localAgent?: string;
  agentId: string;
  agentName: string;
  reason: string;
  sessionRef?: string;
  messageId?: string;
  /** Set only by `POST /v1/ring/test`: the one caller allowed to ring as the demo line. */
  testRing?: true;
  /** While the owner is on a call with another agent, keep the ring and ring after that call. */
  hold?: true;
  /** The ring is about `messageId` and is over once the owner has seen it (ADR-073). */
  untilSeen?: true;
  /** That message was already notified. */
  notified?: true;
  /**
   * The agent waits for the owner's answer to it (an approval): rings about messages do not use up
   * its hourly limit.
   */
  needsAnswer?: true;
}

/** `held`: refused now, but it rings once after the owner's call (ADR-063). */
export type RingResult =
  | { invite: InviteRecord }
  /** `sameAgent`: with `ring_pending`, the ring in the way is this agent's own. */
  | { refused: RingRefusal; held?: InviteRecord; sameAgent?: boolean };
/** With `untilSeen` also `already_seen`: the owner saw the message before the phone could ring. */
export type MessageRingResult =
  RingResult | { refused: 'already_seen'; held?: undefined; sameAgent?: undefined };

/** A held ring older than this is a missed call: its reason is out of date. */
export const HELD_RING_MAX_AGE_MS = 10 * 60_000;

/**
 * From the end of the owner's call to a held ring: time for the phone to leave the room, give the
 * audio back and end the system call.
 */
export const HELD_RING_DELAY_MS = 5_000;

/** How soon a held ring whose missed call could not be saved is tried again. */
export const HELD_RING_RETRY_MS = 60_000;

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

/** Told to the agent when a ring reached no phone (fits the 60-character decline note). */
/**
 * How long a same-phone repeat waits for that phone's first answer, still starting a call, before
 * it is refused as handled. Longer than the phone's own answer timeout is pointless.
 */
export const ANSWER_REPEAT_WAIT_MS = 20_000;

export const UNREACHABLE_NOTE = 'Phone unreachable; send a message instead';

/** `inv_` + 26 base32 characters: 130 random bits. */
export function newInviteId(): string {
  let out = 'inv_';
  for (const byte of randomBytes(26)) out += BASE32[byte & 31];
  return out;
}

/** DND, or inside enabled quiet hours. */
export function ownerUnavailable(settings: RingSettings, now: Date): boolean {
  return settings.dnd || inQuietHours(settings.quiet_hours, now);
}

export type AnswerClaim =
  | { kind: 'not_found' }
  | { kind: 'expired' }
  | { kind: 'handled' }
  /** The same phone answered again after its call started (its first response was lost). */
  | { kind: 'repeat'; invite: InviteRecord; callId: string }
  /** The same phone repeated an AI app ring's answer: the chat was already delivered. */
  | { kind: 'repeat_chat'; invite: InviteRecord }
  | {
      kind: 'claimed';
      invite: InviteRecord;
      /** `answeredBy`: the phone and call that answered, so that phone can repeat its answer. */
      release: (answered: boolean, refusedNote?: string, answeredBy?: AnsweredBy) => Promise<void>;
    };

export interface AnsweredBy {
  deviceId?: string;
  callId?: string;
}

export class RingService {
  private readonly now: () => Date;
  private readonly timers = new Map<string, () => void>();
  private readonly waiters = new Map<string, Set<() => void>>();
  /** Invites whose answer is starting a call right now: expiry and cancel wait for it. */
  private readonly answering = new Set<string>();
  /** The phone answering each invite in `answering`, and when that answer settles. */
  private readonly answeringBy = new Map<string, { deviceId?: string; settled: Promise<void> }>();
  /** The connector cancelled while an answer was starting: applied if that answer fails. */
  private readonly cancelledWhileAnswering = new Set<string>();
  private readonly background = new Set<Promise<void>>();
  /** Per user: the wait between the end of their call and their held ring. */
  private readonly releases = new Map<string, () => void>();
  /** Shutting down: held rings stay held for `recover`. */
  private draining = false;

  constructor(private readonly options: RingServiceOptions) {
    this.now = options.now ?? (() => new Date());
  }

  /** Settles invites that expired while the gateway was down and re-arms the rest. */
  async recover(): Promise<void> {
    const now = this.now().getTime();
    for (const invite of await this.options.stores.invites.all()) {
      const left = Date.parse(invite.expires_at) - now;
      if (isHeld(invite)) {
        if (left <= 0) await this.expireHeld(invite);
        else {
          this.armHeld(invite, left);
          // No call survives a restart, so nothing else would release it.
          this.scheduleRelease(invite.user_id);
        }
        continue;
      }
      if (invite.status !== 'pending') continue;
      if (left <= 0) await this.expire(invite.id);
      else this.arm(invite.id, left);
    }
  }

  /**
   * Why a ring for this person would be refused right now, without creating anything. The same
   * checks, in the same order, as the start of `ring()` (the hourly limit is per agent, so not
   * here). A ring placed later can still be refused if things change in between.
   */
  async preflight(
    userId: string,
    options: { testRing?: true } = {},
  ): Promise<RingRefusal | undefined> {
    const now = this.now();
    const unavailable = await this.unavailability(userId, now, options.testRing === true);
    if (unavailable !== undefined) return unavailable;
    const pending = (await this.options.stores.invites.list(userId, 'pending')).some(
      (row) => Date.parse(row.expires_at) > now.getTime(),
    );
    return pending ? 'ring_pending' : undefined;
  }

  /**
   * Whether a ring by this agent at `at` could reach the owner, as far as is known now. A call or
   * another ring does not count against it: both only put a ring off.
   */
  async couldRingAt(userId: string, agentId: string, at: Date): Promise<boolean> {
    return (await this.whyNotAt(userId, agentId, at)) === undefined;
  }

  /**
   * How work of this agent that is done after the person's call reaches them: as they chose, or
   * undefined when that could not happen now. A ring must also not fall into quiet hours that begin
   * within `aheadMs`, while the work may still go on.
   */
  async workReach(
    userId: string,
    agentId: string,
    aheadMs: number,
  ): Promise<'ring' | 'message' | undefined> {
    if (this.options.push === undefined || (await this.phones(userId)).length === 0)
      return undefined;
    const settings = await this.options.stores.settings.get(userId);
    if (settings.after_call_result === 'message') return 'message';
    const now = this.now();
    if (ownerUnavailable(settings, new Date(now.getTime() + aheadMs))) return undefined;
    return (await this.couldRingAt(userId, agentId, now)) ? 'ring' : undefined;
  }

  /** Why a ring by this agent at `at` could not reach the owner, or undefined when it could. */
  async whyNotAt(userId: string, agentId: string, at: Date): Promise<RingBlock | undefined> {
    const { settings, invites } = this.options.stores;
    if (ownerUnavailable(await settings.get(userId), at)) return 'owner_unavailable';
    return (
      (await this.cannotRing(userId)) ?? this.overRate(await invites.list(userId), { agentId }, at)
    );
  }

  /** Shared by `ring()` and `preflight()` so they cannot drift. */
  private async unavailability(
    userId: string,
    now: Date,
    testRing: boolean,
  ): Promise<RingRefusal | undefined> {
    if (ownerUnavailable(await this.options.stores.settings.get(userId), now)) {
      return 'owner_unavailable';
    }
    if (this.options.inCall(userId)) return 'owner_busy';
    return this.cannotRing(userId, testRing);
  }

  /** Why no ring could reach this person at all, on a call or not. */
  async cannotRing(
    userId: string,
    testRing = false,
  ): Promise<'no_minutes' | 'no_ring_phone' | undefined> {
    // The app's test ring is the person checking their own phone, not an agent ring.
    if (!testRing && this.options.noMinutes !== undefined) {
      const none = await this.options.noMinutes(userId).catch(() => false);
      if (none) return 'no_minutes';
    }
    if (
      this.options.requireRingPhone === true &&
      this.options.push !== undefined &&
      !(await this.phones(userId)).some(
        ({ target: phone }) =>
          phone.platform !== undefined &&
          (this.options.ringPlatforms ?? ['android']).includes(phone.platform),
      )
    ) {
      return 'no_ring_phone';
    }
    return undefined;
  }

  /** Places a ring, or says why not. Owner availability comes first, then limits. */
  ring(target: RingTarget & { untilSeen: true }): Promise<MessageRingResult>;
  ring(target: RingTarget): Promise<RingResult>;
  async ring(target: RingTarget): Promise<MessageRingResult> {
    const { stores } = this.options;
    const now = this.now();
    // The demo line is not a saved agent: only the test-ring route may ring as it.
    if (target.agentId === DEMO_AGENT_ID && target.testRing !== true) {
      return { refused: 'agent_not_saved' };
    }
    const unavailable = await this.unavailability(target.userId, now, target.testRing === true);
    const sameAgent = this.onCallWith(target.userId, target.agentId);
    // A call that is connecting, or whose caller is rejoining, counts too: another agent's ring
    // must not come over it. That call's own agent may still ring a caller it lost.
    if (
      target.hold === true &&
      !sameAgent &&
      (unavailable === 'owner_busy' ||
        (unavailable === undefined && this.onLiveCall(target.userId)))
    ) {
      // Never promise a ring that could not come.
      const cannot = await this.cannotRing(target.userId, false);
      return cannot === undefined ? this.hold(target, now) : { refused: cannot };
    }
    if (unavailable !== undefined) return { refused: unavailable };
    const over = this.messageRingOver(target);
    if (over !== undefined) return { refused: over };
    const invite: InviteRecord = {
      ...(await this.newInvite(target, now)),
      status: 'pending',
      expires_at: new Date(now.getTime() + RING_INVITE_TTL_MS).toISOString(),
    };
    let ownRing: true | undefined;
    const refused = await stores.invites.create<RingRefusal | 'already_seen'>(
      invite,
      now,
      (mine) => {
        if (!this.anotherRings(mine))
          return this.messageRingOver(target) ?? this.overRate(mine, target, now);
        if (this.anotherRings(mine.filter((row) => row.agent_id === target.agentId)))
          ownRing = true;
        return 'ring_pending';
      },
    );
    if (refused === 'already_seen') return { refused };
    if (refused !== undefined) return { refused, sameAgent: ownRing };
    // Seen while the invite was being saved: whoever read it may have looked for a ring too early.
    const late = this.messageRingOver(target);
    if (late !== undefined) {
      await this.finish(invite.id, 'cancelled');
      return { refused: late };
    }
    this.options.logger.info(
      { event: 'ring_created', invite_id: invite.id, agent_id: invite.agent_id },
      'agent rang its owner',
    );
    this.startRinging(invite, now);
    return { invite };
  }

  /** Why a ring about a message must not start (or go on waiting) at this very moment. */
  private messageRingOver(target: RingTarget): 'already_seen' | 'owner_busy' | undefined {
    if (target.untilSeen !== true) return undefined;
    if (!this.messageWaits(target.userId, target.agentId, target.messageId)) return 'already_seen';
    // A call still connecting, or whose caller is rejoining: never ring over it.
    return this.onLiveCall(target.userId) ? 'owner_busy' : undefined;
  }

  private messageWaits(userId: string, agentId: string, messageId: string | undefined): boolean {
    return (
      messageId === undefined || this.options.messageWaits?.(userId, agentId, messageId) !== false
    );
  }

  /** The ring is about a message the owner has seen by now. */
  private seen(invite: InviteRecord): boolean {
    return (
      invite.until_seen === true &&
      !this.messageWaits(invite.user_id, invite.agent_id, invite.message_id)
    );
  }

  /**
   * Ends this person's rings about messages, ringing or held, that they have seen by now; `all`:
   * whether they have or not (they wrote back, called the agent, or the chat is going away).
   */
  async endMessageRings(userId: string, agentId?: string, all = false): Promise<void> {
    for (const invite of await this.options.stores.invites.list(userId)) {
      if (invite.until_seen !== true || (invite.status !== 'pending' && !isHeld(invite))) continue;
      if (agentId !== undefined && invite.agent_id !== agentId) continue;
      if (all || this.seen(invite)) await this.cancel(userId, invite.id);
    }
  }

  /** What the ring about this message is doing now, for a request that came twice. */
  async messageRing(userId: string, messageId: string): Promise<'now' | 'later' | 'no'> {
    const invite = (await this.options.stores.invites.list(userId)).find(
      (row) => row.message_id === messageId,
    );
    if (invite === undefined) return 'no';
    return isHeld(invite) ? 'later' : invite.status === 'pending' ? 'now' : 'no';
  }

  private async newInvite(
    target: RingTarget,
    now: Date,
  ): Promise<Omit<InviteRecord, 'status' | 'expires_at'>> {
    return {
      id: (this.options.newInviteId ?? newInviteId)(),
      user_id: target.userId,
      ...(target.connectorId !== undefined && { connector_id: target.connectorId }),
      ...(target.localAgent !== undefined && { local_agent: target.localAgent }),
      agent_id: target.agentId,
      agent_name: target.agentName,
      reason: await this.ringReason(target.userId, target.agentId, target.reason),
      ...(target.sessionRef !== undefined && { session_ref: target.sessionRef }),
      ...(target.messageId !== undefined && { message_id: target.messageId }),
      ...(target.untilSeen && { until_seen: true }),
      ...(target.notified && { notified: true }),
      created_at: now.toISOString(),
    };
  }

  private anotherRings(mine: readonly InviteRecord[]): boolean {
    const now = this.now().getTime();
    return mine.some((row) => row.status === 'pending' && Date.parse(row.expires_at) > now);
  }

  private overRate(
    mine: readonly InviteRecord[],
    { agentId, needsAnswer }: Pick<RingTarget, 'agentId' | 'needsAnswer'>,
    now: Date,
  ): 'ring_rate_limited' | undefined {
    const hourAgo = now.getTime() - 60 * 60_000;
    const recent = mine.filter(
      (row) =>
        row.agent_id === agentId &&
        Date.parse(row.created_at) > hourAgo &&
        !(needsAnswer && row.until_seen),
    );
    return recent.length >= RING_RATE_PER_AGENT_PER_HOUR ? 'ring_rate_limited' : undefined;
  }

  /** Arms the ring's end and pushes it to the phones: a new ring, or a held one after the call. */
  private startRinging(invite: InviteRecord, now: Date): void {
    this.arm(invite.id, RING_INVITE_TTL_MS);
    this.track(
      this.ringPhones(invite, {
        type: 'cord.ring',
        user_ref: userRef(invite.user_id),
        invite_id: invite.id,
        agent_id: invite.agent_id,
        agent_name: invite.agent_name,
        reason: invite.reason,
        expires_at: invite.expires_at,
        server_time: now.toISOString(),
      }),
    );
  }

  /** Keeps a ring for after the owner's call. Only the hourly limit can still refuse it. */
  private async hold(target: RingTarget, now: Date): Promise<MessageRingResult> {
    const held: InviteRecord = {
      ...(await this.newInvite(target, now)),
      status: 'missed',
      held: true,
      // Its message is notified at once, and the ring only follows.
      ...(target.untilSeen && { notified: true }),
      expires_at: new Date(now.getTime() + HELD_RING_MAX_AGE_MS).toISOString(),
    };
    const refused = await this.options.stores.invites.create<RingRefusal>(held, now, (mine) =>
      this.overRate(mine, target, now),
    );
    if (refused !== undefined) return { refused };
    if (this.seen(held)) {
      await this.dropHeld(held, 'seen');
      return { refused: 'already_seen' };
    }
    this.armHeld(held, HELD_RING_MAX_AGE_MS);
    this.options.logger.info(
      { event: 'ring_held', invite_id: held.id, agent_id: held.agent_id },
      'ring waits for the end of a call',
    );
    this.track(this.keepNewest(held.user_id, held.agent_id));
    // The call ended while the row was being written: its end may have found nothing to release.
    if (!this.onLiveCall(target.userId)) this.scheduleRelease(target.userId);
    return { refused: 'owner_busy', held };
  }

  /**
   * One waiting ring per agent: the newest takes the place of the others, quietly. Runs after each
   * write, so of two rings asked at once the later write sees both, and both agree which one stays.
   */
  private async keepNewest(userId: string, agentId: string): Promise<void> {
    const waiting = (await this.options.stores.invites.listHeld(userId)).filter(
      (invite) => invite.agent_id === agentId,
    );
    const newer = (a: InviteRecord, b: InviteRecord) =>
      a.created_at === b.created_at ? a.id > b.id : a.created_at > b.created_at;
    const kept = waiting.reduce<InviteRecord | undefined>(
      (best, invite) => (best === undefined || newer(invite, best) ? invite : best),
      undefined,
    );
    for (const invite of waiting) if (invite !== kept) await this.dropHeld(invite, 'replaced');
  }

  /**
   * One of this person's calls is over. Their held ring rings shortly, unless they are on another
   * call by then. `agentId` is the agent they were on the call with, if they were: rings it had
   * waiting are dropped, since the owner has just been with it. Returns at once and never throws.
   */
  callEnded(userId: string, agentId?: string): void {
    if (agentId !== undefined) this.track(this.dropCalled(userId, agentId));
    this.scheduleRelease(userId);
  }

  /** No held ring starts from now on (shutdown); `recover` takes them up after the restart. */
  drain(): void {
    this.draining = true;
    for (const cancel of this.releases.values()) cancel();
    this.releases.clear();
  }

  private onLiveCall(userId: string): boolean {
    return (this.options.hasLiveCall ?? this.options.inCall)(userId);
  }

  private onCallWith(userId: string, agentId: string): boolean {
    return this.options.inCallWith?.(userId, agentId) === true;
  }

  private scheduleRelease(userId: string): void {
    if (this.draining) return;
    this.releases.get(userId)?.();
    this.releases.set(
      userId,
      this.options.scheduler.setTimeout(() => {
        this.releases.delete(userId);
        this.track(this.releaseHeld(userId));
      }, HELD_RING_DELAY_MS),
    );
  }

  /** Rings the newest held ring that may ring; the others become missed calls. */
  private async releaseHeld(userId: string): Promise<void> {
    // That call's end comes back here.
    if (this.onLiveCall(userId)) return;
    try {
      const held = await this.options.stores.invites.listHeld(userId);
      let rang: InviteRecord | undefined;
      for (const invite of held) {
        if (invite.agent_id === rang?.agent_id) {
          // Normally replaced when the newer one was asked for; this one was missed then.
          await this.dropHeld(invite, 'replaced');
          continue;
        }
        const outcome = rang ? 'superseded' : await this.release(invite, held.length - 1);
        if (outcome === 'owner_busy') return;
        if (outcome === 'rang') rang = invite;
        else if (outcome !== 'gone') await this.settleHeld(invite, 'missed', outcome);
      }
    } catch (error) {
      // What is still held becomes a missed call when its time runs out.
      this.options.logger.warn(
        { event: 'ring_release_failed', err: toSafeError(error) },
        'could not release a held ring',
      );
    }
  }

  /** Starts one held ring, or says why it must not ring (`owner_busy`: it stays held). */
  private async release(
    invite: InviteRecord,
    others: number,
  ): Promise<'rang' | 'gone' | 'stale' | RingRefusal> {
    if (this.seen(invite)) return this.dropSeen(invite);
    if (Date.parse(invite.expires_at) <= this.now().getTime()) return 'stale';
    const unavailable = await this.unavailability(invite.user_id, this.now(), false);
    if (unavailable !== undefined) return unavailable;
    const reason = await this.ringReason(invite.user_id, invite.agent_id, invite.reason);
    const now = this.now();
    const released = await this.options.stores.invites.release<RingRefusal | 'already_seen'>(
      invite.id,
      { now, expiresAt: new Date(now.getTime() + RING_INVITE_TTL_MS), reason },
      (mine) => {
        if (this.draining || this.onLiveCall(invite.user_id)) return 'owner_busy';
        if (this.seen(invite)) return 'already_seen';
        return this.anotherRings(mine) ? 'ring_pending' : undefined;
      },
    );
    if (released === undefined) return 'gone';
    if ('refused' in released)
      return released.refused === 'already_seen' ? this.dropSeen(invite) : released.refused;
    if (this.seen(invite)) {
      await this.finish(invite.id, 'cancelled');
      return 'gone';
    }
    this.options.logger.info(
      {
        event: 'ring_released',
        invite_id: invite.id,
        agent_id: invite.agent_id,
        held_ms: this.heldMs(invite),
        others,
      },
      'held ring rings now',
    );
    this.startRinging(released.invite, now);
    return 'rang';
  }

  private async dropSeen(invite: InviteRecord): Promise<'gone'> {
    await this.dropHeld(invite, 'seen');
    return 'gone';
  }

  private async dropCalled(userId: string, agentId: string): Promise<void> {
    for (const invite of await this.options.stores.invites.listHeld(userId)) {
      if (invite.agent_id === agentId) await this.dropHeld(invite, 'called_agent');
    }
  }

  /** Ends a held ring that is no longer news: a quiet card, no missed call. */
  private async dropHeld(
    invite: InviteRecord,
    why: 'called_agent' | 'replaced' | 'seen',
  ): Promise<void> {
    if ((await this.settleHeld(invite, 'cancelled')) === undefined) return;
    this.options.logger.info(
      { event: 'ring_held_dropped', invite_id: invite.id, why },
      'held ring dropped',
    );
  }

  /** Ends a ring that is still held; undefined when it no longer is. */
  private async settleHeld(
    invite: InviteRecord,
    status: 'missed' | 'cancelled',
    why?: string,
  ): Promise<InviteRecord | undefined> {
    // Again: the chat may have become private while the ring waited.
    const reason = await this.ringReason(invite.user_id, invite.agent_id, invite.reason);
    const settled = await this.finish(invite.id, status, undefined, undefined, { reason });
    if (settled === undefined || status !== 'missed') return settled;
    this.options.logger.info(
      { event: 'ring_held_missed', invite_id: invite.id, why, held_ms: this.heldMs(invite) },
      'held ring became a missed call',
    );
    await this.recordMissed(settled);
    return settled;
  }

  private heldMs(invite: InviteRecord): number {
    return this.now().getTime() - Date.parse(invite.created_at);
  }

  private armHeld(invite: InviteRecord, ms: number): void {
    this.timers.get(invite.id)?.();
    this.timers.set(
      invite.id,
      this.options.scheduler.setTimeout(() => {
        this.timers.delete(invite.id);
        this.track(this.expireHeld(invite));
      }, ms),
    );
  }

  /** A held ring whose time ran out. Tried again if it cannot be saved: it must not wait for ever. */
  private async expireHeld(invite: InviteRecord): Promise<void> {
    try {
      // Talking to that agent right now: it is not a missed call.
      if (this.options.inCall(invite.user_id) && this.onCallWith(invite.user_id, invite.agent_id)) {
        await this.dropHeld(invite, 'called_agent');
        return;
      }
      if (this.seen(invite)) await this.dropHeld(invite, 'seen');
      else await this.settleHeld(invite, 'missed', 'stale');
    } catch (error) {
      this.options.logger.warn(
        { event: 'ring_held_expiry_failed', invite_id: invite.id, err: toSafeError(error) },
        'could not end a held ring',
      );
      if (!this.draining) this.armHeld(invite, HELD_RING_RETRY_MS);
    }
  }

  async settings(userId: string): Promise<RingSettings> {
    return this.options.stores.settings.get(userId);
  }

  nowDate(): Date {
    return this.now();
  }

  /** `platform`: only that platform's phones. */
  async pushMessage(
    userId: string,
    payload: MessagePush,
    platform?: 'android' | 'ios',
  ): Promise<number> {
    const { devices } = await this.sendPush(
      userId,
      payload,
      { priority: 'normal', ttlSeconds: 86400 },
      platform,
    );
    return devices;
  }

  /**
   * The ring's words: fixed for a private chat (ADR-044). A failed check must not stop the ring,
   * so it rings with the fixed words (never the agent's, which may be private).
   */
  private async ringReason(userId: string, agentId: string, reason: string): Promise<string> {
    const check = this.options.privateChat;
    if (check === undefined) return reason;
    try {
      return (await check(userId, agentId)) ? PRIVATE_RING_REASON : reason;
    } catch (error) {
      this.options.logger.warn(
        { event: 'ring_private_check_failed', err: toSafeError(error) },
        'ring private check failed',
      );
      return PRIVATE_RING_REASON;
    }
  }

  /**
   * Pushes a ring. When push is set up but no phone took it (every token dead or failing), the
   * ring settles at once as declined with UNREACHABLE_NOTE, so the agent sends a message instead
   * of waiting 30 s for "missed" (review finding 2). The owner still sees it in Recents.
   */
  private async ringPhones(invite: InviteRecord, payload: PushPayload): Promise<void> {
    const { devices, sent, skipped } = await this.sendPush(invite.user_id, payload);
    // A skipped phone (its push service is not set up here) may still see the ring by polling,
    // and a ring being answered right now is not unreachable.
    if (this.options.push === undefined || devices === 0 || sent > 0 || skipped > 0) return;
    if (this.answering.has(invite.id)) return;
    this.options.logger.warn(
      { event: 'ring_unreachable', invite_id: invite.id, devices },
      'ring reached no phone',
    );
    const settled = await this.finish(invite.id, 'declined', UNREACHABLE_NOTE);
    if (settled !== undefined) await this.recordMissed(settled);
  }

  get(userId: string, id: string): Promise<InviteRecord | undefined> {
    return this.options.stores.invites.get(userId, id);
  }

  async listPending(userId: string): Promise<InviteRecord[]> {
    const now = this.now().getTime();
    return (await this.options.stores.invites.list(userId, 'pending')).filter(
      (row) => Date.parse(row.expires_at) > now,
    );
  }

  toInvite(record: InviteRecord): Invite {
    return {
      invite_id: record.id,
      agent_id: record.agent_id,
      agent_name: record.agent_name,
      reason: record.reason,
      status: record.status,
      expires_at: record.expires_at,
      server_time: this.now().toISOString(),
    };
  }

  /**
   * The invite once it is over, or after `waitMs` (then still pending or held). Undefined
   * when it is not this user's. Ends early when `signal` aborts (the connector went away).
   */
  async waitForOutcome(
    userId: string,
    id: string,
    waitMs: number,
    signal?: AbortSignal,
  ): Promise<InviteRecord | undefined> {
    const open = (row: InviteRecord | undefined) =>
      row !== undefined && (row.status === 'pending' || isHeld(row));
    const first = await this.get(userId, id);
    if (!open(first) || waitMs <= 0) return first;
    // Gone before the wait began: 'abort' never fires again, so don't hold a waiter for nothing.
    if (signal?.aborted === true) return first;
    await new Promise<void>((resolve) => {
      const set = this.waiters.get(id) ?? new Set();
      this.waiters.set(id, set);
      const done = () => {
        cancelTimer();
        signal?.removeEventListener('abort', done);
        set.delete(done);
        if (set.size === 0) this.waiters.delete(id);
        resolve();
      };
      const cancelTimer = this.options.scheduler.setTimeout(done, waitMs);
      set.add(done);
      signal?.addEventListener('abort', done, { once: true });
      // Settled between the first read and now: no wake-up will come for it.
      void this.get(userId, id).then((now) => {
        if (!open(now)) done();
      });
    });
    return this.get(userId, id);
  }

  /** The agent changed its mind. Resolves the invite as it now stands. */
  async cancel(userId: string, id: string): Promise<InviteRecord | undefined> {
    let invite = await this.get(userId, id);
    if (invite !== undefined && isHeld(invite)) {
      const settled = await this.settleHeld(invite, 'cancelled');
      if (settled !== undefined) return settled;
      // It started ringing (or ended) just now.
      invite = await this.get(userId, id);
    }
    if (invite === undefined || invite.status !== 'pending') return invite;
    if (this.answering.has(id)) {
      // An answer is starting the call: if that call is refused, the ring ends cancelled rather
      // than ringing on for an agent that gave up. A successful answer still wins.
      this.cancelledWhileAnswering.add(id);
      return invite;
    }
    return (await this.finish(id, 'cancelled')) ?? this.get(userId, id);
  }

  /**
   * The owner declined, with an optional note the agent sees. `expired` after the ring ended,
   * `handled` when someone else settled it first.
   */
  async decline(
    userId: string,
    id: string,
    note: string | undefined,
  ): Promise<{ invite: InviteRecord } | { error: 'not_found' | 'expired' | 'handled' }> {
    const invite = await this.get(userId, id);
    if (invite === undefined) return { error: 'not_found' };
    if (invite.status === 'missed') return { error: 'expired' };
    if (invite.status !== 'pending' || this.answering.has(id)) return { error: 'handled' };
    if (Date.parse(invite.expires_at) <= this.now().getTime()) {
      await this.expire(id);
      return { error: 'expired' };
    }
    const settled = await this.finish(id, 'declined', note);
    return settled === undefined ? { error: 'handled' } : { invite: settled };
  }

  /**
   * Starts answering: exactly one answer wins. The caller starts the call, then `release(true)`
   * marks the invite answered. A refused call (already in a call, daily limit, computer offline)
   * releases with `release(false, note)`: the ring ends declined with that note, so the agent
   * learns why instead of waiting out the ring. `release(false)` alone (the start failed
   * unexpectedly) puts it back to ringing.
   */
  async claimAnswer(
    userId: string,
    id: string,
    deviceId?: string,
    waited = false,
  ): Promise<AnswerClaim> {
    const invite = await this.get(userId, id);
    if (invite === undefined) return { kind: 'not_found' };
    if (invite.status === 'missed') return { kind: 'expired' };
    if (invite.status === 'answered' && deviceId !== undefined && invite.answered_by === deviceId) {
      if (invite.call_id !== undefined) return { kind: 'repeat', invite, callId: invite.call_id };
      if (invite.connector_id === undefined) return { kind: 'repeat_chat', invite };
    }
    const inFlight = this.answeringBy.get(id);
    if (
      inFlight !== undefined &&
      !waited &&
      deviceId !== undefined &&
      inFlight.deviceId === deviceId
    ) {
      // The same phone timed out and asked again while its first answer is still starting the
      // call: wait for that answer and give it the same result instead of a call nobody joins.
      await this.boundedWait(inFlight.settled, ANSWER_REPEAT_WAIT_MS);
      return this.claimAnswer(userId, id, deviceId, true);
    }
    if (invite.status !== 'pending' || this.answering.has(id)) return { kind: 'handled' };
    if (Date.parse(invite.expires_at) <= this.now().getTime()) {
      await this.expire(id);
      return { kind: 'expired' };
    }
    this.answering.add(id);
    let settle = () => undefined as void;
    const settled = new Promise<void>((resolve) => {
      settle = resolve;
    });
    this.answeringBy.set(id, { ...(deviceId !== undefined && { deviceId }), settled });
    let released = false;
    return {
      kind: 'claimed',
      invite,
      release: async (answered, refusedNote, answeredBy) => {
        if (released) return;
        released = true;
        try {
          await this.settleAnswer(id, invite, answered, refusedNote, answeredBy);
        } finally {
          this.answeringBy.delete(id);
          settle();
        }
      },
    };
  }

  private async settleAnswer(
    id: string,
    invite: InviteRecord,
    answered: boolean,
    refusedNote: string | undefined,
    answeredBy: AnsweredBy | undefined,
  ): Promise<void> {
    this.answering.delete(id);
    const cancelled = this.cancelledWhileAnswering.delete(id);
    if (answered) {
      await this.finish(id, 'answered', undefined, answeredBy);
      return;
    }
    if (cancelled) {
      await this.finish(id, 'cancelled');
      return;
    }
    if (refusedNote !== undefined) {
      await this.finish(id, 'declined', refusedNote);
      return;
    }
    // Failed: it rings on, unless its time ran out meanwhile. The expiry timer skips an
    // invite being answered, so if it already fired, it is armed again for the time left.
    const left = Date.parse(invite.expires_at) - this.now().getTime();
    if (left <= 0) await this.expire(id);
    else if (!this.timers.has(id)) this.arm(id, left);
  }

  /** Resolves when `promise` settles or after `ms`, whichever is first. */
  private boundedWait(promise: Promise<void>, ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const cancel = this.options.scheduler.setTimeout(resolve, ms);
      void promise.then(() => {
        cancel();
        resolve();
      });
    });
  }

  /** Deletes the user's invites (their data was deleted) and stops their timers. */
  async deleteAllForUser(userId: string): Promise<number> {
    const mine = await this.options.stores.invites.list(userId);
    // Delete first, then wake: a long-poll that wakes must find the invite gone (404), not
    // still pending.
    const deleted = await this.options.stores.invites.deleteAllForUser(userId);
    this.releases.get(userId)?.();
    this.releases.delete(userId);
    for (const invite of mine) {
      this.timers.get(invite.id)?.();
      this.timers.delete(invite.id);
      this.cancelledWhileAnswering.delete(invite.id);
      this.wake(invite.id);
    }
    return deleted;
  }

  /** Test seam: resolves once pushes and history writes in flight have settled. */
  async idle(): Promise<void> {
    while (this.background.size > 0) await Promise.allSettled([...this.background]);
  }

  /** Stops every timer (shutdown). Open invites are settled by `recover` on the next start. */
  close(): void {
    this.drain();
    for (const cancel of this.timers.values()) cancel();
    this.timers.clear();
  }

  private arm(id: string, ms: number): void {
    this.timers.get(id)?.();
    this.timers.set(
      id,
      this.options.scheduler.setTimeout(() => {
        this.timers.delete(id);
        // An answer in flight settles it (answered, or expired when it fails).
        if (this.answering.has(id)) return;
        this.track(this.expire(id));
      }, ms),
    );
  }

  /** A ring nobody answered: missed, with a voicemail entry in the owner's call history. */
  private async expire(id: string): Promise<void> {
    const invite = await this.finish(id, 'missed');
    if (invite !== undefined) await this.recordMissed(invite);
  }

  /** A Recents entry for a ring the owner did not take (missed, or no phone reachable). */
  private async recordMissed(invite: InviteRecord): Promise<void> {
    const id = invite.id;
    if (this.options.history === undefined) return;
    try {
      await this.options.history.record(invite.user_id, {
        call_id: invite.id,
        kind: 'missed_invite',
        agent_id: invite.agent_id,
        agent_name: invite.agent_name,
        reason: invite.reason,
        started_at: invite.created_at,
        duration_s: 0,
        outcome: 'missed',
      });
    } catch (error) {
      this.options.logger.warn(
        { event: 'ring_history_failed', invite_id: id, err: toSafeError(error) },
        'could not record the missed ring',
      );
    }
  }

  /**
   * Settles a pending invite (with `held`, one still held), wakes long-polls, and tells the phones
   * to stop ringing.
   */
  private async finish(
    id: string,
    status: Exclude<InviteStatus, 'pending'>,
    note?: string,
    answeredBy?: AnsweredBy,
    held?: { reason: string },
  ): Promise<InviteRecord | undefined> {
    const settled = await this.options.stores.invites.settle(
      id,
      status,
      this.now(),
      note,
      answeredBy,
      held,
    );
    if (settled === undefined) return undefined;
    this.timers.get(id)?.();
    this.timers.delete(id);
    this.wake(id);
    this.options.logger.info({ event: 'ring_settled', invite_id: id, status }, `ring ${status}`);
    // A ring no phone rang for has nothing to stop; only its missed call is news.
    if (!neverRang(settled) || status === 'missed') {
      // It never rang, so this alert is the first the owner hears of it: silent during a call and
      // when they asked for quiet meanwhile.
      const silent = neverRang(settled) && (await this.wantsQuiet(settled.user_id));
      this.pushToUser(settled.user_id, {
        type: 'cord.ring_cancel',
        user_ref: userRef(settled.user_id),
        invite_id: id,
        status,
        agent_name: settled.agent_name,
        agent_id: settled.agent_id,
        ...(silent && { silent: '1' as const }),
      });
    }
    if (this.options.onSettled) {
      try {
        await this.options.onSettled(settled);
      } catch (error) {
        this.options.logger.warn({
          event: 'ring_thread_failed',
          invite_id: id,
          err: toSafeError(error),
        });
      }
    }
    return settled;
  }

  /** On a call, Do Not Disturb or quiet hours now; settings that cannot be read count as quiet. */
  async wantsQuiet(userId: string): Promise<boolean> {
    if (this.onLiveCall(userId)) return true;
    try {
      return ownerUnavailable(await this.options.stores.settings.get(userId), this.now());
    } catch {
      return true;
    }
  }

  private wake(id: string): void {
    for (const waiter of [...(this.waiters.get(id) ?? [])]) waiter();
  }

  private pushToUser(userId: string, payload: PushPayload): void {
    this.track(this.sendPush(userId, payload).then(() => undefined));
  }

  private track(work: Promise<void>): void {
    const tracked = work
      .catch((error: unknown) => {
        this.options.logger.warn({ event: 'ring_task_failed', err: toSafeError(error) });
      })
      .finally(() => this.background.delete(tracked));
    this.background.add(tracked);
  }

  /** The person's phones to push: the configured source, or the ring push registrations. */
  private async phones(userId: string): Promise<RingPhone[]> {
    if (this.options.phones !== undefined) return this.options.phones(userId);
    const { devices } = this.options.stores;
    return (await devices.list(userId)).map((device) => {
      // The one place a hosted message push is chosen sealed (phone sent a key) or redacted.
      const sealMessage = devices.messageSealer(device);
      return {
        target: {
          token: device.fcm_token,
          platform: device.platform,
          ...(device.apns_token !== undefined && { apnsToken: device.apns_token }),
          ...(sealMessage !== undefined && { sealMessage }),
        },
        forget: () => devices.deleteToken(device.fcm_token),
      };
    });
  }

  private async sendPush(
    userId: string,
    payload: PushPayload,
    options?: { priority: 'high' | 'normal'; ttlSeconds: number },
    platform?: 'android' | 'ios',
  ): Promise<{ devices: number; sent: number; skipped: number }> {
    const { push, logger } = this.options;
    if (push === undefined) {
      logger.info(
        {
          event: 'push_unconfigured',
          type: payload.type,
          ...(payload.type === 'cord.message'
            ? { message_id: payload.message_id }
            : { invite_id: payload.invite_id }),
        },
        'FCM not configured: no push sent',
      );
      return { devices: 0, sent: 0, skipped: 0 };
    }
    const devices = (await this.phones(userId)).filter(
      ({ target }) => platform === undefined || target.platform === platform,
    );
    const results = await Promise.all(
      devices.map(async (phone) => {
        const outcome = await push
          .send(phone.target, payload, options)
          .catch(() => 'failed' as const);
        if (outcome === 'invalid') await phone.forget();
        return outcome;
      }),
    );
    logger.info({
      event: 'push_sent',
      ...(payload.type === 'cord.message'
        ? { message_id: payload.message_id }
        : { invite_id: payload.invite_id }),
      type: payload.type,
      devices: devices.length,
      sent: results.filter((r) => r === 'sent').length,
      invalid: results.filter((r) => r === 'invalid').length,
      failed: results.filter((r) => r === 'failed').length,
      skipped: results.filter((r) => r === 'skipped').length,
    });
    return {
      devices: devices.length,
      sent: results.filter((r) => r === 'sent').length,
      skipped: results.filter((r) => r === 'skipped').length,
    };
  }
}
