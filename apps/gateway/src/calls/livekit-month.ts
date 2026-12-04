import { z } from 'zod';

import type { Collection } from '../store/collection';

/**
 * LiveKit participant minutes used each UTC month, against the plan's monthly allowance
 * (LIVEKIT_MONTHLY_PARTICIPANT_MINUTES). The free Build plan stops new connections at its cap, so
 * the owner hears at 70%, 90% and 100%. Each call counts twice its gateway-connected time: an
 * estimate of the phone and the gateway both in the room (a phone that joins late or leaves early
 * is counted as present the whole time). One row per month; only this month and the last are kept.
 */
export const livekitMonthRowSchema = z.object({
  /** UTC month, `YYYY-MM`. */
  month: z.string().regex(/^\d{4}-\d{2}$/),
  participant_s: z.number().nonnegative(),
  /** Alert thresholds (percent) already sent this month. */
  alerted: z.array(z.number().int()),
});
export type LivekitMonthRow = z.infer<typeof livekitMonthRowSchema>;

/** Percent of the monthly allowance at which the owner hears. */
export const LIVEKIT_ALERT_SHARES = [70, 90, 100] as const;

/** Participants per call room: the phone and the gateway. */
const PARTICIPANTS_PER_CALL = 2;

export function utcMonth(now: Date): string {
  return now.toISOString().slice(0, 7);
}

/** This month's participant minutes in the stored rows, rounded down. */
export function participantMinutesIn(rows: readonly LivekitMonthRow[], now: Date): number {
  const row = rows.find((r) => r.month === utcMonth(now));
  return Math.floor((row?.participant_s ?? 0) / 60);
}

export interface LivekitMonthOptions {
  rows: Collection<LivekitMonthRow>;
  /** 0 turns counting and alerts off. */
  limitMinutes: number;
  /**
   * Sends the alert; resolves true once the owner was told. Without it (email not set up) the
   * count is kept but no threshold is marked, so the alert goes out once email is configured.
   */
  onThreshold?: (
    sharePercent: number,
    usedMinutes: number,
    limitMinutes: number,
  ) => Promise<boolean>;
  now?: () => Date;
}

export class LivekitMonth {
  private readonly now: () => Date;

  constructor(private readonly options: LivekitMonthOptions) {
    this.now = options.now ?? (() => new Date());
  }

  /** Adds a finished call's gateway-connected seconds; alerts outside the store lock. */
  async addCall(gatewayConnectedS: number): Promise<void> {
    const { limitMinutes, rows, onThreshold } = this.options;
    if (limitMinutes <= 0 || !(gatewayConnectedS > 0)) return;
    const month = utcMonth(this.now());
    const previous = utcMonth(new Date(Date.parse(`${month}-01T00:00:00Z`) - 1));
    const crossed = await rows.update((items) => {
      const kept = items.filter((r) => r.month >= previous);
      const current = kept.find((r) => r.month === month) ?? {
        month,
        participant_s: 0,
        alerted: [],
      };
      const participantS =
        Math.round((current.participant_s + PARTICIPANTS_PER_CALL * gatewayConnectedS) * 10) / 10;
      const usedShare = (participantS / 60 / limitMinutes) * 100;
      // Marked under the lock so concurrent call ends send one email; unmarked below if the
      // send fails, so the next call end tries again.
      const fresh: number[] =
        onThreshold === undefined
          ? []
          : LIVEKIT_ALERT_SHARES.filter(
              (share) => usedShare >= share && !current.alerted.includes(share),
            );
      const next: LivekitMonthRow = {
        month,
        participant_s: participantS,
        alerted: [...current.alerted, ...fresh],
      };
      const others = kept.filter((r) => r.month !== month);
      return {
        items: [...others, next],
        result: { fresh, share: fresh.at(-1), usedMinutes: Math.floor(participantS / 60) },
      };
    });
    if (crossed.share === undefined || onThreshold === undefined) return;
    const { share, usedMinutes } = crossed;
    // A sender that throws (sync or async) counts as not sent.
    const sent = await Promise.resolve()
      .then(() => onThreshold(share, usedMinutes, limitMinutes))
      .catch(() => false);
    if (sent) return;
    // Not sent: unmark this call's thresholds so the owner still hears before the cap.
    await rows.update((items) => ({
      items: items.map((r) =>
        r.month === month
          ? { ...r, alerted: r.alerted.filter((share) => !crossed.fresh.includes(share)) }
          : r,
      ),
      result: undefined,
    }));
  }
}
