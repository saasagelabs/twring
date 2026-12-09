import { describe, expect, it } from 'vitest';

import { identityHash, normalizeEmail } from './identity';

describe('normalizeEmail', () => {
  it('folds Gmail dots, + aliases and googlemail into one address', () => {
    expect(normalizeEmail('A.Lice+twring@GMail.com')).toBe('alice@gmail.com');
    expect(normalizeEmail('alice@googlemail.com')).toBe('alice@gmail.com');
  });

  it('only lower-cases other domains (dots and + kept)', () => {
    expect(normalizeEmail(' Bob.Smith+x@Example.COM ')).toBe('bob.smith+x@example.com');
  });

  it('leaves something that is not an address as trimmed lower case', () => {
    expect(normalizeEmail(' NoAt ')).toBe('noat');
    expect(normalizeEmail('@gmail.com')).toBe('@gmail.com');
  });
});

describe('identityHash', () => {
  it('is keyed and separates kinds', () => {
    const k = 'k'.repeat(32);
    expect(identityHash(k, 'email', 'a@gmail.com')).toMatch(/^[0-9a-f]{64}$/);
    expect(identityHash(k, 'email', 'a@gmail.com')).toBe(identityHash(k, 'email', 'a@gmail.com'));
    expect(identityHash(k, 'email', 'a@gmail.com')).not.toBe(
      identityHash(k, 'device', 'a@gmail.com'),
    );
    expect(identityHash(k, 'email', 'a@gmail.com')).not.toBe(
      identityHash('j'.repeat(32), 'email', 'a@gmail.com'),
    );
  });
});
