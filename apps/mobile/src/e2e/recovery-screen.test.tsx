import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import type * as ReactModule from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type * as RecoveryModule from './recovery';

const mocks = vi.hoisted(() => {
  const params: { mode?: string; agentId?: string } = {};
  return {
    state: [] as unknown[],
    cursor: 0,
    effects: 0,
    back: vi.fn(),
    push: vi.fn(),
    replace: vi.fn(),
    dismissTo: vi.fn(),
    params,
    feedback: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    restoreOffer: vi.fn(),
    privateDevices: vi.fn(),
    secure: vi.fn(),
    guard: vi.fn(),
    leaveNow: vi.fn((leave: () => void) => leave()),
    allEffects: false,
    cleanups: [] as (() => void)[],
  };
});

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactModule>();
  return {
    ...actual,
    // Effects run once per screen, as on mount.
    useEffect: (effect: () => unknown) => {
      if (mocks.effects++ === 0 || mocks.allEffects) {
        const cleanup = effect();
        if (typeof cleanup === 'function') mocks.cleanups.push(cleanup as () => void);
      }
    },
    useState: (initial: unknown) => {
      const slot = mocks.cursor++;
      if (!(slot in mocks.state))
        mocks.state[slot] = typeof initial === 'function' ? (initial as () => unknown)() : initial;
      return [
        mocks.state[slot],
        (next: unknown) => {
          mocks.state[slot] =
            typeof next === 'function'
              ? (next as (value: unknown) => unknown)(mocks.state[slot])
              : next;
        },
      ];
    },
  };
});
vi.mock('react-native', () => ({
  StyleSheet: { create: (styles: unknown) => styles },
  Text: 'Text',
  View: 'View',
  ActivityIndicator: 'ActivityIndicator',
}));
vi.mock('expo-router', () => ({
  router: {
    back: mocks.back,
    replace: mocks.replace,
    push: mocks.push,
    dismissTo: mocks.dismissTo,
  },
  useLocalSearchParams: () => mocks.params,
}));
vi.mock('@/e2e/recovery', async () => {
  const actual = await vi.importActual<typeof RecoveryModule>('./recovery');
  return {
    ...actual,
    saveRecoveryKey: mocks.save,
    restoreFromWords: mocks.restore,
    restoreOffer: mocks.restoreOffer,
  };
});
vi.mock('@/e2e/pair-api', () => ({ recoveryApi: () => ({}) }));
vi.mock('@/api', () => ({ twringApi: () => ({ privateDevices: mocks.privateDevices }) }));
vi.mock('@/threads/chats', () => ({
  privateKeychain: () => ({}),
  currentScope: () => 'hosted_u1',
  resetPrivateChats: vi.fn(),
}));
vi.mock('@/platform/haptics', () => ({ playCallFeedback: mocks.feedback }));
vi.mock('@/platform/secure-screen', () => ({ setSecureScreen: mocks.secure }));
vi.mock('@/hooks/useLeaveGuard', () => ({
  useLeaveGuard: (active: boolean, onAttempt: () => void) => {
    mocks.guard(active, onAttempt);
    return mocks.leaveNow;
  },
}));
vi.mock('@/components/ConfirmSheet', () => ({ ConfirmSheet: 'ConfirmSheet' }));
vi.mock('@/components/ErrorNotice', () => ({ ErrorNotice: 'ErrorNotice' }));
vi.mock('@/components/GhostButton', () => ({ GhostButton: 'GhostButton' }));
vi.mock('@/components/Field', () => ({ Field: 'Field' }));
vi.mock('@/components/PrimaryButton', () => ({ PrimaryButton: 'PrimaryButton' }));
vi.mock('@/components/Screen', () => ({ Screen: 'Screen' }));
vi.mock('@/theme/fonts', () => ({ font: { display: 'd', body: 'b' } }));
vi.mock('@/theme/tokens', () => ({
  type: new Proxy({}, { get: () => ({ fontSize: 0 }) }),
  usePalette: () => ({ textPrimary: '#fff', textSecondary: '#aaa' }),
  space: { lg: 16, md: 12, sm: 8 },
}));

import PrivateRecoveryScreen from '../app/private/recovery';

