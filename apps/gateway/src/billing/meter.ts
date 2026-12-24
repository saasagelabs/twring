import type { PlanId } from '@twring/contracts';
import { z } from 'zod';

import { utcDay } from '../calls/daily-limits';
import type { Collection } from '../store/collection';

import type { BillingAccount, BillingAccounts } from './accounts';
import { PLAN_RULES, TRIAL_DAYS, freePeriod, type PlanRules } from './plans';

/** One row per user and period in `minute-usage.json`; `day`/`day_seconds` hold the latest UTC day only. */
export const usageRowSchema = z.object({
  user_id: z.string().min(1),
  period: z.string().min(1).max(64),
  period_seconds: z.number().nonnegative(),
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  day_seconds: z.number().nonnegative(),
  /** Store periods (`p:` rows) only: when that period ends, so a late debit can tell it held the call. */
  ends_at: z.iso.datetime().optional(),
});
export type UsageRow = z.infer<typeof usageRowSchema>;

export interface ResolvedPlan {
  id: PlanId;
  period: { key: string; startsAt: Date; endsAt: Date } | null;
  trialEndsAt?: Date;
  testerEndsAt?: Date;
  /** Free on a phone whose free minutes another account holds: a 0-second bucket. */
  freeBlocked?: boolean;
}

export type DebitKind = 'call' | 'listen' | 'voice_note';

const DAY_MS = 86_400_000;
/** Period rows not debited for this long are dropped (two store months and a margin). */
const KEEP_ROW_MS = 70 * DAY_MS;
const STORE_PERIOD_PREFIX = 'p:';

/** The plan in force at `now`: complimentary, tester, store entitlement, trial, else Free. */
export function resolvePlan(
  account: BillingAccount,
  now: Date,
  complimentary: boolean,
): ResolvedPlan {
  if (complimentary) return { id: 'complimentary', period: null };
  const at = now.getTime();
  if (account.tester_until !== undefined && Date.parse(account.tester_until) > at) {
    return { id: 'tester', period: null, testerEndsAt: new Date(account.tester_until) };
  }
  const ent = account.entitlement;
  if (ent !== undefined && Date.parse(ent.expires_at) > at) {
    return {
      id: ent.plan,
      period: {
        key: `${STORE_PERIOD_PREFIX}${ent.period_started_at}`,
        startsAt: new Date(ent.period_started_at),
        endsAt: new Date(ent.expires_at),
      },
    };
  }
  if (account.trial_started_at !== undefined) {
    const ends = Date.parse(account.trial_started_at) + TRIAL_DAYS * DAY_MS;
    if (ends > at) return { id: 'trial', period: null, trialEndsAt: new Date(ends) };
  }
  return {
    id: 'free',
    period: freePeriod(now),
    // An account from before launch is never blocked, even by a mark made before the backfill.
    ...(account.free_blocked === true && !account.existing && { freeBlocked: true }),
  };
}

/** The plan's rules, with a blocked Free given no plan seconds (bought top-up still counts). */
export function rulesFor(plan: ResolvedPlan): PlanRules {
  const rules = PLAN_RULES[plan.id];
  return plan.freeBlocked === true ? { ...rules, periodSeconds: 0 } : rules;
}

export interface Standing {
  plan: ResolvedPlan;
  periodUsed: number;
  dayUsed: number;
  topup: number;
  /** Seconds the person can still spend now (plan plus top-up); null = unlimited. */
  secondsLeft: number | null;
}

/** The key a day-only plan (trial, tester) keeps its row under. */
const dayPeriodKey = (plan: PlanId) => `d:${plan}`;

function planSecondsLeft(rules: PlanRules, periodUsed: number, dayUsed: number): number {
  const byPeriod = rules.periodSeconds === null ? Infinity : rules.periodSeconds - periodUsed;
  const byDay = rules.daySeconds === null ? Infinity : rules.daySeconds - dayUsed;
  return Math.max(0, Math.min(byPeriod, byDay));
}

