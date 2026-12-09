import type { ErrorResponse, PlanId } from '@twring/contracts';

import type { TrialRefusal } from './service';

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

/**
 * The 429 body for a Listen or voice note refused for voice minutes. Old apps know only
 * `daily_limit_reached`; they get the same plain message with it, as calls do.
 */
export function minutesUsedUpBody(
  refusal: { plan: PlanId; resetsAt?: Date | undefined },
  planErrors: boolean,
  requestId: string,
): ErrorResponse {
  return {
    error: {
      code: planErrors ? 'minutes_used_up' : 'daily_limit_reached',
      message: minutesUsedUpMessage(refusal.plan, refusal.resetsAt),
      request_id: requestId,
      ...(refusal.resetsAt !== undefined && { resets_at: refusal.resetsAt.toISOString() }),
    },
  };
}

/** What a person reads when `POST /v1/me/trial` is refused (409 `trial_unavailable`). */
export function trialRefusedMessage(reason: TrialRefusal): string {
  switch (reason) {
    case 'used_email':
      return "This phone or email already had a Twring trial. You're on Free: 15 voice minutes a month.";
    case 'used_phone':
      // A second account on a phone has a 0-minute Free bucket (owner, Q3), so no "15 minutes".
      return 'This phone already has a free Twring account. You can still choose a plan in Settings.';
    case 'not_new':
      return "Trials are for new accounts. You're on Free: 15 voice minutes a month.";
    case 'not_on':
      return 'Trials are not open yet. Try again later.';
  }
}
