import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import type * as ReactModule from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Shown = { status: 'loaded'; language: string; trialLanguages?: string[] };

const mocks = vi.hoisted(() => ({
  state: [] as unknown[],
  cursor: 0,
  language: ((): Shown => ({ status: 'loaded', language: 'en' }))(),
  save: vi.fn(),
  setLanguage: vi.fn(),
  listVoices: vi.fn(),
}));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactModule>();
  return {
    ...actual,
    // Runs again only when its dependencies change, as React does.
    useEffect: (effect: () => void, deps: readonly unknown[] = []) => {
      const slot = mocks.cursor++;
      const before = mocks.state[slot] as readonly unknown[] | undefined;
      if (before !== undefined && deps.every((dep, index) => dep === before[index])) return;
      mocks.state[slot] = deps;
      effect();
    },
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
  };
});
vi.mock('react-native', () => ({
  StyleSheet: { create: (styles: unknown) => styles },
  Text: 'Text',
  View: 'View',
  Pressable: 'Pressable',
  ActivityIndicator: 'ActivityIndicator',
}));
vi.mock('@/api', () => ({
  apiErrorCopy: () => ({ message: 'Offline.', retryable: true }),
  twringApi: () => ({ setLanguage: mocks.setLanguage, listVoices: mocks.listVoices }),
}));
vi.mock('@/components/ErrorNotice', () => ({ ErrorNotice: 'ErrorNotice' }));
vi.mock('@/components/Icon', () => ({ Icon: 'Icon' }));
vi.mock('@/components/NoticeLine', () => ({ NoticeLine: 'NoticeLine' }));
vi.mock('@/components/Screen', () => ({ Screen: 'Screen' }));
vi.mock('@/language/language', () => import('./language'));
vi.mock('@/language/store', () => ({
  languageStore: { save: mocks.save },
  useLanguageState: () => mocks.language,
}));
vi.mock('@/platform/haptics', () => ({ playCallFeedback: vi.fn() }));
vi.mock('@/theme/tokens', () => ({
  radius: new Proxy({}, { get: () => 0 }),
  space: new Proxy({}, { get: () => 0 }),
  type: new Proxy({}, { get: () => ({}) }),
  usePalette: () => ({}),
}));

import LanguageScreen from '../app/language';

type Props = Record<string, unknown> & { children?: ReactNode };
function elements(node: ReactNode): ReactElement<Props>[] {
  if (!isValidElement(node)) return [];
  const element = node as ReactElement<Props>;
  return [element, ...Children.toArray(element.props.children).flatMap(elements)];
}
const render = () => {
  mocks.cursor = 0;
  return LanguageScreen() as ReactElement<Props>;
};
const rowFor = (name: string) =>
  elements(render()).find(
    (element) =>
      element.type === 'Pressable' && String(element.props.accessibilityLabel).startsWith(name),
  )!;
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const voices = {
  default_voice_id: 'aura',
  voices: [
    { id: 'aura', label: 'Aura', languages: ['en'] },
    { id: 'estrella', label: 'Estrella', languages: ['es', 'en'] },
  ],
};

beforeEach(() => {
  mocks.state = [];
  mocks.language = { status: 'loaded', language: 'en' };
  mocks.save.mockReset();
  mocks.setLanguage.mockReset();
  mocks.listVoices.mockReset();
  mocks.listVoices.mockResolvedValue(voices);
});

describe('Language screen', () => {
  it('shows a spinner on the row being saved and ignores a second tap', async () => {
    mocks.save.mockReturnValue(new Promise(() => undefined));
    (rowFor('Español').props.onPress as () => void)();
    (rowFor('Deutsch').props.onPress as () => void)();
    expect(mocks.save).toHaveBeenCalledTimes(1);
    expect(mocks.save).toHaveBeenCalledWith('es');
    const spinners = elements(render()).filter((element) => element.type === 'ActivityIndicator');
    expect(spinners).toHaveLength(1);
    expect(spinners[0].props.accessibilityLabel).toBe('Saving Español');
    await flush();
  });

  it('says so when the default voice does not speak the chosen language', async () => {
    mocks.language = { status: 'loaded', language: 'es' };
    render();
    await flush();
    const note = elements(render()).find((element) => element.type === 'NoticeLine');
    expect(note?.props.text).toBe(
      "Your agent's voice doesn't speak Spanish yet. Calls will use Estrella.",
    );
  });

  it('lists exactly the ten languages when the server offers no trial', async () => {
    const rows = elements(render()).filter((element) => element.type === 'Pressable');
    expect(rows.map((row) => row.props.accessibilityLabel)).toHaveLength(10);
    expect(rows.some((row) => String(row.props.accessibilityLabel).includes('Indonesian'))).toBe(
      false,
    );
    await flush();
  });

  it('adds a trial language the server offers, in its place, and saves it', async () => {
    mocks.language = { status: 'loaded', language: 'en', trialLanguages: ['id'] };
    const rows = elements(render()).filter((element) => element.type === 'Pressable');
    expect(rows).toHaveLength(11);
    expect(rows[0].props.accessibilityLabel).toBe('Bahasa Indonesia, Indonesian');
    mocks.save.mockReturnValue(new Promise(() => undefined));
    (rows[0].props.onPress as () => void)();
    expect(mocks.save).toHaveBeenCalledWith('id');
    await flush();
  });

  it('reads the voices again once a trial language is chosen, so the note names its voice', async () => {
    mocks.language = { status: 'loaded', language: 'en', trialLanguages: ['id'] };
    render();
    await flush();
    // The server lists the Indonesian voices only to a person who already speaks it.
    mocks.listVoices.mockResolvedValue({
      ...voices,
      voices: [...voices.voices, { id: 'siti', label: 'Siti', languages: ['id'] }],
    });
    mocks.language = { status: 'loaded', language: 'id', trialLanguages: ['id'] };
    render();
    await flush();
    const note = elements(render()).find((element) => element.type === 'NoticeLine');
    expect(note?.props.text).toContain('Calls will use Siti.');
    expect(mocks.listVoices).toHaveBeenCalledTimes(2);
  });

  it('shows no note when the default voice speaks it', async () => {
    render();
    await flush();
    expect(elements(render()).some((element) => element.type === 'NoticeLine')).toBe(false);
  });
});
