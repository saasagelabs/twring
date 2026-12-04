import { describe, expect, it } from 'vitest';

import licences from './licences.json';

describe('licences.json', () => {
  it('parses, is not empty and is sorted by name', () => {
    expect(Array.isArray(licences)).toBe(true);
    expect(licences.length).toBeGreaterThan(0);
    const names = licences.map((entry) => entry.name);
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
  });

  it('every package has a name, a version and a licence', () => {
    for (const entry of licences) {
      expect(entry.name).toBeTruthy();
      expect(entry.version).toBeTruthy();
      expect(entry.license).toBeTruthy();
    }
  });
});
