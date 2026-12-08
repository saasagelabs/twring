import { systemScheduler, type Scheduler } from '../calls/scheduler';
import type { ConnectorChange } from '../connectors/hub';

import { ALERT_WINDOW_MS, DROP_MIN_ONLINE_MS, NOT_A_DROP, why } from './event-alerts';

/**
 * "Twring: computers dropping", from the hub's own connect and disconnect events instead of log
 * lines. Production logs (2026-12, ~115 computers) showed route blips of 15 to 45 s dropping many
 * overseas computers at once, and every one came back by itself within 40 s; background churn
 * (laptops sleeping) adds about 240 drops a day. So a drop only counts once the computer is still
 * offline DROP_STAY_OFFLINE_MS later, and the alert counts people, not computers.
 *
 * A short outage on the server's side (most computers back within 2 minutes) still cuts every call
 * on them, so it alerts by share instead: DROP_ALERT_SHARE of the connected computers dropping
 * within 5 minutes, even if all came back. The measured route blips reached at most 41%.
 */

/** A dropped computer still away this long after its drop counts toward the alert. */
export const DROP_STAY_OFFLINE_MS = 120_000;
/** Different people whose computers stayed offline, within ALERT_WINDOW_MS, that alert. */
export const DROP_ALERT_PEOPLE = 6;
/** Share of connected computers dropping within ALERT_WINDOW_MS that alerts even if they came back. */
export const DROP_ALERT_SHARE = 0.6;
/** The share alert needs at least this many computers, so a tiny server is not paged by one home. */
export const DROP_ALERT_SHARE_MIN = 10;
/** How often pending drops are checked. */
export const DROP_CHECK_MS = 30_000;
/** A 5-minute window with this many counted drops gets a `connector_drop_summary` log line. */
const SUMMARY_MIN_DROPS = 6;

export const DROP_ALERT_SUBJECT = 'Twring: computers dropping';

interface DropWatchLogger {
  info(fields: Record<string, unknown>, message?: string): void;
}

export interface DropWatchOptions {
  alert(subject: string, text: string): void;
  liveCount(): number;
  logger?: DropWatchLogger;
  /** Clock and timer (tests use a manual one). The default timer never holds the process open. */
  scheduler?: Pick<Scheduler, 'now' | 'setInterval'>;
}

interface PendingDrop {
  connectorId: string;
  userId: string;
  reason: string;
  /** Scheduler clock. */
  at: number;
  /** When the computer said hello again, if it has. */
  backAt?: number;
}

interface ResolvedDrop {
  connectorId: string;
  userId: string;
  reason: string;
  at: number;
  stayed: boolean;
}

interface WindowTally {
  drops: number;
  cameBack: number;
  stillOffline: number;
}

/** The system timer, unref'd so this watch never keeps the gateway process alive. */
const unrefScheduler: Pick<Scheduler, 'now' | 'setInterval'> = {
  now: () => systemScheduler.now(),
  setInterval(callback, ms) {
    const handle = setInterval(callback, ms);
    handle.unref();
    return () => clearInterval(handle);
  },
};

export class DropWatch {
  private readonly pending = new Map<string, PendingDrop>();
  private resolved: ResolvedDrop[] = [];
  /** Counted drops per fixed 5-minute window (wall clock), for the summary log line. */
  private readonly windows = new Map<number, WindowTally>();
  private readonly scheduler: Pick<Scheduler, 'now' | 'setInterval'>;
  /** Wall clock minus scheduler clock, so windows and log times read as real times. */
  private readonly wallOffset: number;
  private mutedUntil = Number.NEGATIVE_INFINITY;
  private stopped = false;
  private readonly cancelTimer: () => void;

  constructor(private readonly options: DropWatchOptions) {
    this.scheduler = options.scheduler ?? unrefScheduler;
    this.wallOffset = Date.now() - this.scheduler.now();
    this.cancelTimer = this.scheduler.setInterval(() => this.check(), DROP_CHECK_MS);
  }

  /** One hub change. Never throws: the hub must not fail because of an alert. */
  record(change: ConnectorChange): void {
    if (this.stopped) return;
    try {
      if (typeof change !== 'object' || change === null) return;
      if (typeof change.connectorId !== 'string') return;
      const now = this.scheduler.now();
      if (change.type === 'connected') {
        const drop = this.pending.get(change.connectorId);
        if (drop !== undefined && drop.backAt === undefined) drop.backAt = now;
        return;
      }
      if (change.type !== 'disconnected') return;
      if (typeof change.reason !== 'string' || NOT_A_DROP.has(change.reason)) return;
      if (typeof change.onlineMs === 'number' && change.onlineMs < DROP_MIN_ONLINE_MS) return;
      const earlier = this.pending.get(change.connectorId);
      if (earlier !== undefined) {
        // It dropped again, so it had come back in between.
        this.resolve(
          earlier,
          earlier.backAt !== undefined && earlier.backAt - earlier.at >= DROP_STAY_OFFLINE_MS,
        );
      }
      this.pending.set(change.connectorId, {
        connectorId: change.connectorId,
        userId: typeof change.userId === 'string' ? change.userId : change.connectorId,
        reason: change.reason,
        at: now,
      });
      const tally = this.windows.get(this.windowOf(now)) ?? {
        drops: 0,
        cameBack: 0,
        stillOffline: 0,
      };
      tally.drops += 1;
      this.windows.set(this.windowOf(now), tally);
    } catch {
      // A bad event must never break the hub.
    }
  }

