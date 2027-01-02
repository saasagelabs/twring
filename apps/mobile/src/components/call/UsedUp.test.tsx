import type { MeUsagePlan } from '@twring/contracts';
import type * as ReactModule from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { FlowMessage } from '../../billing/buy-flow';
import { PAYMENT_ON_ITS_WAY_MS, pendingPayments } from '../../billing/pending-payment';
import { paywallCopy, paywallModel } from '../../billing/paywall-model';
import { usedUpCopy } from '../../billing/used-up';

interface Mocks {
  state: unknown[];
  cursor: number;
  plan: unknown;
  planLoading: boolean;
  offer: unknown;
  offerLoading: boolean;
  account: string | undefined;
  effects: { deps: unknown[]; cleanup: unknown }[];
  effect: number;
}
const m = vi.hoisted(() => {
  const mocks: Mocks = {
    state: [],
    cursor: 0,
    plan: undefined,
    planLoading: false,
    offer: undefined,
    offerLoading: false,
    account: 'user_1',
    effects: [],
    effect: 0,
  };
  return Object.assign(mocks, {
    buyFlow: vi.fn(),
    restoreFlow: vi.fn(),
    reload: vi.fn(),
    announce: vi.fn(),
  });
});

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactModule>();
  const slot = (initial: unknown) => {
    const at = m.cursor++;
    if (!(at in m.state)) {
      m.state[at] = typeof initial === 'function' ? (initial as () => unknown)() : initial;
    }
    return at;
  };
  return {
    ...actual,
    useState: (initial: unknown) => {
      const at = slot(initial);
      return [m.state[at], (next: unknown) => void (m.state[at] = next)];
    },
    useRef: (initial: unknown) => m.state[slot({ current: initial })],
    useEffect: (run: () => unknown, deps: unknown[]) => {
      const at = m.effect++;
      const last = m.effects[at];
      if (last?.deps.every((dep, i) => Object.is(dep, deps[i])) === true) return;
      if (typeof last?.cleanup === 'function') (last.cleanup as () => void)();
      m.effects[at] = { deps, cleanup: run() };
    },
  };
});
vi.mock('react-native', () => ({
  AccessibilityInfo: { announceForAccessibility: m.announce },
  Platform: { OS: 'ios' },
  Pressable: 'Pressable',
  StyleSheet: { create: (s: unknown) => s },
  Text: 'Text',
  View: 'View',
}));
vi.mock('@/billing/buy-flow', () => ({ buyFlow: m.buyFlow, restoreFlow: m.restoreFlow }));
vi.mock('@/billing/paywall-model', () => import('../../billing/paywall-model'));
vi.mock('@/billing/pending-payment', () => import('../../billing/pending-payment'));
vi.mock('@/billing/used-up', () => import('../../billing/used-up'));
vi.mock('@/billing/use-plan', () => ({
  usePlan: (wanted: boolean) => ({
    plan: wanted ? m.plan : undefined,
    loading: wanted && m.planLoading,
    reload: m.reload,
  }),
}));
vi.mock('@/billing/use-store', () => ({
  useOffer: () => ({
    state: m.offerLoading ? { status: 'loading' } : { status: 'done', offer: m.offer },
    retry: vi.fn(),
  }),
  useStoreAccount: () => m.account,
  useFlowDeps: () => ({}),
}));
vi.mock('@/components/Icon', () => ({ Icon: 'Icon' }));
vi.mock('@/components/PrimaryButton', () => ({ PrimaryButton: 'PrimaryButton' }));
vi.mock('@/components/Skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/TextButton', () => ({ TextButton: 'TextButton' }));
vi.mock('@/privacy/policy-sections', () => ({ PRIVACY_POLICY_URL: 'p', TERMS_URL: 't' }));
vi.mock('@/settings/open-legal', () => ({ openLegal: vi.fn() }));
vi.mock('@/theme/tokens', () => ({
  usePalette: () => ({}),
  radius: {},
  space: {},
  type: {},
}));

import { UsedUpChoices, useUsedUp as readUsedUp } from './UsedUp';

