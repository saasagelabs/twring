import { DEMO_CALLS_PER_MONTH } from '@twring/contracts';
import { z } from 'zod';

import type { Collection } from '../store/collection';

/** One row per person per UTC calendar month in `demo-month-usage.json`. */
export const demoMonthRowSchema = z.object({
  user_id: z.string().min(1),
  /** UTC month, `YYYY-MM`. */
  month: z.string().regex(/^\d{4}-\d{2}$/),
  calls: z.number().int().nonnegative(),
});
export type DemoMonthRow = z.infer<typeof demoMonthRowSchema>;

export type DemoMonthAdmission =
  | {
      admitted: true;
      /** The month the call counts against, for a refund. */
      month: string;
    }
  | { admitted: false; resetsAt: Date };

export function utcMonth(now: Date): string {
  return now.toISOString().slice(0, 7);
}

export function nextUtcMonthStart(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
}

/** The month before `month` (`YYYY-MM`), so a refund across the 1st still finds its row. */
function previousMonth(month: string): string {
  const [year, mon] = month.split('-').map(Number) as [number, number];
  return utcMonth(new Date(Date.UTC(year, mon - 2, 1)));
}

/**
 * The demo line's monthly count (card: 10 a month, on top of 3 a day). Routes count from shadow
 * on and refuse only while billing is enforced. Rows older than last month are pruned on write.
 */
export class DemoMonth {
  constructor(
    private readonly rows: Collection<DemoMonthRow>,
    private readonly now: () => Date = () => new Date(),
    private readonly perMonth: number = DEMO_CALLS_PER_MONTH,
  ) {}

  /** Counts a demo call, or refuses it when this month's calls are used. Atomic under the lock. */
  admit(userId: string): Promise<DemoMonthAdmission> {
    const now = this.now();
    const month = utcMonth(now);
    return this.rows.update<DemoMonthAdmission>((items) => {
      const kept = prune(items, month);
      const index = kept.findIndex((r) => r.user_id === userId && r.month === month);
      const used = kept[index]?.calls ?? 0;
      if (used >= this.perMonth) {
        return { items: kept, result: { admitted: false, resetsAt: nextUtcMonthStart(now) } };
      }
      const next = { user_id: userId, month, calls: used + 1 };
      return {
        items: index === -1 ? [...kept, next] : kept.map((r, i) => (i === index ? next : r)),
        result: { admitted: true, month },
      };
    });
  }

  /** Gives back a counted call that never started. */
  async refund(userId: string, month: string): Promise<void> {
    await this.rows.update((items) => ({
      items: items.map((r) =>
        r.user_id === userId && r.month === month ? { ...r, calls: Math.max(0, r.calls - 1) } : r,
      ),
      result: undefined,
    }));
  }
}

/** Keeps this month and last month (a refund may land just after the 1st). */
function prune(items: readonly DemoMonthRow[], month: string): DemoMonthRow[] {
  const last = previousMonth(month);
  return items.filter((r) => r.month >= last);
}
