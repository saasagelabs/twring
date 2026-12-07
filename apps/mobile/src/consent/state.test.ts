import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => {
  const items = new Map<string, string>();
  return {
    items,
    getItemAsync: vi.fn((key: string) => Promise.resolve(items.get(key) ?? null)),
    setItemAsync: vi.fn((key: string, value: string) => {
      items.set(key, value);
      return Promise.resolve();
    }),
    deleteItemAsync: vi.fn((key: string) => {
      items.delete(key);
      return Promise.resolve();
    }),
  };
});
vi.mock('../platform/secure-store', () => ({ secureStore: store }));

import { CONSENT_COPY } from './copy';
import {
  CONSENT_KEY,
  consentForUser,
  consentRoute,
  consentSnapshot,
  giveConsent,
  loadConsent,
  resetConsentForTests,
  subscribeConsent,
  withdrawConsent,
} from './state';

beforeEach(() => {
  store.items.clear();
  store.getItemAsync.mockClear();
  store.setItemAsync.mockClear();
  resetConsentForTests();
});

describe('consent per account', () => {
  it('asks a new account, remembers "I agree" and reads it back after a restart', async () => {
    expect(await loadConsent('user-a')).toBe(false);
    await giveConsent('user-a');
    expect(store.items.get(CONSENT_KEY)).toBe('user-a:v3');
    resetConsentForTests();
    expect(await loadConsent('user-a')).toBe(true);
  });
  it("ignores another account's agreement", async () => {
    store.items.set(CONSENT_KEY, 'user-b:v3');
    expect(await loadConsent('user-a')).toBe(false);
  });
  it('asks again when the wording version changed', async () => {
    store.items.set(CONSENT_KEY, 'user-a:v2');
    expect(await loadConsent('user-a')).toBe(false);
  });
  it('asks when the store cannot be read', async () => {
    store.getItemAsync.mockRejectedValueOnce(new Error('locked'));
    expect(await loadConsent('user-a')).toBe(false);
  });
  it('tells the root at once when the person agrees', async () => {
    const listener = vi.fn();
    subscribeConsent(listener);
    await loadConsent('user-a');
    void giveConsent('user-a');
    expect(listener).toHaveBeenCalledTimes(2);
    expect(consentForUser(consentSnapshot(), 'user-a')).toBe(true);
    expect(consentForUser(consentSnapshot(), 'user-b')).toBeUndefined();
  });
  it('withdrawing clears the answer, at once and after a restart', async () => {
    await giveConsent('user-a');
    await withdrawConsent('user-a');
    expect(consentForUser(consentSnapshot(), 'user-a')).toBe(false);
    expect(store.items.has(CONSENT_KEY)).toBe(false);
    expect(await loadConsent('user-a')).toBe(false);
    resetConsentForTests();
    expect(await loadConsent('user-a')).toBe(false);
  });
});

describe('consent route', () => {
  it('sends a member who has not agreed to the consent screen', () => {
    expect(consentRoute({ member: true, consented: false })).toBe('consent');
  });
  it('never shows it to a member who agreed', () => {
    expect(consentRoute({ member: true, consented: true })).toBe('app');
  });
  it('waits while the answer is read, so it never flashes', () => {
    expect(consentRoute({ member: true, consented: undefined })).toBe('wait');
  });
  it('does nothing for someone signed out', () => {
    expect(consentRoute({ member: false, consented: false })).toBe('none');
  });
});

describe('consent copy', () => {
  it('has no em dash', () => {
    expect(JSON.stringify(CONSENT_COPY)).not.toContain('\u2014');
  });
  it("names Twring's own servers", () => {
    const servers = CONSENT_COPY.items.find((item) => item.title === "Twring's servers");
    expect(servers?.body).toContain('call audio, transcripts, messages and files');
    expect(servers?.body).toContain('privacy policy');
  });
});
