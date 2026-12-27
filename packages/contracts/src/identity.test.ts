import { describe, expect, it } from 'vitest';

import {
  RESERVED_USERNAME_KEYS,
  TWRING_ID_ALPHABET,
  identityResponseSchema,
  isReservedUsername,
  normalizeUsername,
  parseTwringId,
  twringIdSchema,
  usernameKey,
  usernameRequestSchema,
} from './identity';

describe('Twring ID', () => {
  it('has 32 characters to pick from, and the schema accepts exactly those', () => {
    expect(new Set(TWRING_ID_ALPHABET).size).toBe(32);
    for (let code = 33; code < 127; code += 1) {
      const c = String.fromCharCode(code);
      expect(twringIdSchema.safeParse(`TW-${c}000-0000`).success, c).toBe(
        TWRING_ID_ALPHABET.includes(c),
      );
    }
  });

  it.each([
    'TW-7K4M-9X01',
    'tw-7k4m-9x01',
    '7k4m9x01',
    ' tw 7k4m 9x01 ',
    'TW7K4M9XOI',
    'tw-7k4m-9xol',
    'TW\u20117K4M\u20139X01',
  ])('reads %j as the same code', (typed) => {
    expect(parseTwringId(typed)).toBe('TW-7K4M-9X01');
  });

  it('a code that itself starts with TW is not cut short', () => {
    expect(parseTwringId('tw12-3456')).toBe('TW-TW12-3456');
    expect(parseTwringId('TW-TW12-3456')).toBe('TW-TW12-3456');
  });

  it.each(['', 'TW-', 'TW-7K4M-9X0', 'TW-7K4M-9X012', 'TW-7K4M-9XU1', 'AB-7K4M-9X01', 'ann@x.com'])(
    'refuses %j',
    (typed) => {
      expect(parseTwringId(typed)).toBeUndefined();
    },
  );
});

describe('username', () => {
  it.each([
    ['  John.Doe ', 'john.doe'],
    ['abc', 'abc'],
    ['a_b_c', 'a_b_c'],
    ['007', '007'],
    ['\uff4a\uff4f\uff48\uff4e', 'john'],
    ['a'.repeat(30), 'a'.repeat(30)],
  ])('%j is stored as %j', (typed, stored) => {
    expect(normalizeUsername(typed)).toBe(stored);
  });

  it.each([
    '',
    'ab',
    'a.b',
    'a_b',
    'a'.repeat(31),
    '.john',
    'john_',
    'john..doe',
    'john._doe',
    'john doe',
    'john-doe',
    '@john',
    'john\n',
    'j\u043ehn', // Cyrillic o
    'jos\u00e9',
    'john\u200b',
    'john\u{1f600}',
  ])('refuses %j', (typed) => {
    // A trailing newline is trimmed like a space, so only that one is accepted.
    expect(normalizeUsername(typed)).toBe(typed === 'john\n' ? 'john' : undefined);
  });

  it('separators do not make a different name', () => {
    expect(new Set(['john.doe', 'john_doe', 'johndoe', 'j.o.h.n.d.o.e'].map(usernameKey))).toEqual(
      new Set(['johndoe']),
    );
  });

  it('reserved names stay reserved with separators or numbers, and so does anything with twring in it', () => {
    for (const key of RESERVED_USERNAME_KEYS) expect(isReservedUsername(key)).toBe(true);
    for (const name of [
      'ad.min',
      's_upport',
      'twring_help',
      't.w.ring',
      'mytwring',
      'support1',
      'admin_007',
    ])
      expect(isReservedUsername(name), name).toBe(true);
    for (const name of ['admins', 'supporter1', 'ann'])
      expect(isReservedUsername(name)).toBe(false);
  });
});

describe('identity wire shapes', () => {
  it('a new person has a code and no username', () => {
    const body = {
      twring_id: 'TW-7K4M-9X01',
      username: null,
      username_change_at: null,
      username_correction_until: null,
    };
    expect(identityResponseSchema.parse(body)).toEqual(body);
  });

  it('a request carries the username and nothing else', () => {
    expect(usernameRequestSchema.safeParse({ username: 'ann' }).success).toBe(true);
    for (const body of [{}, null, { username: 1 }, { username: 'ann', user_id: 'u' }])
      expect(usernameRequestSchema.safeParse(body).success).toBe(false);
    expect(usernameRequestSchema.safeParse({ username: 'a'.repeat(201) }).success).toBe(false);
  });
});