  /** Settles pending drops, alerts, and writes summaries. Runs every DROP_CHECK_MS. */
  check(): void {
    if (this.stopped) return;
    try {
      const now = this.scheduler.now();
      for (const drop of [...this.pending.values()]) {
        if (drop.backAt !== undefined) {
          this.resolve(drop, drop.backAt - drop.at >= DROP_STAY_OFFLINE_MS);
        } else if (now - drop.at >= DROP_STAY_OFFLINE_MS) {
          this.resolve(drop, true);
        }
      }
      this.resolved = this.resolved.filter((drop) => now - drop.at <= ALERT_WINDOW_MS);
      this.maybeAlert(now);
      this.summarize(now);
    } catch {
      // Alerting must never break the gateway.
    }
  }

  stop(): void {
    this.stopped = true;
    this.cancelTimer();
  }

  private resolve(drop: PendingDrop, stayed: boolean): void {
    if (this.pending.get(drop.connectorId) === drop) this.pending.delete(drop.connectorId);
    this.resolved.push({
      connectorId: drop.connectorId,
      userId: drop.userId,
      reason: drop.reason,
      at: drop.at,
      stayed,
    });
    const tally = this.windows.get(this.windowOf(drop.at));
    if (tally === undefined) return;
    if (stayed) tally.stillOffline += 1;
    else tally.cameBack += 1;
  }

  private maybeAlert(now: number): void {
    if (now < this.mutedUntil) return;
    if (this.maybeAlertShare(now)) return;
    const stayed = this.resolved.filter((drop) => drop.stayed);
    const people = new Set(stayed.map((drop) => drop.userId)).size;
    if (people < DROP_ALERT_PEOPLE) return;
    this.mutedUntil = now + ALERT_WINDOW_MS;
    const reasons = new Map<string, number>();
    for (const drop of stayed) reasons.set(drop.reason, (reasons.get(drop.reason) ?? 0) + 1);
    const cameBack = this.resolved.length - stayed.length;
    const others =
      cameBack > 0
        ? ` ${cameBack} other computers dropped at the same time and came back by themselves.`
        : '';
    this.options.alert(
      DROP_ALERT_SUBJECT,
      `${people} people's computers dropped and were still offline 2 minutes later (within 5 minutes).${why(reasons)}${others} ${this.options.liveCount()} computers are connected now. A network problem on the server, or a bad release of the computer tool, can do this. Short network blips that recover by themselves and sleeping laptops are not counted.`,
    );
  }

  /**
   * Most connected computers dropped within 5 minutes, even if they came back: a short outage on the
   * server's side. Returns true when it alerted.
   */
  private maybeAlertShare(now: number): boolean {
    const away = [...this.pending.values()].filter((drop) => drop.backAt === undefined).length;
    const dropped = new Set<string>();
    for (const drop of this.pending.values()) dropped.add(drop.connectorId);
    for (const drop of this.resolved) dropped.add(drop.connectorId);
    // Connected now plus those still away: about everyone who was connected before the drop.
    const total = Math.max(this.options.liveCount() + away, dropped.size);
    if (dropped.size < DROP_ALERT_SHARE_MIN || dropped.size < total * DROP_ALERT_SHARE)
      return false;
    this.mutedUntil = now + ALERT_WINDOW_MS;
    const back = dropped.size - away;
    this.options.alert(
      DROP_ALERT_SUBJECT,
      `${dropped.size} of about ${total} connected computers (${Math.round((dropped.size / total) * 100)}%) dropped within 5 minutes. ${back} of them came back by themselves so far. Calls running on them were cut. A short network outage on the server's side can do this: check the server and its provider's status.`,
    );
    return true;
  }

  /** Logs each busy window once: only after it has ended (no more drops can land in it) and settled. */
  private summarize(now: number): void {
    for (const [start, tally] of [...this.windows]) {
      if (now + this.wallOffset < (start + 1) * ALERT_WINDOW_MS) continue;
      if (tally.cameBack + tally.stillOffline < tally.drops) continue;
      this.windows.delete(start);
      if (tally.drops < SUMMARY_MIN_DROPS) continue;
      this.options.logger?.info(
        {
          event: 'connector_drop_summary',
          window_start: new Date(start * ALERT_WINDOW_MS).toISOString(),
          drops: tally.drops,
          came_back: tally.cameBack,
          still_offline: tally.stillOffline,
          live: this.options.liveCount(),
        },
        'connector drop summary',
      );
    }
  }

  /** The fixed 5-minute window (wall clock) a scheduler time falls in. */
  private windowOf(at: number): number {
    return Math.floor((at + this.wallOffset) / ALERT_WINDOW_MS);
  }
}
