import { z } from 'zod';

/**
 * The Twring ID and username (ADR-066). The Twring ID is a random code a person reads out to
 * support; the username is an optional name they reserve. Neither is ever used to decide what a
 * request may do: that is always the signed-in account.
 */

/** Crockford base32: no I, L, O or U, so a code read out loud or by hand is not mistaken. */
export const TWRING_ID_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const TWRING_ID_LENGTH = 8;

export const twringIdSchema = z
  .string()
  .regex(/^TW-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/, 'must look like TW-XXXX-XXXX');

/** The 8 characters of a code as shown to people: `TW-XXXX-XXXX`. */
export const formatTwringId = (characters: string): string =>
  `TW-${characters.slice(0, 4)}-${characters.slice(4)}`;

/**
 * A Twring ID as a person typed or read it out: any capitals, with or without dashes and `TW`, O
 * for 0, and I or L for 1. Undefined when it cannot be one.
 */
export function parseTwringId(typed: string): string | undefined {
  const characters = typed.toUpperCase().replace(/[\s\p{Pd}]/gu, '');
  const body =
    characters.length === TWRING_ID_LENGTH + 2 && characters.startsWith('TW')
      ? characters.slice(2)
      : characters;
  if (body.length !== TWRING_ID_LENGTH) return undefined;
  const id = formatTwringId(body.replaceAll('O', '0').replace(/[IL]/g, '1'));
  return twringIdSchema.safeParse(id).success ? id : undefined;
}

export const USERNAME_MIN_LENGTH = 3;
export const USERNAME_MAX_LENGTH = 30;
/** After the first choice, one change in this many days. */
export const USERNAME_CHANGE_DAYS = 30;
/** After the first choice, how long one correction is free. The name it replaces is free at once. */
export const USERNAME_CORRECTION_HOURS = 24;
/** How long the person who left a name may take it back. */
export const USERNAME_TAKE_BACK_DAYS = 90;
/** How long a name someone left, or lost with their account, stays closed to others. */
export const USERNAME_CLOSED_DAYS = 365;

/**
 * Names nobody can choose, compared by `usernameKey`, also with numbers after them. Anything with
 * `twring` in it is reserved too (`isReservedUsername`).
 */
export const RESERVED_USERNAME_KEYS: ReadonlySet<string> = new Set([
  'admin',
  'support',
  'api',
  'null',
  'undefined',
  'twring',
  'cord',
  'help',
  'root',
  'system',
  'me',
  'v1',
  'settings',
  'privacy',
  'terms',
  'agents',
  'administrator',
  'adminteam',
  'supportteam',
  'official',
  'security',
  'staff',
  'moderator',
  'billing',
]);

const USERNAME_PATTERN = /^[a-z0-9][a-z0-9._]{1,28}[a-z0-9]$/;

/** What makes two usernames the same name: `john.doe`, `john_doe` and `johndoe` share one key. */
export const usernameKey = (username: string): string => username.replace(/[._]/g, '');

/**
 * The username as stored, or undefined when it is not a valid one: 3 to 30 lowercase letters,
 * numbers, dots or underscores, no two separators in a row, and at least 3 letters or numbers.
 * ASCII only, so a lookalike letter from another alphabet is refused.
 */
export function normalizeUsername(typed: string): string | undefined {
  const username = typed.trim().normalize('NFKC').toLowerCase();
  if (!USERNAME_PATTERN.test(username) || /[._]{2}/.test(username)) return undefined;
  return usernameKey(username).length >= USERNAME_MIN_LENGTH ? username : undefined;
}

/** Takes a normalized username. */
export function isReservedUsername(username: string): boolean {
  const key = usernameKey(username);
  return (
    RESERVED_USERNAME_KEYS.has(key) ||
    RESERVED_USERNAME_KEYS.has(key.replace(/\d+$/, '')) ||
    key.includes('twring')
  );
}

/** `GET /v1/me/identity`, and the answer to `PUT /v1/me/username`. */
export const identityResponseSchema = z.object({
  twring_id: twringIdSchema,
  /** Null until the person chooses one. */
  username: z.string().nullable(),
  /** When the username can change next; null when it can change now. */
  username_change_at: z.iso.datetime().nullable(),
  /** Until when the first choice can be corrected once; null when it cannot (any more). */
  username_correction_until: z.iso.datetime().nullable(),
});
export type IdentityResponse = z.infer<typeof identityResponseSchema>;

/** `POST /v1/me/username/check` and `PUT /v1/me/username`: the name as typed. */
export const usernameRequestSchema = z.object({ username: z.string().max(200) }).strict();
export type UsernameRequest = z.infer<typeof usernameRequestSchema>;

/** `taken` never says why: in use, reserved, or closed after someone left it. */
export const usernameCheckResponseSchema = z.object({
  status: z.enum(['available', 'taken', 'invalid']),
  /** With `taken`: up to three free names made from the typed one; may be empty. */
  suggestions: z.array(z.string()).max(3).optional(),
});
export type UsernameCheckResponse = z.infer<typeof usernameCheckResponseSchema>;
