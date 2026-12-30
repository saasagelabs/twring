import type { MeUsagePlan } from '@twring/contracts';
import type * as ReactModule from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { FlowMessage } from '../../billing/buy-flow';

interface Mocks {
  state: unknown[];
  cursor: number;
  plan: unknown;
  planLoading: boolean;
  offer: unknown;
}
const m = vi.hoisted(() => {
  const mocks: Mocks = {
    state: [],
    cursor: 0,
    plan: undefined,
    planLoading: false,
    offer: undefined,
  };
  return Object.assign(mocks, { buyFlow: vi.fn(), restoreFlow: vi.fn() });
});

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactModule>();
  const slot = (initial: unknown) => {
    const at = m.cursor++;
    if (!(at in m.state)) m.state[at] = initial;
    return at;
  };
  return {
    ...actual,
    useState: (initial: unknown) => {
      const at = slot(initial);
      return [m.state[at], (next: unknown) => void (m.state[at] = next)];
    },
    useRef: (initial: unknown) => m.state[slot({ current: initial })],
  };
});
vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  Pressable: 'Pressable',
  StyleSheet: { create: (s: unknown) => s },
  Text: 'Text',
  View: 'View',
}));
vi.mock('@/billing/buy-flow', () => ({ buyFlow: m.buyFlow, restoreFlow: m.restoreFlow }));
vi.mock('@/billing/paywall-model', () => import('../../billing/paywall-model'));
vi.mock('@/billing/used-up', () => import('../../billing/used-up'));
vi.mock('@/billing/use-plan', () => ({
  usePlan: (wanted: boolean) => ({
    plan: wanted ? m.plan : undefined,
    loading: wanted && m.planLoading,
    reload: vi.fn(),
  }),
}));
vi.mock('@/billing/use-store', () => ({
  useOffer: () => ({ state: { status: 'done', offer: m.offer }, retry: vi.fn() }),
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

import { useUsedUp as readUsedUp } from './UsedUp';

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
  m.cursor = 0;
  return readUsedUp(wanted, refused);
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  m.state = [];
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
    expect(draw()).toMatchObject({ bought: true, ready: true, choices: [], message: done });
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
