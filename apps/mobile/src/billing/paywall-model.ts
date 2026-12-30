import type { MeUsagePlan } from '@twring/contracts';

import type { Offer, StorePackage } from '@/platform/purchases-core';

import { dayMonth, minutesLine } from './plan-copy';

export type PaidPlan = 'plus' | 'pro';

export interface PlanCard {
  id: PaidPlan;
  name: string;
  /** The store's billed price and its length, the most prominent price on the card. */
  price?: string;
  body: string;
  note?: string;
  current: boolean;
  /**
   * The card is a choice the person taps: only on Free or a trial, where Plus and Pro are both
   * open. On Plus the one way up is the upgrade button; on Pro nothing is bought from the cards.
   */
  selectable: boolean;
  pkg?: StorePackage;
}

export type PaywallButton = 'buy' | 'restore' | 'manage' | 'retry' | 'close';

export interface PaywallModel {
  /** offer: prices to show; offer_failed: the store gave none; tester and none: nothing to buy. */
  kind: 'offer' | 'offer_failed' | 'tester' | 'none';
  currentLine: string;
  cards: PlanCard[];
  /** The plan the footer button buys when the person has not tapped a card. */
  primary?: PaidPlan;
  /** True on Plus: the footer button upgrades to Pro instead of starting a plan. */
  upgrade: boolean;
  showTopUp: boolean;
  topUp?: { pkg: StorePackage; line: string };
  lines: string[];
  buttons: PaywallButton[];
  links: ('terms' | 'privacy')[];
}

export const paywallCopy = {
  title: 'Choose a plan',
  offerFailed: "We couldn't load the prices. Check your connection and try again.",
  founding: 'Founding price, for life. 20% below Plus.',
  appleManage: 'Manage or cancel in Settings, Apple ID, Subscriptions.',
  // One line for every country: the store's price may or may not include tax there.
  finalPrice: 'Your store shows the final price before you pay.',
} as const;

const BODY = {
  plus: '120 voice minutes a month. All voices. 1 GB for files.',
  pro: '250 voice minutes a month. All voices. 5 GB for files.',
} as const;

function renewLine(platform: 'ios' | 'android'): string {
  const account = platform === 'ios' ? 'Apple ID' : 'Google account';
  const store = platform === 'ios' ? 'App Store' : 'Google Play';
  return (
    'Plus and Pro renew automatically every month until you cancel. ' +
    `Payment is charged to your ${account} when you confirm. ` +
    'Your account is charged for the next month within 24 hours before the current one ends. ' +
    `Cancel at least 24 hours before the end of the period in ${store} subscriptions; you keep the plan until then.`
  );
}

const priceText = (pkg: StorePackage) =>
  pkg.period === 'month' ? `${pkg.priceString} a month` : `${pkg.priceString} one time`;

/**
 * What the plan screen shows, from the plan block and what the store sells this person. Pure, so
 * every store disclosure is pinned by a test. Prices only ever come from the store.
 */
export function paywallModel(
  plan: MeUsagePlan,
  offer: Offer | undefined,
  platform: 'ios' | 'android',
): PaywallModel {
  const currentLine = minutesLine(plan);
  if (plan.id === 'tester') {
    const until =
      plan.tester_ends_at === undefined ? '' : ` until ${dayMonth(plan.tester_ends_at)}`;
    return {
      cards: [],
      upgrade: false,
      showTopUp: false,
      links: [],
      kind: 'tester',
      currentLine,
      lines: [`You're on your free tester month${until}. Plans open after that.`],
      buttons: ['close'],
    };
  }
  if (plan.billing !== 'on' || !plan.paywall || plan.offering === 'none') {
    return {
      cards: [],
      upgrade: false,
      showTopUp: false,
      links: [],
      kind: 'none',
      currentLine,
      lines: [],
      buttons: ['close'],
    };
  }

  const loaded = offer !== undefined && (offer.plus !== undefined || offer.pro !== undefined);
  const current = plan.id === 'plus' || plan.id === 'pro' ? plan.id : 'free';
  const card = (id: PaidPlan, pkg: StorePackage | undefined, name: string): PlanCard => {
    const priced = loaded && pkg !== undefined;
    return {
      id,
      name,
      body: BODY[id],
      current: current === id,
      selectable: priced && current === 'free',
      ...(priced ? { price: priceText(pkg), pkg } : {}),
      ...(id === 'plus' && plan.offering === 'founding' ? { note: paywallCopy.founding } : {}),
    };
  };
  const cards: PlanCard[] = [card('plus', offer?.plus, 'Plus'), card('pro', offer?.pro, 'Pro')];

  const wanted: PaidPlan | undefined =
    current === 'free' ? 'plus' : current === 'plus' ? 'pro' : undefined;
  const primary =
    loaded && wanted !== undefined && cards.some((c) => c.id === wanted && c.pkg !== undefined)
      ? wanted
      : undefined;

  // Everyone who sees the plan screen may top up; the server still decides via can_buy_topup.
  const topUpPkg = loaded && plan.can_buy_topup ? offer?.topup : undefined;
  const topUp =
    topUpPkg === undefined
      ? undefined
      : {
          pkg: topUpPkg,
          line: `100 voice minutes, ${topUpPkg.priceString}, one time. They never expire.`,
        };

  const lines: string[] = [];
  if (loaded) {
    lines.push(renewLine(platform));
    if (platform === 'ios') lines.push(paywallCopy.appleManage);
    lines.push(paywallCopy.finalPrice);
  } else {
    lines.push(paywallCopy.offerFailed);
  }

  const buttons: PaywallButton[] = [loaded ? 'buy' : 'retry', 'restore'];
  if (plan.store !== undefined) buttons.push('manage');
  buttons.push('close');

  return {
    kind: loaded ? 'offer' : 'offer_failed',
    currentLine,
    cards,
    ...(primary === undefined ? {} : { primary }),
    upgrade: current === 'plus' && primary === 'pro',
    showTopUp: topUp !== undefined,
    ...(topUp === undefined ? {} : { topUp }),
    lines,
    buttons,
    links: ['terms', 'privacy'],
  };
}

/**
 * The footer button for the card it buys: "Get Plus, $9.99 a month", or on Plus
 * "Upgrade to Pro, $19.99 a month". Only for a priced card.
 */
export function buyLabel(card: PlanCard, upgrade = false): string {
  return `${upgrade ? 'Upgrade to' : 'Get'} ${card.name}, ${card.price ?? ''}`;
}

/**
 * The plan the footer button buys: the tapped card while it is still a choice, else the model's
 * default (Plus on Free, Pro on Plus, nothing on Pro).
 */
export function selectionFor(
  model: PaywallModel,
  selected: PaidPlan | undefined,
): PaidPlan | undefined {
  if (selected !== undefined && model.cards.some((c) => c.id === selected && c.selectable)) {
    return selected;
  }
  return model.primary;
}
