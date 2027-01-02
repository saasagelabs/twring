import type { MeUsagePlan } from '@twring/contracts';
import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import type * as ReactModule from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Offer, StorePackage } from '@/platform/purchases-core';

const mocks = vi.hoisted(() => ({
  state: [] as unknown[],
  cursor: 0,
  plan: undefined as MeUsagePlan | undefined,
  buyFlow: vi.fn(),
}));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactModule>();
  return {
    ...actual,
    useState: (initial: unknown) => {
      const slot = mocks.cursor++;
      if (!(slot in mocks.state)) mocks.state[slot] = initial;
      return [
        mocks.state[slot],
        (next: unknown) => {
          mocks.state[slot] = next;
        },
      ];
    },
    useEffect: () => undefined,
    useRef: (initial: unknown) => ({ current: initial }),
    useCallback: (fn: unknown) => fn,
  };
});
vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  Pressable: 'Pressable',
  StyleSheet: { create: (styles: unknown) => styles },
  Text: 'Text',
  View: 'View',
}));
vi.mock('@/api', () => ({ twringApi: () => undefined }));
vi.mock('@/auth', () => ({ useAuth: () => ({ status: 'signed_in', userId: 'user_1' }) }));
vi.mock('@/billing/buy-flow', () => ({ buyFlow: mocks.buyFlow, restoreFlow: vi.fn() }));
// The real modules: the `@/` path only resolves inside the app bundle, so vitest maps it by this id.
vi.mock('@/billing/paywall-model', async () => import('./paywall-model'));
vi.mock('@/billing/plan-copy', async () => import('./plan-copy'));
vi.mock('@/billing/use-plan', () => ({
  usePlan: () => ({ plan: mocks.plan, loading: false, reload: vi.fn() }),
}));
vi.mock('@/billing/use-store', async () => import('./use-store'));
vi.mock('@/components/GhostButton', () => ({ GhostButton: 'GhostButton' }));
vi.mock('@/components/Icon', () => ({ Icon: 'Icon' }));
vi.mock('@/components/PrimaryButton', () => ({ PrimaryButton: 'PrimaryButton' }));
vi.mock('@/components/Screen', () => ({ Screen: 'Screen', goBack: vi.fn() }));
vi.mock('@/components/Skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/TextButton', () => ({ TextButton: 'TextButton' }));
vi.mock('@/platform/haptics', () => ({ playCallFeedback: vi.fn() }));
vi.mock('@/platform/purchases', () => ({ purchases: () => ({}) }));
vi.mock('@/privacy/policy-sections', () => ({ PRIVACY_POLICY_URL: 'p', TERMS_URL: 't' }));
vi.mock('@/settings/open-legal', () => ({ openLegal: vi.fn() }));
vi.mock('@/theme/tokens', () => ({
  usePalette: () => new Proxy({}, { get: () => '#000' }),
  radius: new Proxy({}, { get: () => 0 }),
  space: new Proxy({}, { get: () => 0 }),
  type: new Proxy({}, { get: () => ({}) }),
}));

import PlanScreen from '../app/plan';

const freePlan: MeUsagePlan = {
  billing: 'on',
  id: 'free',
  period_seconds_allowed: 900,
  period_seconds_used: 0,
  period_resets_at: '2027-03-01T00:00:00.000Z',
  day_seconds_allowed: null,
  day_seconds_used: 0,
  topup_seconds: 0,
  seconds_left: 900,
  offering: 'default',
  can_buy_topup: true,
  paywall: true,
  storage_bytes_allowed: 100_000_000,
  trial_available: false,
};

const pkg = (productId: string, priceString: string): StorePackage => ({
  id: `$rc_${productId}`,
  productId,
  title: productId,
  priceString,
  currencyCode: 'USD',
  period: productId.startsWith('twring_topup') ? 'once' : 'month',
});

const offer: Offer = {
  plus: pkg('twring_plus_monthly', '$9.99'),
  pro: pkg('twring_pro_monthly', '$19.99'),
  topup: pkg('twring_topup_100', '$8.99'),
};

type Props = {
  label?: string;
  onPress?: () => void;
  onSelect?: () => void;
  selected?: boolean;
  card?: { id: string };
  children?: ReactNode;
  footer?: ReactNode;
};

