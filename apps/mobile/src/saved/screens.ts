import {
  identityResponseSchema,
  languageSettingsSchema,
  meUsageResponseSchema,
  type IdentityResponse,
  type LanguageSettings,
  type MeUsageResponse,
} from '@twring/contracts';
import { z } from 'zod';

import { addBeforeSignOut } from '../auth';
import { historyEntrySchema, ringSettingsSchema } from '../ring/protocol';
import type { HistoryEntry, RingSettings } from '../ring/protocol';
import { currentScope } from '../threads/chats';
import { fileStore, type JsonStore } from '../threads/outbox-storage';

/** What Recents and Settings last showed, so they open filled in instead of empty then jumping. */
export interface SavedScreens {
  history: HistoryEntry[];
  usage: MeUsageResponse;
  ring: RingSettings;
  language: LanguageSettings;
  /** The server has the voice accounts setting. */
  voice: 'on' | 'off';
  /** The Twring ID and username; null when the server has none. */
  identity: IdentityResponse | null;
}

/** Enough to fill the first screens of Recents; the server's own list follows at once. */
export const SAVED_HISTORY_MAX = 100;

const parts: { [K in keyof SavedScreens]: z.ZodType<SavedScreens[K]> } = {
  history: z.array(historyEntrySchema),
  usage: meUsageResponseSchema,
  ring: ringSettingsSchema,
  language: languageSettingsSchema,
  voice: z.enum(['on', 'off']),
  identity: identityResponseSchema.nullable(),
};

/** Each part is read on its own: one this version cannot read never loses the others. */
export function parseSavedScreens(saved: unknown): Partial<SavedScreens> {
  if (typeof saved !== 'object' || saved === null) return {};
  const found: Record<string, unknown> = {};
  for (const [key, schema] of Object.entries(parts)) {
    const parsed = schema.safeParse((saved as Record<string, unknown>)[key]);
    if (parsed.success) found[key] = parsed.data;
  }
  return found;
}

/**
 * The saved copies for the signed-in account on this server: in memory, so a screen's first frame
 * can use them, and in a file for the next start. The file goes at sign-out with the chat state.
 */
export function createSavedScreens(
  scope: () => string | undefined = currentScope,
  store: (scope: string) => JsonStore = (key) => fileStore('screens', key),
) {
  let held: { scope: string; values: Partial<SavedScreens>; read: Promise<void> } | undefined;
  let writes: Promise<void> = Promise.resolve();

  function current() {
    const key = scope();
    if (key === undefined) {
      held = undefined;
      return undefined;
    }
    if (held?.scope !== key) {
      const mine = { scope: key, values: {} as Partial<SavedScreens>, read: Promise.resolve() };
      mine.read = store(key)
        .load()
        .then((saved) => {
          // Anything that arrived while the file was read is newer than the file.
          mine.values = { ...parseSavedScreens(saved), ...mine.values };
        })
        .catch(() => undefined);
      held = mine;
    }
    return held;
  }

  return {
    /** Sign-out and Delete my data: nothing is left in memory or in the file. A load still open is dropped. */
    forget(): Promise<void> {
      const key = scope();
      held = undefined;
      if (key === undefined) return Promise.resolve();
      held = { scope: key, values: {}, read: Promise.resolve() };
      writes = writes.then(() => store(key).remove()).catch(() => undefined);
      return writes;
    },
    /** Reads the file into memory; safe to call again. */
    async warm(): Promise<void> {
      await current()?.read;
    },
    peek<K extends keyof SavedScreens>(part: K): SavedScreens[K] | undefined {
      return current()?.values[part];
    },
    /**
     * Called when a load starts; the function it returns keeps that load's result, unless the
     * account or server changed meanwhile.
     */
    saver<K extends keyof SavedScreens>(part: K): (value: SavedScreens[K]) => void {
      const mine = current();
      return (value) => {
        if (mine === undefined || current() !== mine) return;
        const next =
          part === 'history' ? (value as HistoryEntry[]).slice(0, SAVED_HISTORY_MAX) : value;
        const same = JSON.stringify(mine.values[part]) === JSON.stringify(next);
        mine.values = { ...mine.values, [part]: next };
        if (same) return;
        writes = writes
          .then(() => mine.read)
          .then(() => (current() === mine ? store(mine.scope).save(mine.values) : undefined))
          .catch(() => undefined);
      };
    },
  };
}

export const savedScreens = createSavedScreens();
addBeforeSignOut(() => savedScreens.forget());
