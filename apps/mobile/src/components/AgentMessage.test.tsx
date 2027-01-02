import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import type * as ReactModule from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** The line and message screens with small stand-ins for the hooks: effects run when deps change. */
const mocks = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  effects: [] as { deps?: unknown[]; cleanup?: () => void }[],
  effectCursor: 0,
  pending: [] as (() => void)[],
  createPairing: vi.fn(),
  getPairing: vi.fn(),
  listAgents: vi.fn(),
  emailPairing: vi.fn(),
  lineShown: vi.fn(),
  copy: vi.fn(() => Promise.resolve(true)),
  share: vi.fn(() => Promise.resolve()),
}));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactModule>();
  const slot = (initial: () => unknown) => {
    const at = mocks.cursor++;
    if (!(at in mocks.slots)) mocks.slots[at] = initial();
    return at;
  };
  return {
    ...actual,
    useRef: (current: unknown) => mocks.slots[slot(() => ({ current }))],
    useState: (initial: unknown) => {
      const at = slot(() =>
        typeof initial === 'function' ? (initial as () => unknown)() : initial,
      );
      return [mocks.slots[at], (next: unknown) => (mocks.slots[at] = next)];
    },
    useEffect: (fn: () => (() => void) | undefined, deps?: unknown[]) => {
      const at = mocks.effectCursor++;
      const before = mocks.effects[at];
      if (before && deps && before.deps?.every((dep, i) => Object.is(dep, deps[i]))) return;
      mocks.pending.push(() => {
        before?.cleanup?.();
        const cleanup = fn();
        mocks.effects[at] = { ...(deps && { deps }), ...(cleanup && { cleanup }) };
      });
    },
  };
});
vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator',
  Share: { share: mocks.share },
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  Text: 'Text',
  View: 'View',
}));
vi.mock('react-native-reanimated', () => ({ useReducedMotion: () => false }));
vi.mock('expo-clipboard', () => ({ setStringAsync: mocks.copy }));
vi.mock('@/agents/agent-choice', () => import('../agents/agent-choice'));
vi.mock('@/agents/agent-message', () => import('../agents/agent-message'));
vi.mock('@/agents/computer', () => import('../agents/computer'));
vi.mock('@/agents/line-email', () => import('../agents/line-email'));
vi.mock('@/agents/connect-pick', () => ({ connectPick: { lineShown: mocks.lineShown } }));
vi.mock('@/agents/connect-flow', () => ({
  ConnectStepHeader: 'ConnectStepHeader',
  useConnectFlow: () => ({ firstRun: true }),
}));
vi.mock('@/config/redesign', () => ({ REDESIGN: true }));
const api = {
  createPairing: mocks.createPairing,
  getPairing: mocks.getPairing,
  listAgents: mocks.listAgents,
  emailPairing: mocks.emailPairing,
};
vi.mock('@/api', () => ({
  twringApi: () => api,
  apiErrorCopy: () => ({ message: 'failed', retryable: true }),
}));
vi.mock('@/auth', () => ({ useAuth: () => ({ status: 'signed_in', email: 'a@example.com' }) }));
vi.mock('@/servers/active', () => ({
  activeServerUrl: () => 'https://api.twring.com',
  downloadsServerUrl: () => 'https://api.twring.com',
}));
vi.mock('@/theme/tokens', () => ({
  radius: {},
  space: {},
  type: new Proxy({}, { get: () => ({ fontSize: 0 }) }),
  usePalette: () => ({}),
}));
vi.mock('@/theme/fonts', () => ({ font: {} }));
vi.mock('@/components/AgentLine', () => ({
  AgentLineCard: 'AgentLineCard',
  AgentLineHeader: 'AgentLineHeader',
}));
vi.mock('@/components/ErrorNotice', () => ({ ErrorNotice: 'ErrorNotice' }));
vi.mock('@/components/GhostButton', () => ({ GhostButton: 'GhostButton' }));
vi.mock('@/components/LinkComputer', () => ({ LinkComputer: 'LinkComputer' }));
vi.mock('@/components/NoticeLine', () => ({ NoticeLine: 'NoticeLine' }));
vi.mock('@/components/PrimaryButton', () => ({ PrimaryButton: 'PrimaryButton' }));
vi.mock('@/components/Screen', () => ({ Screen: 'Screen' }));
vi.mock('@/components/Skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/TextButton', () => ({ TextButton: 'TextButton' }));

import type { AgentKey } from '../agents/agent-choice';
import { ApiError } from '../api/client';
import { AgentMessage } from './AgentMessage';

type Props = Record<string, unknown> & { children?: ReactNode; onPress?: () => void };
type El = ReactElement<Props>;
function elements(node: ReactNode): El[] {
  return Children.toArray(node).flatMap((child) => {
    if (!isValidElement(child)) return [];
    const element = child as El;
    // The small button component inside the file is drawn, so its label can be read.
    if (typeof element.type === 'function')
      return elements((element.type as (props: Props) => ReactNode)(element.props));
    return [
      element,
      ...elements(element.props.children),
      ...elements(element.props.footer as ReactNode),
    ];
  });
}