/** useOffer's second useState slot holds the loaded offer, keyed by offering and attempt. */
function render(plan: MeUsagePlan, store: { offer: Offer | undefined } = { offer }): ReactElement {
  mocks.plan = plan;
  if (!(1 in mocks.state)) mocks.state[1] = { key: `${plan.offering}:0`, offer: store.offer };
  mocks.cursor = 0;
  return PlanScreen();
}

function elements(node: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement(node)) return [];
  const element = node as ReactElement<Props>;
  return [
    element,
    ...Children.toArray(element.props.children).flatMap(elements),
    ...elements(element.props.footer),
  ];
}

const withLabel = (tree: ReactElement, label: string) =>
  elements(tree).filter((e) => e.props.label === label);
const buyButtons = (tree: ReactElement) =>
  elements(tree).filter((e) => /^(Get|Upgrade to) /.test(e.props.label ?? ''));
const cards = (tree: ReactElement) => elements(tree).filter((e) => e.props.card !== undefined);
const choosable = (tree: ReactElement) =>
  cards(tree).filter((c) => (c.props.card as { selectable?: boolean }).selectable === true);

beforeEach(() => {
  mocks.state = [];
  mocks.buyFlow.mockReset();
  mocks.buyFlow.mockResolvedValue(undefined);
});