/**
 * The store period that held `when`: the newest earlier `p:` row of this user that started by then
 * and had not yet ended. A row without an end (or one that ended before `when`, as for a lapsed
 * subscription) never matches, so a call made on Free is not charged to an old, used-up period.
 */
function earlierStorePeriodKey(
  rows: readonly UsageRow[],
  userId: string,
  when: Date,
): string | undefined {
  let best: { key: string; startsAt: number } | undefined;
  for (const row of rows) {
    if (row.user_id !== userId || !row.period.startsWith(STORE_PERIOD_PREFIX)) continue;
    const startsAt = Date.parse(row.period.slice(STORE_PERIOD_PREFIX.length));
    if (!Number.isFinite(startsAt) || startsAt > when.getTime()) continue;
    if (row.ends_at === undefined || Date.parse(row.ends_at) <= when.getTime()) continue;
    if (best === undefined || startsAt > best.startsAt) best = { key: row.period, startsAt };
  }
  return best?.key;
}

/**
 * Voice minutes per user: plan seconds per period and UTC day, then bought top-up seconds. Usage
 * past the allowance still lands on the period row (so reports show the overrun) while
 * `secondsLeft` floors at the top-up balance. Enforcement timing is the billing service's job.
 */
export class MinuteMeter {
  constructor(
    private readonly rows: Collection<UsageRow>,
    private readonly accounts: BillingAccounts,
    private readonly now: () => Date,
    private readonly opts: { complimentary: (userId: string) => boolean },
  ) {}

  async standing(userId: string): Promise<Standing> {
    const now = this.now();
    const account = await this.accounts.ensure(userId);
    const plan = resolvePlan(account, now, this.opts.complimentary(userId));
    const rules = rulesFor(plan);
    const key = plan.period?.key ?? dayPeriodKey(plan.id);
    const row = (await this.rows.read()).find((r) => r.user_id === userId && r.period === key);
    const periodUsed = row?.period_seconds ?? 0;
    const dayUsed = row !== undefined && row.day === utcDay(now) ? row.day_seconds : 0;
    const topup = account.topup_seconds;
    if (rules.periodSeconds === null && rules.daySeconds === null) {
      return { plan, periodUsed, dayUsed, topup, secondsLeft: null };
    }
    const left = planSecondsLeft(rules, periodUsed, dayUsed);
    return { plan, periodUsed, dayUsed, topup, secondsLeft: Math.floor(left + topup) };
  }

  /**
   * Support and staging only (`billing:grant --used-seconds`): sets the plan seconds used in the
   * current period, and today, to `seconds`. Does nothing for a complimentary account, which has
   * no usage to set, and then returns false.
   */
  async setUsed(userId: string, seconds: number): Promise<boolean> {
    const now = this.now();
    const account = await this.accounts.ensure(userId);
    const plan = resolvePlan(account, now, this.opts.complimentary(userId));
    if (plan.id === 'complimentary') return false;
    const key = plan.period?.key ?? dayPeriodKey(plan.id);
    await this.rows.update((items) => {
      const next: UsageRow = {
        user_id: userId,
        period: key,
        period_seconds: seconds,
        day: utcDay(now),
        day_seconds: seconds,
        ...(plan.period !== null &&
          key.startsWith(STORE_PERIOD_PREFIX) && { ends_at: plan.period.endsAt.toISOString() }),
      };
      const kept = items.filter((r) => !(r.user_id === userId && r.period === key));
      return { items: [...kept, next], result: undefined };
    });
    return true;
  }

  /** Removes every minute row of the user (Delete my data). */
  async deleteAllForUser(userId: string): Promise<void> {
    await this.rows.update((items) => ({
      items: items.filter((row) => row.user_id !== userId),
      result: undefined,
    }));
  }

