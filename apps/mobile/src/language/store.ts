import type { LanguageSettings, SpeakerLanguage } from '@twring/contracts';
import { useEffect, useSyncExternalStore } from 'react';

import { twringApi } from '@/api';
import { authController } from '@/auth';
import { onForeground } from '@/hooks/foreground';
import { savedScreens } from '@/saved/screens';
import { onActiveServerChanged } from '@/servers/active';

/**
 * `unavailable`: the server has no language setting (older or your own server).
 * `failed`: the server has one but could not be reached; Settings offers Try again.
 */
export type LanguageState =
  | { status: 'unknown' }
  | { status: 'unavailable' }
  | { status: 'failed' }
  | {
      status: 'loaded';
      language: SpeakerLanguage;
      trialLanguages?: readonly SpeakerLanguage[];
      /** What calls in English switch to by themselves. */
      switchesTo?: readonly SpeakerLanguage[];
    };

/** The loaded state for a server answer; the lists are kept only when there is something in them. */
function loaded(settings: LanguageSettings): LanguageState {
  const trial = settings.trial_languages ?? [];
  const switchesTo = settings.switches_to ?? [];
  return {
    status: 'loaded',
    language: settings.language,
    ...(trial.length > 0 && { trialLanguages: trial }),
    ...(switchesTo.length > 0 && { switchesTo }),
  };
}

let state: LanguageState = { status: 'unknown' };
let loading: Promise<void> | undefined;
/** Bumped on a server change or a save: answers to reads asked before it are stale. */
let generation = 0;
const listeners = new Set<() => void>();

function set(next: LanguageState) {
  state = next;
  listeners.forEach((listener) => listener());
}

/** Shared by Settings and the voice pickers, so a change shows everywhere without a restart. */
export const languageStore = {
  get: (): LanguageState => state,
  subscribe(this: void, listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  /** Saves on the server, then shows it everywhere, unless the server changed meanwhile. */
  async save(language: SpeakerLanguage): Promise<SpeakerLanguage> {
    const api = twringApi();
    if (api?.setLanguage === undefined) throw new Error('language setting unavailable');
    // Reads asked before this save are older than it: they must not overwrite it.
    generation += 1;
    loading = undefined;
    const asked = generation;
    const keep = savedScreens.saver('language');
    const saved = await api.setLanguage(language);
    if (asked === generation) set(loaded(saved));
    keep(saved);
    return saved.language;
  },
  /** Asks the server once; `force` asks again (Settings opening). */
  load(force = false): Promise<void> {
    watchAccount();
    watchForeground();
    if (loading !== undefined && !force) return loading;
    if (state.status !== 'unknown' && !force) return Promise.resolve();
    const api = twringApi();
    if (api?.getLanguage === undefined) {
      set({ status: 'unavailable' });
      return Promise.resolve();
    }
    // The language from last time shows at once; the server's answer follows.
    const known = state.status === 'unknown' ? savedScreens.peek('language') : undefined;
    if (known !== undefined) set(loaded(known));
    const asked = generation;
    const keep = savedScreens.saver('language');
    const request = api.getLanguage().then(
      (settings) => {
        if (asked !== generation) return;
        set(settings === undefined ? { status: 'unavailable' } : loaded(settings));
        if (settings !== undefined) keep(settings);
      },
      () => {
        // A failure keeps a language already known; otherwise the row says it is unavailable.
        if (asked === generation && state.status !== 'loaded') set({ status: 'failed' });
      },
    );
    loading = request;
    void request.finally(() => {
      if (loading === request) loading = undefined;
    });
    return request;
  },
  /** Forgets the language and asks the (new) active server; older answers are dropped. */
  reset() {
    generation += 1;
    loading = undefined;
    set({ status: 'unknown' });
    void languageStore.load();
  },
};

export function useLanguageState(): LanguageState {
  const current = useSyncExternalStore(languageStore.subscribe, languageStore.get);
  useEffect(() => {
    void languageStore.load();
  }, []);
  return current;
}

/** The person's language for voice lists; English until the server says otherwise. */
export function useSpeakerLanguage(): SpeakerLanguage {
  const current = useLanguageState();
  return current.status === 'loaded' ? current.language : 'en';
}

/** The same outside React; English until known. */
export function currentLanguage(): SpeakerLanguage {
  return state.status === 'loaded' ? state.language : 'en';
}

let watchingAccount = false;

/**
 * Another account keeps its own setting: on the same server, one person signing out and another
 * signing in must not keep the first one's language. Started on the first read, when sign-in
 * already exists; a session refresh for the same account changes nothing.
 */
/** Least time between foreground re-reads, so app switching does not spam the server. */
export const FOREGROUND_REFRESH_MS = 60_000;
let watchingForeground = false;
let lastForegroundRead = 0;

/** The language can change on another phone or the web: re-read it when the app comes back. */
function watchForeground(): void {
  if (watchingForeground) return;
  watchingForeground = true;
  onForeground(() => {
    const now = Date.now();
    if (now - lastForegroundRead < FOREGROUND_REFRESH_MS) return;
    lastForegroundRead = now;
    void languageStore.load(true);
  });
}

function watchAccount(): void {
  if (watchingAccount) return;
  const auth = authController();
  if (auth === undefined) return;
  watchingAccount = true;
  const accountOf = (previous: string | null | undefined) => {
    const current = auth.getState();
    if (current.status === 'signed_in') return current.userId;
    return current.status === 'signed_out' ? null : previous;
  };
  let account = accountOf(undefined);
  auth.subscribe(() => {
    const next = accountOf(account);
    if (next === account) return;
    account = next;
    languageStore.reset();
  });
}

// Another server keeps its own setting.
onActiveServerChanged(() => languageStore.reset());
