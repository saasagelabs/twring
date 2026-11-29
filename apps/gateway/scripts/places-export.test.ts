import { expect, it } from 'vitest';

import { summarizePlaces } from './places-export';

it('counts places by UTC day and never prints an email', () => {
  const report = summarizePlaces([
    { user_id: 'u1', email: 'one@example.com', joined_at: '2026-11-30T01:00:00.000Z', via: 'app' },
    { user_id: 'u2', email: 'two@example.com', joined_at: '2026-11-30T23:59:59.000Z', via: 'site' },
    { email: 'old@example.com', joined_at: '2026-11-29T10:00:00.000Z', via: 'migrated' },
  ]);
  expect(report).toEqual({ total: 3, byDay: { '2026-11-30': 2 }, migrated: 1 });
  expect(JSON.stringify(report)).not.toContain('@');
});
