import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import type * as ReactModule from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { SettingsGroupSpec } from './groups';

const mocks = vi.hoisted(() => ({
  state: [] as unknown[],
  cursor: 0,
  openLegal: vi.fn<(url: string) => Promise<string | undefined>>(),
}));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactModule>();
  return {
    ...actual,
    useCallback: (fn: unknown) => fn,
    useRef: (initial: unknown) => {
      const slot = mocks.cursor++;
      if (!(slot in mocks.state)) mocks.state[slot] = { current: initial };
      return mocks.state[slot];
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
vi.mock('react-native', () => ({ Platform: { OS: 'android' } }));
vi.mock('expo-constants', () => ({
  default: { platform: {}, expoConfig: { version: '1.0.0', android: { versionCode: 63 } } },
}));
vi.mock('expo-router', () => ({ router: { push: vi.fn() }, useFocusEffect: () => undefined }));
vi.mock('@/api', () => ({}));
vi.mock('@/components/ErrorNotice', () => ({ ErrorNotice: 'ErrorNotice' }));
vi.mock('@/components/SettingsGroup', () => ({
  SettingsGroup: 'SettingsGroup',
  SettingsRow: 'SettingsRow',
}));
vi.mock('@/privacy/policy-sections', () => ({
  PRIVACY_POLICY_URL: 'https://example.com/privacy',
  TERMS_URL: 'https://example.com/terms',
}));
vi.mock('./open-legal', () => ({ openLegal: (url: string) => mocks.openLegal(url) }));

import { AboutSection } from './sections/AboutSection';

type Props = { label?: string; onPress?: () => void; children?: ReactNode };
function elements(node: ReactNode): ReactElement<Props>[] {
  if (!isValidElement(node)) return [];
  const element = node as ReactElement<Props>;
  return [element, ...Children.toArray(element.props.children).flatMap(elements)];
}
const group: SettingsGroupSpec = {
  id: 'about',
  title: 'About',
  rows: ['version', 'terms', 'privacy-policy', 'licences'],
};
function render() {
  mocks.cursor = 0;
  return AboutSection({ group }) as ReactElement<Props>;
}
/** The labels of the rows and notices in order, so a notice reads as sitting under its row. */
const order = () =>
  elements(render())
    .slice(1)
    .map((e) => (e.type === 'ErrorNotice' ? 'notice' : e.props.label));
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const tap = (label: string) =>
  elements(render())
    .find((e) => e.props.label === label)
    ?.props.onPress?.();

beforeEach(() => {
  mocks.state = [];
  mocks.openLegal.mockReset();
});

describe('AboutSection version row', () => {
  it('shows the build number baked into the release build', () => {
    const row = elements(render()).find((e) => e.props.label === 'Version and build');
    expect((row?.props as { value?: string }).value).toBe('1.0.0 (63)');
  });
});

describe('AboutSection legal link failures', () => {
  it('drops a slow failure from an earlier tap once a later link has opened', async () => {
    let failTerms: (copy: string) => void = () => undefined;
    mocks.openLegal
      .mockImplementationOnce(() => new Promise((resolve) => (failTerms = resolve)))
      .mockResolvedValueOnce(undefined);
    tap('Terms');
    tap('Privacy policy');
    await flush();
    failTerms("Couldn't open the page.");
    await flush();
    expect(order()).not.toContain('notice');
  });

  it('shows the notice under the row that failed, and moves it with the next failure', async () => {
    mocks.openLegal.mockResolvedValue("Couldn't open the page.");
    tap('Terms');
    await flush();
    expect(order()).toEqual([
      'Version and build',
      'Terms',
      'notice',
      'Privacy policy',
      'Open-source licences',
    ]);
    tap('Privacy policy');
    await flush();
    expect(order()).toEqual([
      'Version and build',
      'Terms',
      'Privacy policy',
      'notice',
      'Open-source licences',
    ]);
  });

  it('clears the notice when another legal link opens', async () => {
    mocks.openLegal
      .mockResolvedValueOnce("Couldn't open the page.")
      .mockResolvedValueOnce(undefined);
    tap('Terms');
    await flush();
    tap('Privacy policy');
    await flush();
    expect(order()).not.toContain('notice');
  });
});