type Props = {
  label?: string;
  disabled?: boolean;
  value?: string;
  onChangeText?: (text: string) => unknown;
  onPress?: () => unknown;
  autoCorrect?: boolean;
  spellCheck?: boolean;
  autoComplete?: string;
  importantForAutofill?: string;
  children?: ReactNode;
};

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function render(): ReactElement {
  mocks.cursor = 0;
  return PrivateRecoveryScreen();
}

function elements(node: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement(node)) return [];
  const element = node as ReactElement<{ children?: ReactNode; footer?: ReactNode } & Props>;
  return [
    element as ReactElement<Props>,
    ...Children.toArray(element.props.children).flatMap(elements),
    ...elements(element.props.footer),
  ];
}

function labelled(tree: ReactElement, label: string): ReactElement<Props> {
  const found = elements(tree).find((e) => e.props.label === label);
  if (!found) throw new Error(`missing ${label}`);
  return found;
}

const text = (tree: ReactElement) => JSON.stringify(tree);
const fields = (tree: ReactElement) => elements(tree).filter((e) => e.type === 'Field');
const shownWords = (tree: ReactElement) =>
  elements(tree)
    .filter((e) => e.type === 'Text' && typeof e.props.children === 'string')
    .map((e) => /^\d+\. (\w+)$/.exec(e.props.children as string)?.[1])
    .filter((w): w is string => w !== undefined);

function expectPrivateInput(field: ReactElement<Props>) {
  expect(field.props).toMatchObject({
    autoCorrect: false,
    spellCheck: false,
    autoComplete: 'off',
    importantForAutofill: 'no',
  });
}

beforeEach(() => {
  mocks.state = [];
  mocks.effects = 0;
  mocks.params = {};
  mocks.back.mockReset();
  mocks.push.mockReset();
  mocks.replace.mockReset();
  mocks.dismissTo.mockReset();
  mocks.feedback.mockReset();
  mocks.save.mockReset().mockResolvedValue({ ok: true });
  mocks.restore.mockReset();
  mocks.restoreOffer.mockReset();
  mocks.secure.mockReset();
  mocks.guard.mockReset();
  mocks.leaveNow.mockClear();
  mocks.allEffects = false;
  mocks.cleanups = [];
});

describe('recovery key screen: create', () => {
  function toCheck(): string[] {
    void labelled(render(), 'Show my 12 words').props.onPress?.();
    const words = shownWords(render());
    void labelled(render(), 'I wrote them down').props.onPress?.();
    return words;
  }
  const typeChecks = (a: string, b: string) => {
    void fields(render())[0].props.onChangeText?.(a);
    void fields(render())[1].props.onChangeText?.(b);
  };

  it('shows 12 words once, then asks for words 3 and 9 with private inputs', () => {
    const words = toCheck();
    expect(words).toHaveLength(12);
    const tree = render();
    expect(fields(tree).map((f) => f.props.label)).toEqual(['Word 3', 'Word 9']);
    fields(tree).forEach(expectPrivateInput);
    expect(shownWords(tree)).toEqual([]);
  });

  it('refuses wrong words, then saves with the right ones', async () => {
    const words = toCheck();
    typeChecks('nope', 'nope');
    void labelled(render(), 'Save recovery key').props.onPress?.();
    await flush();
    expect(text(render())).toContain("Those words don't match. Check them and try again.");
    expect(mocks.save).not.toHaveBeenCalled();
    typeChecks(words[2].toUpperCase(), ` ${words[8]}`);
    void labelled(render(), 'Save recovery key').props.onPress?.();
    await flush();
    expect(mocks.save).toHaveBeenCalledWith(
      expect.objectContaining({ account: 'hosted_u1' }),
      words,
    );
    expect(text(render())).toContain('Recovery key saved');
  });

  it('opened from an agent, Done after saving returns to that agent', async () => {
    mocks.params = { mode: 'create', agentId: 'agt_1' };
    const words = toCheck();
    typeChecks(words[2], words[8]);
    void labelled(render(), 'Save recovery key').props.onPress?.();
    await flush();
    void labelled(render(), 'Done').props.onPress?.();
    expect(mocks.dismissTo).toHaveBeenCalledWith({
      pathname: '/agents/[id]',
      params: { id: 'agt_1', private: 'ask' },
    });
    expect(mocks.back).not.toHaveBeenCalled();
  });

  it('opened from an agent, Not now also returns to that agent', () => {
    mocks.params = { mode: 'create', agentId: 'agt_1' };
    void labelled(render(), 'Not now').props.onPress?.();
    expect(mocks.dismissTo).toHaveBeenCalledWith({
      pathname: '/agents/[id]',
      params: { id: 'agt_1', private: 'ask' },
    });
  });

  it('says a new key replaces the words saved before', () => {
    expect(text(render())).toContain(
      'Saving a new key replaces any recovery key you saved before, on any phone.',
    );
  });

  it('Not now leaves without saving', () => {
    void labelled(render(), 'Not now').props.onPress?.();
    expect(mocks.back).toHaveBeenCalled();
    expect(mocks.save).not.toHaveBeenCalled();
  });
});

