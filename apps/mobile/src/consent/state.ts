import { secureStore } from '../platform/secure-store';

/** One account per phone agreed to where their voice, words and files go (store rules on AI). */
export const CONSENT_KEY = 'twring.ai_consent';
/**
 * Raised when the wording changes enough to ask everyone again. v2 (2026-12-02): the Twring guide
 * sends what you say to Anthropic (ADR-052). v3 (2026-12-07, owner decision): the list also names
 * Twring's own servers, so everyone sees the consent screen once more.
 */
export const CONSENT_VERSION = 'v3';

export function consentValue(userId: string): string {
  return `${userId}:${CONSENT_VERSION}`;
}

/** Whether the stored value is this account's agreement to the current wording. */
export function consentStored(stored: string | null, userId: string): boolean {
  return stored === consentValue(userId);
}

/** The loaded answer for this account, or undefined while another account's (or none) is held. */
export function consentForUser(
  loaded: { userId: string; value: boolean } | undefined,
  userId: string | undefined,
): boolean | undefined {
  return loaded !== undefined && loaded.userId === userId ? loaded.value : undefined;
}

let loaded: { userId: string; value: boolean } | undefined;
const listeners = new Set<() => void>();

function set(next: { userId: string; value: boolean }): void {
  loaded = next;
  listeners.forEach((listener) => listener());
}

export function consentSnapshot(): { userId: string; value: boolean } | undefined {
  return loaded;
}

export function subscribeConsent(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Reads this account's answer; a failed read asks again rather than letting the app through. */
export async function loadConsent(userId: string): Promise<boolean> {
  const current = consentForUser(loaded, userId);
  if (current === true) return true;
  const stored = await secureStore.getItemAsync(CONSENT_KEY).catch(() => null);
  const value = consentStored(stored, userId);
  // A quick "I agree" while the read ran wins over the older stored value.
  if (consentForUser(loaded, userId) !== true) set({ userId, value });
  return consentForUser(loaded, userId) === true;
}

/** "I agree": the app opens at once; the store write follows. */
export async function giveConsent(userId: string): Promise<void> {
  set({ userId, value: true });
  await secureStore.setItemAsync(CONSENT_KEY, consentValue(userId)).catch(() => undefined);
}

/** "Withdraw AI consent" in Settings: the stored answer goes and the app shows the consent screen. */
export async function withdrawConsent(userId: string): Promise<void> {
  set({ userId, value: false });
  await secureStore.deleteItemAsync(CONSENT_KEY).catch(() => undefined);
}

/** Where a member goes: wait while the answer is read, the consent screen, or the app. */
export function consentRoute(input: {
  member: boolean;
  consented: boolean | undefined;
}): 'none' | 'wait' | 'consent' | 'app' {
  if (!input.member) return 'none';
  if (input.consented === undefined) return 'wait';
  return input.consented ? 'app' : 'consent';
}

/** Test only: module state leaks between tests. */
export function resetConsentForTests(): void {
  loaded = undefined;
  listeners.clear();
}
