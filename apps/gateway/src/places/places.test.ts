import { describe, expect, it } from 'vitest';
import { MemoryCollection } from '../store/collection';
import { createPlaceService, nextUtcMidnight, placeRecordSchema, type PlaceRecord } from './places';

function setup(limit: number | null, at = '2026-11-29T10:00:00.000Z') {
  let current: number | null = limit;
  let now = new Date(at);
  const places = new MemoryCollection<PlaceRecord>();
  const service = createPlaceService({
    places,
    limit: { read: () => Promise.resolve(current) },
    now: () => now,
  });
  return {
    service,
    places,
    setLimit: (value: number | null) => (current = value),
    setNow: (iso: string) => (now = new Date(iso)),
  };
}

describe('places', () => {
  it('lets people in until the limit, then says when places open', async () => {
    const { service } = setup(2);
    expect(await service.ask('u1', 'a@x.co', 'app')).toEqual({ status: 'joined' });
    expect(await service.ask('u2', 'b@x.co', 'site')).toEqual({ status: 'joined' });
    expect(await service.ask('u3', 'c@x.co', 'app')).toEqual({
      status: 'full',
      opensAt: '2026-11-30T00:00:00.000Z',
    });
  });
  it('an email known under another account id gives this account its own place, and keeps the other', async () => {
    const { service, places } = setup(null);
    await places.update(() => ({
      result: undefined,
      items: [
        { user_id: 'old', email: 'a@x.co', joined_at: '2026-11-01T00:00:00.000Z', via: 'app' },
      ],
    }));
    expect(await service.ask('new', 'a@x.co', 'app')).toEqual({ status: 'in' });
    expect(await service.ask('new', 'a@x.co', 'app')).toEqual({ status: 'in' });
    expect((await places.read()).map((p) => p.user_id)).toEqual(['old', 'new']);
    // The other one signs in with a new address now: still in.
    expect(await service.isIn('old', 'b@x.co')).toBe(true);
  });
  it('adds nothing when the account already has its own row', async () => {
    const { service, places } = setup(null);
    await places.update(() => ({
      result: undefined,
      items: [
        { user_id: 'old', email: 'a@x.co', joined_at: '2026-11-01T00:00:00.000Z', via: 'app' },
        { user_id: 'new', email: 'b@x.co', joined_at: '2026-11-02T00:00:00.000Z', via: 'app' },
      ],
    }));
    expect(await service.ask('new', 'a@x.co', 'app')).toEqual({ status: 'in' });
    expect((await places.read()).map((p) => p.user_id)).toEqual(['old', 'new']);
  });
  it('forget removes only that person, by account id or sign-in email', async () => {
    const { service, places } = setup(null);
    await service.ask('u1', 'a@x.co', 'app');
    await service.ask('u2', 'b@x.co', 'app');
    await service.importMigrated(['c@x.co', 'd@x.co']);
    expect(await service.forget('u1', undefined)).toBe(1);
    // An imported record never linked to the account is found by email, any case.
    expect(await service.forget('u3', ' C@X.co ')).toBe(1);
    expect((await places.read()).map((p) => p.user_id ?? p.email)).toEqual(['u2', 'd@x.co']);
    expect(await service.isIn('u1', 'a@x.co')).toBe(false);
    expect(await service.forget('nobody', 'nobody@x.co')).toBe(0);
    // A person whose sign-in deletion failed can ask again.
    expect((await service.ask('u1', 'a@x.co', 'app')).status).toBe('joined');
  });
  it('asking again never takes a second place', async () => {
    const { service, places } = setup(1);
    await service.ask('u1', 'a@x.co', 'app');
    expect(await service.ask('u1', 'a@x.co', 'app')).toEqual({ status: 'in' });
    expect((await places.read()).length).toBe(1);
  });
  it('concurrent asks at the edge take exactly the last place', async () => {
    const { service, places } = setup(1);
    const results = await Promise.all([
      service.ask('u1', 'a@x.co', 'app'),
      service.ask('u2', 'b@x.co', 'app'),
      service.ask('u3', 'c@x.co', 'app'),
    ]);
    expect(results.filter((r) => r.status === 'joined')).toHaveLength(1);
    expect((await places.read()).length).toBe(1);
  });
  it('off means no limit; 0 means closed', async () => {
    const open = setup(null);
    for (let i = 0; i < 500; i += 1) await open.service.ask(`u${i}`, undefined, 'app');
    expect((await open.service.status()).full).toBe(false);
    const closed = setup(0);
    expect((await closed.service.ask('u1', 'a@x.co', 'app')).status).toBe('full');
  });
  it('lowering the limit mid-day applies to the next person; off lets them in', async () => {
    const t = setup(5);
    await t.service.ask('u1', undefined, 'app');
    await t.service.ask('u2', undefined, 'app');
    t.setLimit(1);
    expect((await t.service.ask('u3', undefined, 'app')).status).toBe('full');
    t.setLimit(null);
    expect((await t.service.ask('u3', undefined, 'app')).status).toBe('joined');
  });
  it('a new UTC day starts from zero; 23:59:59 opens at the next midnight', async () => {
    const t = setup(1, '2026-11-29T23:59:58.000Z');
    await t.service.ask('u1', undefined, 'app');
    t.setNow('2026-11-29T23:59:59.000Z');
    expect(await t.service.ask('u2', undefined, 'app')).toEqual({
      status: 'full',
      opensAt: '2026-11-30T00:00:00.000Z',
    });
    t.setNow('2026-11-30T00:00:00.000Z');
    expect((await t.service.ask('u2', undefined, 'app')).status).toBe('joined');
  });
  it('migrated people are in and never count toward a day', async () => {
    const t = setup(1);
    expect(await t.service.importMigrated(['Old@X.co', 'old@x.co', 'two@x.co'])).toEqual({
      added: 2,
      skipped: 0,
    });
    expect(await t.service.importMigrated(['old@x.co'])).toEqual({ added: 0, skipped: 0 });
    expect(await t.service.isIn('someone', 'OLD@x.co')).toBe(true);
    expect((await t.service.ask('u9', 'new@x.co', 'app')).status).toBe('joined');
  });
  it('a sign-in email that is not a valid address is not stored, so the place survives a reload', async () => {
    const t = setup(5);
    expect(await t.service.ask('u1', 'not an email', 'app')).toEqual({ status: 'joined' });
    const [record] = await t.places.read();
    expect(record).toMatchObject({ user_id: 'u1' });
    expect(record).not.toHaveProperty('email');
    expect(placeRecordSchema.safeParse(record).success).toBe(true);
    expect(await t.service.isIn('u1', 'not an email')).toBe(true);
  });
  it('an import skips addresses that are not emails and only counts them', async () => {
    const t = setup(5);
    expect(await t.service.importMigrated(['ok@x.co', 'bad address', 'also@bad'])).toEqual({
      added: 1,
      skipped: 2,
    });
    expect((await t.places.read()).map((r) => r.email)).toEqual(['ok@x.co']);
  });
  it('a migrated email gets its user id on the first ask, without counting', async () => {
    const t = setup(0);
    await t.service.importMigrated(['old@x.co']);
    expect(await t.service.ask('u1', 'old@x.co', 'app')).toEqual({ status: 'in' });
    const records = await t.places.read();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ user_id: 'u1', email: 'old@x.co', via: 'migrated' });
    expect(await t.service.isIn('u1', undefined)).toBe(true);
  });
  it('status says full without counts, and opensAt only when full', async () => {
    const t = setup(1);
    expect(await t.service.status()).toEqual({ full: false });
    await t.service.ask('u1', undefined, 'app');
    expect(await t.service.status()).toEqual({ full: true, opensAt: '2026-11-30T00:00:00.000Z' });
  });
  it('reviewer test logins are always in, even closed, and never take a place', async () => {
    const places = new MemoryCollection<PlaceRecord>();
    const service = createPlaceService({
      places,
      limit: { read: () => Promise.resolve(0) },
      alwaysIn: ['Reviewer@Example.com'],
    });
    expect(await service.isIn('r1', 'reviewer@example.com')).toBe(true);
    expect(await service.ask('r1', 'REVIEWER@example.com', 'app')).toEqual({ status: 'in' });
    expect(await places.read()).toHaveLength(0);
    expect(await service.isIn('x1', 'someone@example.com')).toBe(false);
  });
  it('nextUtcMidnight', () => {
    expect(nextUtcMidnight(new Date('2026-12-31T12:00:00Z'))).toBe('2027-01-01T00:00:00.000Z');
  });
});
