import type { ServiceNotice } from '@twring/contracts';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/api', () => ({ twringApi: vi.fn() }));
vi.mock('@/hooks/foreground', () => ({ useFocusRefresh: vi.fn() }));
vi.mock('@/platform/secure-store', () => ({ secureStore: {} }));

import { ApiError } from '../api/client';

import { dismissedKey, dismissServiceNotice, readServiceNotice } from './useServiceNotice';

const PLANS: ServiceNotice = {
  id: 'plans-2027',
  text: 'Paid plans start on 1 February.',
  url: 'https://twring.com/pricing',
};

function memoryStore() {
  const items = new Map<string, string>();
  return {
    items,
    getItemAsync: (key: string) => Promise.resolve(items.get(key) ?? null),
    setItemAsync: (key: string, value: string) => {
      items.set(key, value);
      return Promise.resolve();
    },
  };
}

const api = (notice: () => Promise<ServiceNotice | null>) => ({ notice });

describe('readServiceNotice', () => {
  it('a dismissed notice id stays hidden; a new id shows again', async () => {
    const store = memoryStore();
    expect(
      await readServiceNotice(
        api(() => Promise.resolve(PLANS)),
        store,
      ),
    ).toEqual(PLANS);
    await dismissServiceNotice(store, PLANS.id);
    expect(store.items.get(dismissedKey(PLANS.id))).toBe('1');
    expect(
      await readServiceNotice(
        api(() => Promise.resolve(PLANS)),
        store,
      ),
    ).toBeNull();
    const next = { id: 'tester-end-7', text: 'Your free tester month ends on 2 March.' };
    expect(
      await readServiceNotice(
        api(() => Promise.resolve(next)),
        store,
      ),
    ).toEqual(next);
  });

  it('no notice, no client, or a client without the route: nothing', async () => {
    const store = memoryStore();
    expect(
      await readServiceNotice(
        api(() => Promise.resolve(null)),
        store,
      ),
    ).toBeNull();
    expect(await readServiceNotice(undefined, store)).toBeNull();
    expect(await readServiceNotice({}, store)).toBeNull();
  });

  it('an old server (404), a failed or malformed answer shows nothing and never throws', async () => {
    const store = memoryStore();
    const notFound = new ApiError('http', undefined, undefined, undefined, 404);
    expect(
      await readServiceNotice(
        api(() => Promise.reject(notFound)),
        store,
      ),
    ).toBeNull();
    expect(
      await readServiceNotice(
        api(() => Promise.reject(new ApiError('invalid_response'))),
        store,
      ),
    ).toBeNull();
  });

  it('an unreadable store shows nothing; a failed save does not throw', async () => {
    const broken = {
      getItemAsync: () => Promise.reject(new Error('keychain')),
      setItemAsync: () => Promise.reject(new Error('keychain')),
    };
    expect(
      await readServiceNotice(
        api(() => Promise.resolve(PLANS)),
        broken,
      ),
    ).toBeNull();
    await expect(dismissServiceNotice(broken, PLANS.id)).resolves.toBeUndefined();
  });
});