const help = vi.fn();
let shown: { agent?: AgentKey; view: 'line' | 'message' };
function draw(): El[] {
  mocks.cursor = 0;
  mocks.effectCursor = 0;
  const tree = elements(
    AgentMessage({ ...shown, onHelp: help, onScan: vi.fn(), onOtherWays: vi.fn() }),
  );
  mocks.pending.splice(0).forEach((run) => run());
  return tree;
}
/** Lets answers arrive and draws again until the screen is still. */
async function screen(ms = 0): Promise<El[]> {
  for (const wait of [0, 0, ms, 0, 0]) {
    draw();
    await vi.advanceTimersByTimeAsync(wait);
  }
  return draw();
}
const leave = () => mocks.effects.forEach((effect) => effect.cleanup?.());
const labels = (tree: El[]) =>
  tree.filter((e) => typeof e.props.label === 'string').map((e) => e.props.label as string);
const press = (tree: El[], label: string) =>
  tree.find((e) => e.props.label === label)?.props.onPress?.();
const has = (tree: El[], kind: string) => tree.some((e) => e.type === kind);
const notice = (tree: El[]) => tree.find((e) => e.type === 'NoticeLine')?.props.text;

const code = 'K7QM-2P9X';
const START = new Date('2027-01-01T00:00:00.000Z');
const pairing = {
  pairing_id: 'pair_aaaaaaaaaaaaaaaaaaaa',
  code,
  expires_at: '2027-01-01T00:10:00.000Z',
  server_time: START.toISOString(),
};
const offered = {
  ...pairing,
  go_url: `https://twring.com/go/${code}`,
  go_agents: ['claude-code', 'hermes'],
  can_email: true,
};
const LINE = `Set up Twring: read twring.com/go/${code}`;

beforeEach(() => {
  vi.useFakeTimers({ now: START });
  mocks.slots = [];
  mocks.effects = [];
  mocks.pending = [];
  vi.clearAllMocks();
  mocks.createPairing.mockResolvedValue(offered);
  mocks.getPairing.mockResolvedValue({ status: 'pending', expires_at: pairing.expires_at });
  mocks.listAgents.mockResolvedValue([]);
  mocks.emailPairing.mockResolvedValue(undefined);
  shown = { agent: 'claude-code', view: 'line' };
});
afterEach(() => {
  leave();
  vi.useRealTimers();
});

describe('which words are shown', () => {
  it('one line with email first, and Copy gives the whole line', async () => {
    const tree = await screen();
    expect(mocks.createPairing.mock.calls[0]?.[1]).toBe('claude-code');
    expect(tree.find((e) => e.type === 'AgentLineCard')?.props.address).toBe(
      `twring.com/go/${code}`,
    );
    expect(labels(tree)).toEqual(['Email it to me', 'Copy', "It's not working"]);
    expect(mocks.lineShown).toHaveBeenCalledWith('claude-code');
    press(tree, 'Copy');
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.copy).toHaveBeenCalledWith(LINE);
    expect(labels(await screen())).toContain('Copied');
  });

  it('Copy and Share when the server cannot mail', async () => {
    mocks.createPairing.mockResolvedValue({ ...offered, can_email: undefined });
    const tree = await screen();
    expect(labels(tree)).toEqual(['Copy', 'Share', "It's not working"]);
    press(tree, 'Share');
    expect(mocks.share).toHaveBeenCalledWith({ message: LINE });
  });

  it("today's message, unchanged, on an older server", async () => {
    mocks.createPairing.mockResolvedValue(pairing);
    const tree = await screen();
    expect(has(tree, 'AgentLineCard')).toBe(false);
    expect(has(tree, 'AgentLineHeader')).toBe(false);
    expect(labels(tree)).toEqual([
      'Show the full message',
      'Share',
      'Copy',
      'Scan a code on my computer',
      'Other ways',
    ]);
  });

  it('the message with email for an agent the line is not for, or a wrong address', async () => {
    shown = { agent: 'codex', view: 'line' };
    let tree = await screen();
    expect(mocks.lineShown).not.toHaveBeenCalled();
    expect(has(tree, 'AgentLineCard')).toBe(false);
    expect(labels(tree)).toContain('Email it to me');
    press(tree, 'Email it to me');
    expect(mocks.emailPairing.mock.calls[0]?.slice(0, 2)).toEqual([
      pairing.pairing_id,
      { line: 'long', agent: 'codex' },
    ]);
    leave();
    mocks.slots = [];
    mocks.effects = [];
    shown = { agent: 'claude-code', view: 'line' };
    mocks.createPairing.mockResolvedValue({
      ...offered,
      go_url: 'https://twring.com/go/AAAA-BBBB',
    });
    tree = await screen();
    expect(has(tree, 'AgentLineCard')).toBe(false);
  });

  it("It's not working opens the message with the same code", async () => {
    press(await screen(), "It's not working");
    expect(help).toHaveBeenCalledTimes(1);
    shown = { ...shown, view: 'message' };
    const tree = await screen();
    expect(has(tree, 'AgentLineCard')).toBe(false);
    expect(labels(tree)).toContain('Other ways');
    expect(mocks.createPairing).toHaveBeenCalledTimes(1);
  });

  it('a failed start shows the error and asks again on Try again', async () => {
    mocks.createPairing.mockRejectedValueOnce(new ApiError('network'));
    const tree = await screen();
    const error = tree.find((e) => e.type === 'ErrorNotice');
    expect(has(tree, 'Skeleton')).toBe(false);
    (error?.props.onRetry as () => void)();
    expect(has(await screen(), 'AgentLineCard')).toBe(true);
  });
});

