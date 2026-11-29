import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, it } from 'vitest';

import { JsonFileCollection } from '../store/collection';
import { bootstrapPlaces } from './legacy-import';
import { createPlaceService, placeRecordSchema } from './places';

let dir: string;
const log = { info: () => undefined, warn: () => undefined };
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'places-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function service() {
  const places = new JsonFileCollection(join(dir, 'places.json'), placeRecordSchema);
  return {
    places,
    service: createPlaceService({ places, limit: { read: () => Promise.resolve(0) } }),
  };
}

it('imports members, redemptions and the waitlist once, before anyone is gated', async () => {
  await writeFile(join(dir, 'members.json'), JSON.stringify({ emails: ['a@x.co'] }));
  await writeFile(
    join(dir, 'invite-redemptions.json'),
    JSON.stringify([{ hash: 'h'.repeat(64), email: 'b@x.co', at: '2026-11-01T00:00:00.000Z' }]),
  );
  await writeFile(
    join(dir, 'waitlist.json'),
    JSON.stringify([
      { email: 'c@x.co', created_at: '2026-11-01T00:00:00.000Z', source: 'landing' },
      { email: 'a@x.co', created_at: '2026-11-01T00:00:00.000Z', source: 'app' },
    ]),
  );
  const s = service();
  const options = {
    placesFile: join(dir, 'places.json'),
    dataDir: dir,
    betaMembersFile: join(dir, 'members.json'),
    service: s.service,
    log,
  };
  expect(await bootstrapPlaces(options)).toEqual({ imported: 3, skippedInvalid: 0 });
  expect(await s.service.isIn('any', 'b@x.co')).toBe(true);
  expect(await bootstrapPlaces(options)).toEqual({ skipped: true });
});

it('with no old files it creates an empty places file', async () => {
  const s = service();
  expect(
    await bootstrapPlaces({
      placesFile: join(dir, 'places.json'),
      dataDir: dir,
      service: s.service,
      log,
    }),
  ).toEqual({ imported: 0, skippedInvalid: 0 });
  await expect(access(join(dir, 'places.json'))).resolves.toBeUndefined();
});

it('refuses to start on a corrupt old file rather than lock people out', async () => {
  await writeFile(join(dir, 'invite-redemptions.json'), '{not json');
  const s = service();
  await expect(
    bootstrapPlaces({
      placesFile: join(dir, 'places.json'),
      dataDir: dir,
      service: s.service,
      log,
    }),
  ).rejects.toThrow();
});

it('refuses to start on a file of the wrong shape', async () => {
  await writeFile(join(dir, 'waitlist.json'), JSON.stringify({ not: 'a list' }));
  const s = service();
  await expect(
    bootstrapPlaces({
      placesFile: join(dir, 'places.json'),
      dataDir: dir,
      service: s.service,
      log,
    }),
  ).rejects.toThrow();
});

it('skips old addresses that are not emails, logs only the count, and keeps the rest', async () => {
  await writeFile(join(dir, 'members.json'), JSON.stringify({ emails: ['a@x.co', 'bad address'] }));
  const s = service();
  const infos: object[] = [];
  const result = await bootstrapPlaces({
    placesFile: join(dir, 'places.json'),
    dataDir: dir,
    betaMembersFile: join(dir, 'members.json'),
    service: s.service,
    log: { info: (o) => infos.push(o), warn: () => undefined },
  });
  expect(result).toEqual({ imported: 1, skippedInvalid: 1 });
  expect(JSON.stringify(infos)).not.toContain('bad address');
  expect(infos[0]).toMatchObject({ skipped: 1 });
  expect(await s.service.isIn('any', 'a@x.co')).toBe(true);
});
