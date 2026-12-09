import type { PlanId } from '@twring/contracts';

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
] as const;

/** What a person hears when a call, Listen or voice note is refused for voice minutes (ADR-057). */
export function minutesUsedUpMessage(plan: PlanId, resetsAt?: Date): string {
  if (plan === 'trial') {
    return "You've used today's 30 trial minutes. More tomorrow, or choose a plan in Settings.";
  }
  // The testers' month is today's daily allowance (card), so it keeps today's daily wording.
  if (plan === 'tester') return "You've used today's calling time. It resets at midnight UTC.";
  if (resetsAt === undefined) return "You've used your voice minutes. Choose a plan in Settings.";
  const day = `${resetsAt.getUTCDate()} ${MONTHS[resetsAt.getUTCMonth()]!}`;
  return `You've used this month's voice minutes. They come back on ${day}, or choose a plan in Settings.`;
}
