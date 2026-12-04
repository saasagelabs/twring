import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  get: vi.fn<() => Promise<string | undefined>>(),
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
  mocks.get.mockResolvedValueOnce('fr');
  await languageStore.load(true);
  expect(languageStore.get()).toEqual({ status: 'loaded', language: 'fr' });
});

it('keeps unavailable for a server with no language setting (404)', async () => {
  mocks.get.mockResolvedValueOnce(undefined);
  await languageStore.load(true);
  expect(languageStore.get()).toEqual({ status: 'unavailable' });
});

it('keeps a language already known when a later read fails', async () => {
  mocks.get.mockResolvedValueOnce('de');
  await languageStore.load(true);
  mocks.get.mockRejectedValueOnce(new Error('network'));
  await languageStore.load(true);
  expect(languageStore.get()).toEqual({ status: 'loaded', language: 'de' });
});