describe('plan screen', () => {
  it('shows Plus and Pro only, with the status as one line', () => {
    const tree = render(freePlan);
    expect(cards(tree).map((c) => c.props.card?.id)).toEqual(['plus', 'pro']);
    expect(JSON.stringify(tree)).toContain('Free: ');
    expect(JSON.stringify(tree)).not.toContain('Calls count by the clock');
  });

  it('has exactly one buy button and it follows the chosen card', () => {
    let tree = render(freePlan);
    expect(buyButtons(tree).map((b) => b.props.label)).toEqual(['Get Plus, $9.99 a month']);
    expect(cards(tree).map((c) => c.props.selected)).toEqual([true, false]);

    cards(tree)
      .find((c) => c.props.card?.id === 'pro')
      ?.props.onSelect?.();
    tree = render(freePlan);
    expect(buyButtons(tree).map((b) => b.props.label)).toEqual(['Get Pro, $19.99 a month']);
    expect(cards(tree).map((c) => c.props.selected)).toEqual([false, true]);

    buyButtons(tree)[0]?.props.onPress?.();
    expect(mocks.buyFlow).toHaveBeenCalledWith(expect.anything(), offer.pro, 'pro');
  });

  it('shows Restore, Terms and Privacy exactly once, with or without a buy button', () => {
    const plans = [freePlan, { ...freePlan, id: 'pro' as const, store: 'play_store' as const }];
    for (const plan of plans) {
      mocks.state = [];
      const tree = render(plan);
      for (const label of ['Restore purchases', 'Terms of Use', 'Privacy Policy']) {
        expect(withLabel(tree, label)).toHaveLength(1);
      }
    }
  });

  it('on Pro there is nothing to buy in the footer and no card to choose', () => {
    const pro = { ...freePlan, id: 'pro' as const, store: 'play_store' as const };
    let tree = render(pro);
    expect(buyButtons(tree)).toEqual([]);
    expect(choosable(tree)).toEqual([]);
    expect(cards(tree).map((c) => c.props.selected)).toEqual([false, false]);
    expect(withLabel(tree, 'Manage subscription')).toHaveLength(1);
    // Even a stale tap from an earlier render cannot surface a buy button.
    cards(tree)
      .find((c) => c.props.card?.id === 'plus')
      ?.props.onSelect?.();
    tree = render(pro);
    expect(buyButtons(tree)).toEqual([]);
  });

  it('on Plus no card is a choice; one button upgrades to Pro', () => {
    const plus = { ...freePlan, id: 'plus' as const, store: 'play_store' as const };
    let tree = render(plus);
    expect(choosable(tree)).toEqual([]);
    expect(cards(tree).map((c) => c.props.selected)).toEqual([false, false]);
    expect(buyButtons(tree).map((b) => b.props.label)).toEqual(['Upgrade to Pro, $19.99 a month']);
    cards(tree)
      .find((c) => c.props.card?.id === 'plus')
      ?.props.onSelect?.();
    tree = render(plus);
    expect(buyButtons(tree).map((b) => b.props.label)).toEqual(['Upgrade to Pro, $19.99 a month']);
    buyButtons(tree)[0]?.props.onPress?.();
    expect(mocks.buyFlow).toHaveBeenCalledWith(expect.anything(), offer.pro, 'pro');
  });

  it('on Free both cards are a choice and each tap moves the one button', () => {
    let tree = render(freePlan);
    expect(choosable(tree).map((c) => c.props.card?.id)).toEqual(['plus', 'pro']);
    for (const [id, label] of [
      ['pro', 'Get Pro, $19.99 a month'],
      ['plus', 'Get Plus, $9.99 a month'],
      ['pro', 'Get Pro, $19.99 a month'],
    ] as const) {
      cards(tree)
        .find((c) => c.props.card?.id === id)
        ?.props.onSelect?.();
      tree = render(freePlan);
      expect(buyButtons(tree).map((b) => b.props.label)).toEqual([label]);
      expect(cards(tree).find((c) => c.props.selected)?.props.card?.id).toBe(id);
    }
  });

  it('a Free user can buy the top-up', () => {
    const tree = render(freePlan);
    const topUp = withLabel(tree, 'Buy 100 minutes, $8.99');
    expect(topUp).toHaveLength(1);
    topUp[0]?.props.onPress?.();
    expect(mocks.buyFlow).toHaveBeenCalledWith(expect.anything(), offer.topup, 'topup');
  });

  it('a founder buys the founding package from the Plus card', () => {
    const founding: Offer = { ...offer, plus: pkg('twring_plus_founding_monthly', '$7.99') };
    const tree = render({ ...freePlan, offering: 'founding' }, { offer: founding });
    const button = buyButtons(tree);
    expect(button.map((b) => b.props.label)).toEqual(['Get Plus, $7.99 a month']);
    button[0]?.props.onPress?.();
    expect(mocks.buyFlow).toHaveBeenCalledWith(expect.anything(), founding.plus, 'plus');
    expect(JSON.stringify(tree)).toContain('Founding price, for life. 20% below Plus.');
  });

  it('prices that failed to load: a retry, no buy button, nothing selectable', () => {
    const tree = render(freePlan, { offer: undefined });
    expect(buyButtons(tree)).toEqual([]);
    expect(withLabel(tree, 'Try again')).toHaveLength(1);
    expect(withLabel(tree, 'Restore purchases')).toHaveLength(1);
    expect(cards(tree).every((c) => c.props.selected === false)).toBe(true);
  });

  it('a double tap on the buy button before the screen re-renders buys once', () => {
    mocks.buyFlow.mockReturnValue(new Promise(() => undefined));
    const tree = render(freePlan);
    const button = buyButtons(tree)[0];
    button?.props.onPress?.();
    button?.props.onPress?.();
    expect(mocks.buyFlow).toHaveBeenCalledTimes(1);
  });

  it('a chosen card that stops being buyable falls back to the default', () => {
    let tree = render(freePlan);
    cards(tree)
      .find((c) => c.props.card?.id === 'plus')
      ?.props.onSelect?.();
    tree = render({ ...freePlan, id: 'plus', store: 'play_store' });
    expect(buyButtons(tree).map((b) => b.props.label)).toEqual(['Upgrade to Pro, $19.99 a month']);
  });

  it('a Plus user is offered Pro; a trial user gets Plus and the top-up', () => {
    let tree = render({ ...freePlan, id: 'plus', store: 'play_store' });
    expect(buyButtons(tree).map((b) => b.props.label)).toEqual(['Upgrade to Pro, $19.99 a month']);
    mocks.state = [];
    tree = render({ ...freePlan, id: 'trial' });
    expect(buyButtons(tree).map((b) => b.props.label)).toEqual(['Get Plus, $9.99 a month']);
    expect(withLabel(tree, 'Buy 100 minutes, $8.99')).toHaveLength(1);
  });

  it('no top-up when the server says no', () => {
    const tree = render({ ...freePlan, can_buy_topup: false });
    expect(withLabel(tree, 'Buy 100 minutes, $8.99')).toEqual([]);
  });

  it('calls the same hooks while loading and once loaded', () => {
    mocks.plan = freePlan;
    mocks.cursor = 0;
    PlanScreen();
    const loadingSlots = mocks.cursor;
    mocks.state = [];
    render(freePlan);
    expect(mocks.cursor).toBe(loadingSlots);
  });
});