const plan: MeUsagePlan = {
  billing: 'on',
  id: 'free',
  period_seconds_allowed: 900,
  period_seconds_used: 900,
  period_resets_at: '2027-01-01T00:00:00.000Z',
  day_seconds_allowed: null,
  day_seconds_used: 0,
  topup_seconds: 0,
  seconds_left: 0,
  offering: 'default',
  can_buy_topup: true,
  paywall: true,
  storage_bytes_allowed: 100_000_000,
  trial_available: false,
};
const pkg = (id: string) => ({
  id,
  productId: id,
  title: id,
  priceString: '$1',
  currencyCode: 'USD',
  period: 'once' as const,
});
const draw = (wanted = true, refused = true) => {
  // Twice: what an effect or a render set shows in the next one.
  m.cursor = 0;
  m.effect = 0;
  readUsedUp(wanted, refused);
  m.cursor = 0;
  m.effect = 0;
  return readUsedUp(wanted, refused);
};
/** The screen is left; what was on it is forgotten. */
const leave = () => {
  for (const { cleanup } of m.effects) if (typeof cleanup === 'function') (cleanup as () => void)();
  m.effects = [];
  m.state = [];
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  leave();
  vi.useRealTimers();
  for (const account of ['user_1', 'user_2']) pendingPayments.clear(account);
  m.account = 'user_1';
  m.offerLoading = false;
  m.reload.mockReset();
  m.announce.mockReset();
  m.plan = plan;
  m.planLoading = false;
  m.offer = { plus: pkg('plus'), pro: pkg('pro'), topup: pkg('topup') };
  m.buyFlow.mockReset();
  m.restoreFlow.mockReset();
});