  /**
   * Takes `seconds` of `kind` from the user's allowance. A call passes `at` (its start) so it counts
   * in the period in force when it began, even if the store renewed the plan mid-call.
   */
  async debit(userId: string, seconds: number, kind: DebitKind, at?: Date): Promise<void> {
    if (!Number.isFinite(seconds) || seconds <= 0) return;
    const when = at ?? this.now();
    const account = await this.accounts.ensure(userId);
    const plan = resolvePlan(account, when, this.opts.complimentary(userId));
    const paidRules = rulesFor(plan);
    if (plan.id === 'complimentary' || (!paidRules.countsSpeech && kind !== 'call')) return;
    const now = this.now();
    // The plan `when` fell under had the account not bought anything: a trial, or Free whose
    // month row shows it was really used then. A Free row is required so a renewal with no earlier
    // usage row still counts in the new period.
    const unpaid = resolvePlan({ ...account, entitlement: undefined }, when, false);
    const unpaidBucket = (items: readonly UsageRow[]) => {
      if (unpaid.id === 'trial') return { key: dayPeriodKey('trial'), rules: rulesFor(unpaid) };
      if (unpaid.id !== 'free' || unpaid.period === null) return undefined;
      const freeKey = unpaid.period.key;
      const used = items.some((r) => r.user_id === userId && r.period === freeKey);
      return used ? { key: freeKey, rules: rulesFor(unpaid) } : undefined;
    };
    // A call counts on the UTC day it started, so a trial call across midnight uses that day.
    const day = utcDay(when);
    const fromPlan = await this.rows.update((items) => {
      // The account may already hold a renewed entitlement whose period starts after `when`; the
      // call then belongs to the earlier store period, if one was ever debited, else to the trial
      // or Free allowance it began under (a first purchase made mid-call).
      let rules = paidRules;
      let key: string;
      if (plan.period === null) {
        key = dayPeriodKey(plan.id);
      } else if (when < plan.period.startsAt) {
        const storeKey = earlierStorePeriodKey(items, userId, when);
        const before = storeKey === undefined ? unpaidBucket(items) : undefined;
        key = storeKey ?? before?.key ?? plan.period.key;
        if (before !== undefined) rules = before.rules;
      } else {
        key = plan.period.key;
      }
      const row = items.find((r) => r.user_id === userId && r.period === key);
      const periodUsed = row?.period_seconds ?? 0;
      // A row keeps its latest day only: a late debit for an earlier day than the row's counts
      // in the period but cannot reset the newer day.
      const stale = row !== undefined && row.day > day;
      const dayUsed = row !== undefined && row.day === day ? row.day_seconds : 0;
      const left = stale
        ? planSecondsLeft({ ...rules, daySeconds: null }, periodUsed, 0)
        : planSecondsLeft(rules, periodUsed, dayUsed);
      const endsAt =
        plan.period !== null && key === plan.period.key
          ? plan.period.endsAt.toISOString()
          : row?.ends_at;
      const next: UsageRow = {
        user_id: userId,
        period: key,
        period_seconds: periodUsed + seconds,
        day: stale ? row.day : day,
        day_seconds: stale ? row.day_seconds : dayUsed + seconds,
        ...(key.startsWith(STORE_PERIOD_PREFIX) && endsAt !== undefined && { ends_at: endsAt }),
      };
      const kept = items.filter(
        (r) => !(r.user_id === userId && r.period === key) && keepRow(r, now),
      );
      return { items: [...kept, next], result: Math.min(seconds, left) };
    });
    const overflow = seconds - fromPlan;
    if (overflow > 0 && account.topup_seconds > 0) {
      await this.accounts.update(userId, (a) => ({
        ...a,
        topup_seconds: Math.max(0, Math.round(a.topup_seconds - overflow)),
      }));
    }
  }
}

function keepRow(row: UsageRow, now: Date): boolean {
  return Date.parse(`${row.day}T00:00:00Z`) > now.getTime() - KEEP_ROW_MS;
}