describe('recovery key screen: restore', () => {
  beforeEach(() => {
    mocks.params = { mode: 'restore' };
  });

  async function typeAndRestore(words: string): Promise<ReactElement> {
    render();
    await flush();
    void fields(render())[0].props.onChangeText?.(words);
    void labelled(render(), 'Restore').props.onPress?.();
    await flush();
    return render();
  }

  it('restores from typed words with a private input', async () => {
    mocks.restoreOffer.mockResolvedValue({ kind: 'found', backup: { device_id: 'dev_x' } });
    mocks.restore.mockResolvedValue({ ok: true, deviceId: 'dev_x' });
    render();
    await flush();
    expectPrivateInput(fields(render())[0]);
    const tree = await typeAndRestore('words');
    expect(mocks.restore).toHaveBeenCalledWith(expect.anything(), { device_id: 'dev_x' }, 'words');
    expect(text(tree)).toContain('Restored');
  });

  it('reads the device list on restore, so removed computers are dropped', async () => {
    mocks.restoreOffer.mockResolvedValue({ kind: 'found', backup: { device_id: 'dev_x' } });
    mocks.restore.mockResolvedValue({ ok: true, deviceId: 'dev_x' });
    mocks.privateDevices.mockResolvedValue({ devices: [] });
    await typeAndRestore('words');
    const deps = mocks.restore.mock.calls[0][0] as {
      devices?: { list: () => Promise<unknown> };
    };
    expect(await deps.devices?.list()).toEqual({ devices: [] });
    expect(mocks.privateDevices).toHaveBeenCalledTimes(1);
  });

  it('says the words do not match', async () => {
    mocks.restoreOffer.mockResolvedValue({ kind: 'found', backup: {} });
    mocks.restore.mockResolvedValue({ ok: false, code: 'wrong_words' });
    expect(text(await typeAndRestore('a b c'))).toContain(
      "Those words don't match. Check them and try again.",
    );
  });

  it('says a damaged backup cannot be opened', async () => {
    mocks.restoreOffer.mockResolvedValue({ kind: 'found', backup: {} });
    mocks.restore.mockResolvedValue({ ok: false, code: 'damaged' });
    expect(text(await typeAndRestore('a b c'))).toContain("This recovery key can't be opened here");
  });

  it('says plainly when the phone was removed, and goes on to pairing', async () => {
    mocks.restoreOffer.mockResolvedValue({ kind: 'removed' });
    render();
    await flush();
    const tree = render();
    expect(text(tree)).toContain('removed from Private chats');
    void labelled(tree, 'Pair this phone').props.onPress?.();
    expect(mocks.replace).toHaveBeenCalledWith('/private/pair');
  });

  it('explains when there is no backup and offers pairing, with no redirect', async () => {
    mocks.restoreOffer.mockResolvedValue({ kind: 'none' });
    render();
    await flush();
    const tree = render();
    expect(text(tree)).toContain('No recovery key found');
    expect(text(tree)).toContain(
      "No recovery key was saved for this account, so there's nothing to restore. Pair this phone with your computer instead.",
    );
    expect(mocks.replace).not.toHaveBeenCalled();
    void labelled(tree, 'Pair this phone').props.onPress?.();
    expect(mocks.replace).toHaveBeenCalledWith('/private/pair');
  });

  it('says this phone is already set up when it has a key, not that no key was saved', async () => {
    mocks.restoreOffer.mockResolvedValue({ kind: 'hasKey' });
    render();
    await flush();
    const tree = render();
    expect(text(tree)).toContain('This phone is already set up for private chats.');
    expect(text(tree)).not.toContain('No recovery key found');
    expect(mocks.replace).not.toHaveBeenCalled();
  });

  it('offers Try again and Pair this phone after a network error', async () => {
    mocks.restoreOffer.mockResolvedValue({ kind: 'network' });
    render();
    await flush();
    const tree = render();
    expect(text(tree)).toContain('could not reach the server');
    expect(labelled(tree, 'Try again')).toBeDefined();
    void labelled(tree, 'Pair this phone').props.onPress?.();
    expect(mocks.replace).toHaveBeenCalledWith('/private/pair');
  });
});