describe('buying minutes on the screen of a refused call', () => {
  it('offers nothing after any other ending', () => {
    expect(draw(false, false)).toMatchObject({ choices: [], loading: false, seePlans: false });
  });

  it('starts on the one-time minutes and buys what is chosen', async () => {
    m.buyFlow.mockResolvedValue(undefined);
    expect(draw().chosen?.id).toBe('topup');
    draw().choose('plus');
    draw().buy();
    await settle();
    expect(m.buyFlow).toHaveBeenCalledWith({}, expect.objectContaining({ id: 'plus' }), 'plus');
    // Cancelled in the store: everything is still there.
    expect(draw()).toMatchObject({ bought: false, busy: false });
    expect(draw().choices).toHaveLength(3);
  });

  it('a second tap before the first is over buys nothing twice', () => {
    m.buyFlow.mockReturnValue(new Promise(() => undefined));
    const view = draw();
    view.buy();
    view.buy();
    draw().buy();
    expect(m.buyFlow).toHaveBeenCalledTimes(1);
  });

  it('once paid and there, offers the call instead of a purchase', async () => {
    const done: FlowMessage = { tone: 'success', text: '100 voice minutes added.' };
    m.buyFlow.mockResolvedValue(done);
    draw().buy();
    await settle();
    // The server said yes, but the plan just read has no minutes yet.
    expect(draw()).toMatchObject({
      bought: true,
      ready: false,
      choices: [],
      message: { text: usedUpCopy.onItsWay },
    });
    m.plan = { ...plan, seconds_left: 6000 };
    expect(draw()).toMatchObject({ bought: true, ready: true, choices: [], message: done });
    expect(m.announce.mock.calls.map(([text]) => text as string)).toEqual([
      `Almost there. ${usedUpCopy.onItsWay}`,
      `All set. ${done.text}`,
    ]);
  });

  it('a plan read before the purchase does not count as the minutes', async () => {
    m.plan = { ...plan, seconds_left: 600 };
    m.buyFlow.mockResolvedValue({ tone: 'success', text: 'Added.' });
    draw().buy();
    await settle();
    expect(draw().ready).toBe(false);
    m.plan = { ...plan, seconds_left: 6600 };
    expect(draw().ready).toBe(true);
  });

  it('a restore of a plan without minutes keeps the choices and says so', async () => {
    m.restoreFlow.mockResolvedValue({ tone: 'success', text: 'Your purchases are restored.' });
    draw().restore();
    m.planLoading = true;
    await settle();
    const checking = draw();
    expect(checking).toMatchObject({ busy: true, bought: false, ready: false });
    expect(checking.message).toBeUndefined();
    m.planLoading = false;
    m.plan = { ...plan };
    expect(draw()).toMatchObject({
      bought: false,
      ready: false,
      busy: false,
      message: { text: usedUpCopy.restoredEmpty },
    });
    expect(draw().choices).toHaveLength(3);
    expect(m.announce).toHaveBeenLastCalledWith(usedUpCopy.restoredEmpty);
  });

  it.each([
    ['success', 'Your purchases are restored.'],
    ['info', usedUpCopy.ready],
  ] as const)('a restore (%s) that brings minutes leads to the call', async (tone, text) => {
    m.restoreFlow.mockResolvedValue({ tone, text: 'Your purchases are restored.' });
    draw().restore();
    await settle();
    m.plan = { ...plan, seconds_left: 6000 };
    expect(draw()).toMatchObject({ bought: true, ready: true, choices: [], message: { text } });
  });

  it('a restore whose plan cannot be read keeps the choices', async () => {
    m.restoreFlow.mockResolvedValue({ tone: 'success', text: 'Your purchases are restored.' });
    draw().restore();
    await settle();
    m.plan = undefined;
    expect(draw()).toMatchObject({ ready: false, message: { tone: 'success' } });
    expect(draw().choices).toHaveLength(3);
  });

  it('paid but not there: reads the plan with growing waits for a minute, until it is left', async () => {
    m.buyFlow.mockResolvedValue({ tone: 'info', text: 'Payment received.' });
    draw().buy();
    await settle();
    vi.useFakeTimers();
    draw();
    const at: number[] = [];
    for (let s = 1; s <= 120; s += 1) {
      const before = m.reload.mock.calls.length;
      vi.advanceTimersByTime(1_000);
      draw();
      if (m.reload.mock.calls.length > before) at.push(s);
    }
    expect(at).toEqual([2, 6, 14, 30, 60]);
    leave();
    m.reload.mockClear();
    pendingPayments.add('user_1');
    draw();
    vi.advanceTimersByTime(3_000);
    expect(m.reload).toHaveBeenCalledTimes(1);
    leave();
    vi.advanceTimersByTime(120_000);
    expect(m.reload).toHaveBeenCalledTimes(1);
  });

  it('calling again while a payment is on its way offers nothing to buy', () => {
    pendingPayments.add('user_1');
    m.plan = undefined;
    m.planLoading = true;
    expect(draw()).toMatchObject({ bought: true, ready: false, message: { tone: 'info' } });
    m.planLoading = false;
    m.plan = plan;
    expect(draw()).toMatchObject({ bought: true, ready: false, choices: [], seePlans: false });
    m.plan = { ...plan, seconds_left: 6000 };
    expect(draw()).toMatchObject({ ready: true, message: { text: usedUpCopy.ready } });
    expect(pendingPayments.has('user_1')).toBe(false);
  });

  it('a payment of another account, or one too old, hides nothing', () => {
    pendingPayments.add('user_2');
    expect(draw().choices).toHaveLength(3);
    leave();
    vi.useFakeTimers();
    pendingPayments.add('user_1');
    vi.advanceTimersByTime(PAYMENT_ON_ITS_WAY_MS);
    expect(draw().choices).toHaveLength(3);
  });

  it("a payment on its way says nothing about today's safety limit", () => {
    pendingPayments.add('user_1');
    m.plan = { ...plan, seconds_left: 600 };
    expect(draw(true, false)).toMatchObject({ bought: false, choices: [], seePlans: false });
  });

  it('shows the tax and cancel lines of the plan screen under the choices', () => {
    const { lines } = paywallModel(plan, m.offer as never, 'ios');
    const view = draw();
    expect(view.notes).toEqual(lines);
    expect(view.notes).toEqual(
      expect.arrayContaining([paywallCopy.appleManage, paywallCopy.finalPrice]),
    );
    expect(JSON.stringify(UsedUpChoices({ usedUp: view }))).toContain(paywallCopy.finalPrice);
  });

  it('loading rows only once billing is known to be on', () => {
    m.offerLoading = true;
    expect(draw().loading).toBe(true);
    leave();
    m.plan = undefined;
    m.planLoading = true;
    expect(draw()).toMatchObject({ loading: false, choices: [], notes: [], seePlans: false });
  });

  it('paid but not there yet: no second purchase, and the call waits for the minutes', async () => {
    m.buyFlow.mockResolvedValue({ tone: 'info', text: 'Payment received.' });
    draw().buy();
    await settle();
    expect(draw()).toMatchObject({ bought: true, ready: false, choices: [] });
    m.plan = { ...plan, seconds_left: 6000 };
    expect(draw().ready).toBe(true);
  });

  it('a failed purchase says so and can be tried again', async () => {
    m.buyFlow.mockResolvedValue({ tone: 'error', text: 'You were not charged.' });
    draw().buy();
    await settle();
    expect(draw()).toMatchObject({ bought: false, message: { tone: 'error' } });
    expect(draw().choices).toHaveLength(3);
  });

  it('nothing to restore keeps the choices', async () => {
    m.restoreFlow.mockResolvedValue({ tone: 'info', text: 'There was nothing to restore.' });
    draw().restore();
    await settle();
    expect(draw().bought).toBe(false);
    expect(draw().choices).toHaveLength(3);
  });

  it('without store prices leads to the plan screen instead', () => {
    m.offer = undefined;
    expect(draw()).toMatchObject({ choices: [], seePlans: true });
  });

  it("today's safety limit with minutes left sells nothing", () => {
    m.plan = { ...plan, seconds_left: 600 };
    expect(draw(true, false).line).toBeUndefined();
    expect(draw(true, false).choices).toEqual([]);
  });

  it('billing off (production today, self-host) stays as it was', () => {
    m.plan = undefined;
    expect(draw(true, false)).toMatchObject({ choices: [], seePlans: false });
    expect(draw(true, false).line).toBeUndefined();
  });
});
