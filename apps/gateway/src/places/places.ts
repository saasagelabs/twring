import { z } from 'zod';

import type { Collection } from '../store/collection';
import type { DailyLimit } from './signup-limit';

export const placeRecordSchema = z
  .object({
    /** The Supabase user id; absent only on people imported by email before their next sign-in. */
    user_id: z.string().min(1).optional(),
    email: z.string().trim().toLowerCase().pipe(z.email()).optional(),
    joined_at: z.iso.datetime(),
    via: z.enum(['site', 'app', 'migrated']),
  })
  .refine((record) => record.user_id !== undefined || record.email !== undefined);
export type PlaceRecord = z.infer<typeof placeRecordSchema>;

export type AskResult =
  { status: 'in' } | { status: 'joined' } | { status: 'full'; opensAt: string };

export interface PlaceService {
  isIn(userId: string, email: string | undefined): Promise<boolean>;
  ask(userId: string, email: string | undefined, via: 'site' | 'app'): Promise<AskResult>;
  status(): Promise<{ full: boolean; opensAt?: string }>;
  /**
   * Delete account: removes the person's place, by account id and by sign-in email (a record
   * imported by email may never have been linked to the account), and returns how many went.
   */
  forget(userId: string, email: string | undefined): Promise<number>;
  /** Counts what it added; addresses that are not valid emails are skipped, never named. */
  importMigrated(emails: readonly string[]): Promise<{ added: number; skipped: number }>;
}

export function nextUtcMidnight(at: Date): string {
  return new Date(
    Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate() + 1),
  ).toISOString();
}

const validEmail = (email: string): boolean => z.email().safeParse(email).success;

const normalize = (email: string | undefined): string | undefined => {
  const value = email?.trim().toLowerCase();
  return value === undefined || value === '' ? undefined : value;
};

/** Places for new people (ADR-051): first come, first served, per UTC day, under a live limit. */
export function createPlaceService(options: {
  places: Collection<PlaceRecord>;
  limit: { read(): Promise<DailyLimit> };
  now?: () => Date;
  /** Reviewer test logins (PASSWORD_SIGNIN_EMAILS): always in, never counted, never full. */
  alwaysIn?: readonly string[];
}): PlaceService {
  const now = options.now ?? (() => new Date());
  const reviewers = new Set((options.alwaysIn ?? []).map((email) => email.trim().toLowerCase()));
  const isReviewer = (email: string | undefined) => email !== undefined && reviewers.has(email);
  const matches = (record: PlaceRecord, userId: string, email: string | undefined) =>
    record.user_id === userId || (email !== undefined && record.email === email);
  const takenOn = (items: readonly PlaceRecord[], day: string) =>
    items.filter((item) => item.via !== 'migrated' && item.joined_at.startsWith(day)).length;

  return {
    async isIn(userId, email) {
      const normalized = normalize(email);
      if (isReviewer(normalized)) return true;
      return (await options.places.read()).some((record) => matches(record, userId, normalized));
    },
    async ask(userId, email, via) {
      const normalized = normalize(email);
      if (isReviewer(normalized)) return { status: 'in' };
      const limit = await options.limit.read();
      const at = now();
      const iso = at.toISOString();
      const day = iso.slice(0, 10);
      return options.places.update<AskResult>((items) => {
        if (items.some((record) => record.user_id === userId)) {
          return { items, result: { status: 'in' } };
        }
        // Found by email only. An imported row becomes this account's. One that belongs to another
        // account id (an earlier account, or someone whose sign-in email changed since) stays, and
        // this account gets its own: account tools then find both ids, and nobody loses a place.
        const index = items.findIndex((record) => matches(record, userId, normalized));
        if (index !== -1) {
          const found = items[index]!;
          const own = { ...found, user_id: userId };
          if (found.user_id !== undefined) {
            return { items: [...items, own], result: { status: 'in' } };
          }
          const next = [...items];
          next[index] = own;
          return { items: next, result: { status: 'in' } };
        }
        if (limit !== null && takenOn(items, day) >= limit) {
          return { items, result: { status: 'full', opensAt: nextUtcMidnight(at) } };
        }
        const record: PlaceRecord = {
          user_id: userId,
          // A sign-in email that is not a valid address would make the row unreadable on load.
          ...(normalized !== undefined && validEmail(normalized) && { email: normalized }),
          joined_at: iso,
          via,
        };
        return { items: [...items, record], result: { status: 'joined' } };
      });
    },
    async status() {
      const limit = await options.limit.read();
      if (limit === null) return { full: false };
      const at = now();
      const full = takenOn(await options.places.read(), at.toISOString().slice(0, 10)) >= limit;
      return full ? { full, opensAt: nextUtcMidnight(at) } : { full };
    },
    async forget(userId, email) {
      const normalized = normalize(email);
      return options.places.update<number>((items) => {
        const kept = items.filter((record) => !matches(record, userId, normalized));
        return { items: kept, result: items.length - kept.length };
      });
    },
    async importMigrated(emails) {
      const all = [...new Set(emails.map(normalize).filter((e): e is string => e !== undefined))];
      const wanted = all.filter(validEmail);
      const skipped = all.length - wanted.length;
      const at = now().toISOString();
      return options.places.update<{ added: number; skipped: number }>((items) => {
        const known = new Set(items.flatMap((item) => (item.email ? [item.email] : [])));
        const added = wanted
          .filter((email) => !known.has(email))
          .map((email): PlaceRecord => ({ email, joined_at: at, via: 'migrated' }));
        // Always a new array: the update then always writes, so places.json exists after an import.
        return { items: [...items, ...added], result: { added: added.length, skipped } };
      });
    },
  };
}