describe('recovery key screen: words are protected', () => {
  const toWords = () => {
    void labelled(render(), 'Show my 12 words').props.onPress?.();
    return render();
  };

  it('blocks screenshots on the words and check steps, and clears on unmount', () => {
    mocks.allEffects = true;
    render();
    expect(mocks.secure).toHaveBeenLastCalledWith(false);
    toWords();
    expect(mocks.secure).toHaveBeenLastCalledWith(true);
    void labelled(render(), 'I wrote them down').props.onPress?.();
    render();
    expect(mocks.secure).toHaveBeenLastCalledWith(true);
    mocks.cleanups.forEach((cleanup) => cleanup());
    expect(mocks.secure).toHaveBeenLastCalledWith(false);
  });

  it('guards Back only while the words or check step shows', () => {
    render();
    expect(mocks.guard).toHaveBeenLastCalledWith(false, expect.any(Function));
    toWords();
    render();
    expect(mocks.guard).toHaveBeenLastCalledWith(true, expect.any(Function));
  });

  it('Back on the words opens the sheet and does not leave', () => {
    const tree = toWords();
    const screen = elements(tree).find((e) => e.type === 'Screen') as ReactElement<{
      back: () => void;
    }>;
    screen.props.back();
    expect(mocks.back).not.toHaveBeenCalled();
    const sheet = elements(render()).find((e) => e.type === 'ConfirmSheet') as ReactElement<{
      visible: boolean;
      title: string;
      message: string;
      confirmLabel: string;
      cancelLabel: string;
      tone?: string;
      onCancel: () => void;
      onConfirm: () => void;
    }>;
    expect(sheet.props).toMatchObject({
      visible: true,
      title: 'Leave without saving?',
      message: "You'll get new words next time. These won't work after you leave.",
      confirmLabel: 'Leave',
      cancelLabel: 'Stay',
    });
    expect(sheet.props.tone).toBeUndefined();
  });

  it('Stay keeps the words, Leave exits', () => {
    const words = shownWords(toWords());
    const open = () =>
      (
        elements(render()).find((e) => e.type === 'Screen') as ReactElement<{ back: () => void }>
      ).props.back();
    const sheet = () =>
      elements(render()).find((e) => e.type === 'ConfirmSheet') as ReactElement<{
        visible: boolean;
        onCancel: () => void;
        onConfirm: () => void;
      }>;
    open();
    sheet().props.onCancel();
    expect(sheet().props.visible).toBe(false);
    expect(shownWords(render())).toEqual(words);
    open();
    sheet().props.onConfirm();
    expect(mocks.leaveNow).toHaveBeenCalled();
    expect(mocks.back).toHaveBeenCalled();
  });

  it('asks nothing on the intro, and not after saving', async () => {
    const intro = elements(render()).find((e) => e.type === 'Screen') as ReactElement<{
      back: unknown;
    }>;
    expect(intro.props.back).toBe(true);
    const words = shownWords(toWords());
    void labelled(render(), 'I wrote them down').props.onPress?.();
    void fields(render())[0].props.onChangeText?.(words[2]);
    void fields(render())[1].props.onChangeText?.(words[8]);
    void labelled(render(), 'Save recovery key').props.onPress?.();
    await flush();
    render();
    expect(mocks.guard).toHaveBeenLastCalledWith(false, expect.any(Function));
    expect(elements(render()).some((e) => e.type === 'ConfirmSheet')).toBe(false);
  });

  it('spells cannot, not can not', () => {
    expect(text(render())).toContain('cannot show them again');
    expect(text(render())).not.toContain('can not');
  });
});
