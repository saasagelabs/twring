import { randomBytes } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { CredentialCipher, messageAad, messageKeys } from './cipher';

describe('lookup hashes', () => {
  const key = (byte: number) => Buffer.alloc(32, byte).toString('base64');
  const hashes = (current: number, versions: [number, string][], info = 'i', value = 'v') =>
    new CredentialCipher({ currentVersion: current, keys: new Map(versions) }).lookupHashes(
      info,
      value,
    );

  it('gives one per key, the current first, bound to key, use and value', () => {
    const [one] = hashes(1, [[1, key(1)]]);
    const [two] = hashes(2, [[2, key(2)]]);
    const both: [number, string][] = [
      [1, key(1)],
      [2, key(2)],
    ];
    expect(one).toMatch(/^[0-9a-f]{64}$/);
    expect(hashes(1, both)).toEqual([one, two]);
    expect(hashes(2, both)).toEqual([two, one]);
    expect(new Set([one, two, ...hashes(1, both, 'j'), ...hashes(1, both, 'i', 'w')]).size).toBe(6);
  });
});

describe('message keys', () => {
  it('derives deterministic, separate keys and preserves versions', () => {
    const source = {
      currentVersion: 2,
      keys: new Map([
        [1, randomBytes(32).toString('base64')],
        [2, randomBytes(32).toString('base64')],
      ]),
    };
    const derived = messageKeys(source);
    expect(derived.currentVersion).toBe(2);
    expect([...derived.keys.keys()]).toEqual([1, 2]);
    expect(derived.keys.get(2)).not.toBe(source.keys.get(2));
    expect(messageKeys(source).keys.get(2)).toBe(derived.keys.get(2));
    const sealed = new CredentialCipher(derived).seal('secret', messageAad('u', 't', 'm'));
    expect(() => new CredentialCipher(source).open(sealed, messageAad('u', 't', 'm'))).toThrow();
  });
});