describe('waiting', () => {
  it('speaks whole minutes, shows seconds, and offers a new line when it stops working', async () => {
    let tree = await screen(19_000);
    const row = tree.find((e) => e.props.accessibilityLiveRegion === 'polite');
    expect(row?.props.accessibilityLabel).toBe('Waiting for Claude Code. 10 minutes left.');
    expect(JSON.stringify(row?.props.children)).toContain('Waiting for Claude Code. 9:41 left.');
    mocks.getPairing.mockResolvedValue({ status: 'expired', expires_at: pairing.expires_at });
    tree = await screen(2_000);
    expect(tree.some((e) => e.props.children === 'This line stopped working.')).toBe(true);
    press(tree, 'Make a new line');
    await screen();
    expect(mocks.createPairing).toHaveBeenCalledTimes(2);
  });

  it('gives up by itself when the server stays silent', async () => {
    mocks.getPairing.mockRejectedValue(new ApiError('network'));
    const tree = await screen(10 * 60_000 + 16_000);
    expect(labels(tree)).toEqual(['Make a new line', "It's not working"]);
  });

  const connector = {
    id: `con_${'a'.repeat(20)}`,
    name: 'Laptop',
    agents: [{ id: 'claude-code', label: 'Claude Code', kind: 'claude-code' }],
  };
  it('hands the claimed computer on with the picked agent to add', async () => {
    mocks.getPairing.mockResolvedValue({ status: 'claimed', connector });
    const linked = (await screen(2_000)).find((e) => e.type === 'LinkComputer');
    expect(linked?.props).toMatchObject({ autoAdd: 'claude-code', alreadyAdded: [] });
  });

  it('adds nothing by itself when it cannot tell what is on the phone, or none was picked', async () => {
    mocks.getPairing.mockResolvedValue({ status: 'claimed', connector });
    mocks.listAgents.mockRejectedValue(new ApiError('network'));
    let linked = (await screen(2_000)).find((e) => e.type === 'LinkComputer');
    expect(linked).toBeDefined();
    expect(linked?.props.autoAdd).toBeUndefined();
    leave();
    mocks.slots = [];
    mocks.effects = [];
    mocks.listAgents.mockResolvedValue([]);
    shown = { view: 'message' };
    linked = (await screen(2_000)).find((e) => e.type === 'LinkComputer');
    expect(linked).toBeDefined();
    expect(linked?.props.autoAdd).toBeUndefined();
  });
});

describe('Email it to me', () => {
  it('sends once for a double tap, and says where it went', async () => {
    const tree = await screen();
    press(tree, 'Email it to me');
    press(tree, 'Email it to me');
    expect(draw().find((e) => e.props.label === 'Sending…')?.props.disabled).toBe(true);
    const after = await screen();
    expect(mocks.emailPairing).toHaveBeenCalledTimes(1);
    expect(mocks.emailPairing.mock.calls[0]?.[1]).toEqual({ line: 'short', agent: 'claude-code' });
    expect(notice(after)).toBe('Sent to a@example.com.');
    press(after, 'Email it to me again');
    expect(mocks.emailPairing).toHaveBeenCalledTimes(2);
  });

  const fails = async (error: unknown) => {
    mocks.emailPairing.mockRejectedValue(error);
    press(await screen(), 'Email it to me');
    return screen();
  };
  it('a server without it: the button goes and Copy leads', async () => {
    const tree = await fails(new ApiError('http', 'not_found', undefined, undefined, 404));
    expect(labels(tree)).toEqual(['Copy', 'Share', "It's not working"]);
    expect(notice(tree)).toContain('Copy it instead');
  });

  it('too many: says to wait, and the button is back', async () => {
    const tree = await fails(new ApiError('http', 'rate_limited', undefined, undefined, 429));
    expect(notice(tree)).toContain('Wait a few minutes');
    expect(labels(tree)).toContain('Email it to me');
  });

  it('no answer: says to try again', async () => {
    expect(notice(await fails(new ApiError('timeout')))).toContain('Try again');
  });

  it('leaving the screen cancels the email, the code request and the wait', async () => {
    mocks.emailPairing.mockReturnValue(new Promise(() => undefined));
    press(await screen(2_000), 'Email it to me');
    const signals = [
      mocks.emailPairing.mock.calls[0]?.[2],
      mocks.getPairing.mock.calls[0]?.[1],
    ] as AbortSignal[];
    expect(signals.map((s) => s.aborted)).toEqual([false, false]);
    leave();
    expect(signals.map((s) => s.aborted)).toEqual([true, true]);
  });
});
