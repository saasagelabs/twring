import type { MeUsagePlan } from '@twring/contracts';

import type { StorePackage } from '@/platform/purchases-core';

import { buyLabel, type PaidPlan, type PaywallModel } from './paywall-model';
import { dayMonth } from './plan-copy';

/** Less than this left and a call is as good as refused: the screen may offer more. */
const NEARLY_NONE_S = 60;

/** One thing to buy on the "No calling time left" screen. */
export interface UsedUpChoice {
  id: PaidPlan | 'topup';
  title: string;
  detail: string;
  price: string;
  button: string;
  pkg: StorePackage;
}

/** The person has no minutes to call with. An unlimited plan never runs out. */
export function outOfMinutes(plan: MeUsagePlan): boolean {
  return plan.seconds_left !== null && plan.seconds_left < NEARLY_NONE_S;
}

/** What the "No calling time left" screen says about a payment or a restore. */
export const usedUpCopy = {
  onItsWay: 'Your payment is on its way. Your minutes arrive in a moment.',
  ready: 'Your voice minutes are here. You can call again.',
  restoredEmpty: 'Your purchases are restored, but you have no voice minutes left right now.',
} as const;

/** Why calls stopped and when they come back by themselves, without buying anything. */
export function usedUpLine(plan: MeUsagePlan): string {
  if (plan.id === 'trial') return "You've used today's trial minutes. More come tomorrow.";
  const back =
    plan.period_resets_at === null ? '' : ` They come back on ${dayMonth(plan.period_resets_at)}.`;
  return `You've used this month's voice minutes.${back}`;
}

/**
 * What can be bought right there, one-time minutes first. Only with the store's own prices, and
 * never a plan the person already has: nothing here means the screen looks as it did.
 */
export function usedUpChoices(model: PaywallModel): UsedUpChoice[] {
  if (model.kind !== 'offer') return [];
  const choices: UsedUpChoice[] = [];
  if (model.topUp !== undefined) {
    const { pkg } = model.topUp;
    choices.push({
      id: 'topup',
      title: '100 minutes',
      detail: 'One time. They never expire.',
      price: pkg.priceString,
      button: `Buy 100 minutes, ${pkg.priceString}`,
      pkg,
    });
  }
  for (const card of model.cards) {
    const open = card.selectable || (model.upgrade && card.id === model.primary);
    if (!open || card.pkg === undefined) continue;
    choices.push({
      id: card.id,
      title: card.name,
      detail: `${card.id === 'plus' ? 120 : 250} minutes every month.`,
      price: card.price ?? '',
      button: buyLabel(card, model.upgrade),
      pkg: card.pkg,
    });
  }
  return choices;
}
