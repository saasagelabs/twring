import { beforeEach, expect, it, vi, type Mock } from 'vitest';

const mocks = vi.hoisted(() => ({
  get: vi.fn<
    () => Promise<
      { language: string; trial_languages?: string[]; switches_to?: string[] } | undefined
    >
  >(),
}));

const saved = vi.hoisted((): { language: unknown; keep: Mock } => ({
  language: undefined,
  keep: vi.fn(),
}));
vi.mock('@/saved/screens', () => ({
  savedScreens: { peek: () => saved.language, saver: () => saved.keep },
}));
vi.mock('@/api', () => ({ twringApi: () => ({ getLanguage: mocks.get }) }));
vi.mock('@/auth', () => ({ authController: () => undefined }));
vi.mock('@/hooks/foreground', () => ({ onForeground: () => () => undefined }));
vi.mock('@/servers/active', () => ({ onActiveServerChanged: () => () => undefined }));

const { languageStore } = await import('./store');

beforeEach(() => mocks.get.mockReset());

it('says failed when the server cannot be reached, and loaded after a retry', async () => {
  mocks.get.mockRejectedValueOnce(new Error('network'));
  await languageStore.load(true);
  expect(languageStore.get()).toEqual({ status: 'failed' });
  mocks.get.mockResolvedValueOnce({ language: 'fr' });
  await languageStore.load(true);
  expect(languageStore.get()).toEqual({ status: 'loaded', language: 'fr' });
});

it('keeps unavailable for a server with no language setting (404)', async () => {
  mocks.get.mockResolvedValueOnce(undefined);
  await languageStore.load(true);
  expect(languageStore.get()).toEqual({ status: 'unavailable' });
});

it('keeps a language already known when a later read fails', async () => {
  mocks.get.mockResolvedValueOnce({ language: 'de' });
  await languageStore.load(true);
  mocks.get.mockRejectedValueOnce(new Error('network'));
  await languageStore.load(true);
  expect(languageStore.get()).toEqual({ status: 'loaded', language: 'de' });
});

it('keeps the trial languages a server offers, and none when it sends none', async () => {
  mocks.get.mockResolvedValueOnce({
    ...{ language: 'id', trial_languages: ['id'], switches_to: ['ta'] },
  });
  await languageStore.load(true);
  expect(languageStore.get()).toStrictEqual({
    status: 'loaded',
    language: 'id',
    trialLanguages: ['id'],
    switchesTo: ['ta'],
  });
  mocks.get.mockResolvedValueOnce({ language: 'en', trial_languages: [], switches_to: [] });
  await languageStore.load(true);
  expect(languageStore.get()).toStrictEqual({ status: 'loaded', language: 'en' });
});

it('shows the language from last time while the server is asked, and keeps the new one', async () => {
  saved.language = { language: 'hi' };
  mocks.get.mockResolvedValue({ language: 'es' });
  languageStore.reset();
  expect(languageStore.get()).toEqual({ status: 'loaded', language: 'hi' });
  await languageStore.load(true);
  expect(languageStore.get()).toEqual({ status: 'loaded', language: 'es' });
  expect(saved.keep).toHaveBeenLastCalledWith({ language: 'es' });
});
