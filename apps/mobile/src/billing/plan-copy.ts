import type { MeUsagePlan, PlanId } from '@twring/contracts';

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

/** The plan as people read it. */
export function planName(id: PlanId): string {
  switch (id) {
    case 'free':
      return 'Free';
    case 'trial':
      return 'Free trial';
    case 'tester':
      return 'Tester month';
    case 'plus':
      return 'Plus';
    case 'pro':
      return 'Pro';
    case 'complimentary':
      return 'Unlimited';
  }
}

const minutes = (seconds: number) => Math.floor(seconds / 60);

/** "1 March" (UTC, the server's calendar). */
export function dayMonth(iso: string): string {
  const date = new Date(iso);
  return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()] ?? ''}`.trim();
}

/** The one line under the plan name: how many voice minutes are left, and when more come. */
export function minutesLine(plan: MeUsagePlan): string {
  if (plan.seconds_left === null) return 'Unlimited voice minutes.';
  const left = minutes(plan.seconds_left);
  if (plan.topup_seconds > 0) {
    return `${left} voice minutes left, including ${minutes(plan.topup_seconds)} top-up minutes.`;
  }
  if (plan.period_seconds_allowed === null && plan.day_seconds_allowed !== null) {
    const kind = plan.id === 'trial' ? 'trial minutes' : 'voice minutes';
    return `${left} of ${minutes(plan.day_seconds_allowed)} ${kind} left today.`;
  }
  if (plan.period_seconds_allowed === null) return `${left} voice minutes left.`;
  const line = `${left} of ${minutes(plan.period_seconds_allowed)} voice minutes left.`;
  return plan.period_resets_at === null
    ? line
    : `${line} Back on ${dayMonth(plan.period_resets_at)}.`;
}

/** Fixed words for plans and the minutes-used-up ending. */
export const planCopy = {
  seePlans: 'See plans',
  seePlansHint: 'Opens your plan and voice minutes',
  minutesUsedUp: "You've used your voice minutes. Choose a plan in Settings.",
  noMinutes: 'Your agents can ring you again when your voice minutes come back.',
} as const;
