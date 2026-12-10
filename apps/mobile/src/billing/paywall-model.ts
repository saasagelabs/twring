import type { MeUsagePlan } from '@twring/contracts';

import type { Offer, StorePackage } from '@/platform/purchases-core';

import { dayMonth, minutesLine } from './plan-copy';

export type PaidPlan = 'plus' | 'pro';

export interface PlanCard {
  id: 'free' | PaidPlan;
  name: string;
  /** The store's billed price and its length, the most prominent price on the card. */
  price?: string;
  body: string;
  note?: string;
  current: boolean;
  pkg?: StorePackage;
}

export type PaywallButton = 'buy' | 'restore' | 'manage' | 'retry' | 'close';

export interface PaywallModel {
  /** offer: prices to show; offer_failed: the store gave none; tester and none: nothing to buy. */
  kind: 'offer' | 'offer_failed' | 'tester' | 'none';
  currentLine: string;
  cards: PlanCard[];
  primary?: PaidPlan;
  showTopUp: boolean;
  topUp?: { pkg: StorePackage; line: string };
  lines: string[];
  buttons: PaywallButton[];
  links: ('terms' | 'privacy')[];
}

export const paywallCopy = {
  title: 'Choose a plan',
  voiceMinutes:
    'Calls count by the clock. Listen counts 900 characters as a minute. Voice notes count their length.',
  offerFailed: "We couldn't load the prices. Check your connection and try again.",
  founding: 'Founding price, for life. 20% below Plus.',
  appleManage: 'Manage or cancel in Settings, Apple ID, Subscriptions.',
  gst: 'Prices include GST.',
  localTax: 'Prices plus local tax where applicable.',
} as const;

const BODY = {
  free: '15 voice minutes a month.',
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
  /** A trial or a complimentary account is not the Free plan, so no card says "Your plan". */
  const onFree = plan.id === 'free';
  const card = (id: PaidPlan, pkg: StorePackage | undefined, name: string): PlanCard => ({
    id,
    name,
    body: BODY[id],
    current: current === id,
    ...(loaded && pkg !== undefined ? { price: priceText(pkg), pkg } : {}),
    ...(id === 'plus' && plan.offering === 'founding' ? { note: paywallCopy.founding } : {}),
  });
  const cards: PlanCard[] = [
    { id: 'free', name: 'Free', body: BODY.free, current: onFree },
    card('plus', offer?.plus, 'Plus'),
    card('pro', offer?.pro, 'Pro'),
  ];

  const wanted: PaidPlan | undefined =
    current === 'free' ? 'plus' : current === 'plus' ? 'pro' : undefined;
  const primary =
    loaded && wanted !== undefined && cards.some((c) => c.id === wanted && c.pkg !== undefined)
      ? wanted
      : undefined;

  const paid = current !== 'free';
  const topUpPkg = loaded && paid && plan.can_buy_topup ? offer?.topup : undefined;
  const topUp =
    topUpPkg === undefined
      ? undefined
      : {
          pkg: topUpPkg,
          line: `100 voice minutes, ${topUpPkg.priceString}, one time. They never expire.`,
        };

  const currency = offer?.plus?.currencyCode ?? offer?.pro?.currencyCode;
  const lines: string[] = [paywallCopy.voiceMinutes];
  if (loaded) {
    lines.push(renewLine(platform));
    if (platform === 'ios') lines.push(paywallCopy.appleManage);
    lines.push(currency === 'INR' ? paywallCopy.gst : paywallCopy.localTax);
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
    showTopUp: topUp !== undefined,
    ...(topUp === undefined ? {} : { topUp }),
    lines,
    buttons,
    links: ['terms', 'privacy'],
  };
}
