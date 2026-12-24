import type { MeUsagePlan } from '@twring/contracts';

import { rulesFor, type Standing } from './meter';

/**
 * The `plan` block of `GET /v1/me/usage` (ADR-057). `billing` is what the person lives under now:
 * `on` while their plan is enforced, `shadow` while minutes are only metered.
 */
export function planBlock(
  billing: 'shadow' | 'on',
  s: Standing,
  extra: { founding: boolean; trialAvailable: boolean; store?: 'app_store' | 'play_store' },
): MeUsagePlan {
  // A blocked Free (second account on a phone) shows its 0-second allowance, matching seconds_left.
  const rules = rulesFor(s.plan);
  return {
    billing,
    id: s.plan.id,
    period_seconds_allowed: rules.periodSeconds,
    period_seconds_used: Math.floor(s.periodUsed),
    // Its minutes never come back, so it shows no reset date.
    period_resets_at:
      s.plan.freeBlocked === true ? null : (s.plan.period?.endsAt.toISOString() ?? null),
    day_seconds_allowed: rules.daySeconds,
    day_seconds_used: Math.floor(s.dayUsed),
    topup_seconds: Math.floor(s.topup),
    seconds_left: s.secondsLeft,
    ...(s.plan.trialEndsAt !== undefined && { trial_ends_at: s.plan.trialEndsAt.toISOString() }),
    ...(s.plan.testerEndsAt !== undefined && {
      tester_ends_at: s.plan.testerEndsAt.toISOString(),
    }),
    offering: rules.hidesPaywall ? 'none' : extra.founding ? 'founding' : 'default',
    can_buy_topup: rules.canBuyTopUp,
    paywall: !rules.hidesPaywall,
    storage_bytes_allowed: rules.storageBytes,
    ...(extra.store !== undefined && { store: extra.store }),
    trial_available: extra.trialAvailable,
  };
}
