import type { MeUsageResponse } from '@twring/contracts';

/** The first notice shows at this much calling left today. */
export const FIVE_MINUTES_SECONDS = 5 * 60;
/** The second notice replaces it at this much left. */
export const ONE_MINUTE_SECONDS = 60;

export type TimeLeftNotice = 'five' | 'one';

/**
 * `plan`: the person's voice minutes while billing is on (ADR-057); `paid`: the same on Plus or Pro,
 * the only plans that can top up; `noPaywall`: the same where the app hides the paywall (the
 * testers' month), so it names no plan or top-up; `daily`: today's allowance.
 */
export type TimeLeftKind = 'plan' | 'paid' | 'noPaywall' | 'daily';

export const TIME_LEFT_COPY: Record<TimeLeftKind, Record<TimeLeftNotice, string>> = {
  plan: {
    five: 'About 5 voice minutes left.',
    one: 'About 1 voice minute left. Choose a plan in Settings.',
  },
  noPaywall: {
    five: 'About 5 voice minutes left.',
    one: 'About 1 voice minute left.',
  },
  paid: {
    five: 'About 5 voice minutes left.',
    one: 'About 1 voice minute left. Top up or choose a plan in Settings.',
  },
  daily: {
    five: 'About 5 minutes of calling left today.',
    one: 'About 1 minute of calling left today.',
  },
};

export function timeLeftCopy(notice: TimeLeftNotice, kind: TimeLeftKind): string {
  return TIME_LEFT_COPY[kind][notice];
}

/**
 * What runs out first when the call connects: the plan's voice minutes (billing on only) or
 * today's allowance. Both can apply at once (a preview user, or anyone before BILLING_START_AT,
 * keeps the daily seconds while the plan is enforced), and the gateway ends the call at the
 * earlier one, so the warning follows that one. Undefined when neither limits the call.
 */
function limitAtConnect(
  usage: MeUsageResponse | undefined,
): { seconds: number; kind: TimeLeftKind } | undefined {
  if (usage === undefined) return undefined;
  const daily =
    usage.call_seconds_allowed === null
      ? undefined
      : Math.max(0, usage.call_seconds_allowed - usage.call_seconds_used);
  const plan = usage.plan?.billing === 'on' ? usage.plan : undefined;
  const planSeconds = plan?.seconds_left ?? null;
  if (plan !== undefined && planSeconds !== null && (daily === undefined || planSeconds <= daily)) {
    const kind: TimeLeftKind =
      plan.paywall === false
        ? 'noPaywall'
        : plan.id === 'plus' || plan.id === 'pro'
          ? 'paid'
          : 'plan';
    return { seconds: planSeconds, kind };
  }
  return daily === undefined ? undefined : { seconds: daily, kind: 'daily' };
}

/** Plan wording only when billing is on and the plan runs out first; else today's wording. */
export function timeLeftKind(usage: MeUsageResponse | undefined): TimeLeftKind {
  return limitAtConnect(usage)?.kind ?? 'daily';
}

/**
 * Seconds of calling left when the call connected, or undefined when calling is unlimited or the
 * usage could not be read. With billing on, the lower of the plan's `seconds_left` (null:
 * unlimited) and today's allowance; otherwise today's allowance. The gateway adds a call's seconds only when it finishes
 * (DailyLimits.addCallSeconds), so `call_seconds_used` never includes the call in progress.
 */
export function remainingAtConnect(usage: MeUsageResponse | undefined): number | undefined {
  return limitAtConnect(usage)?.seconds;
}

/** Which notice to show, if any, `elapsedMs` into a call that started with `remainingSeconds`. */
export function timeLeftNotice(
  remainingSeconds: number | undefined,
  elapsedMs: number,
): TimeLeftNotice | undefined {
  if (remainingSeconds === undefined) return undefined;
  const left = remainingSeconds - Math.max(0, elapsedMs) / 1000;
  if (left <= ONE_MINUTE_SECONDS) return 'one';
  if (left <= FIVE_MINUTES_SECONDS) return 'five';
  return undefined;
}
