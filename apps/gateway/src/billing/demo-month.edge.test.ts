import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { JsonFileCollection, MemoryCollection, StoreCorruptError } from '../store/collection';

import { DemoMonth, demoMonthRowSchema, type DemoMonthRow } from './demo-month';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function fileRows(): Promise<{ file: string; rows: JsonFileCollection<DemoMonthRow> }> {
  const dir = await mkdtemp(join(tmpdir(), 'demo-month-'));
  dirs.push(dir);
  const file = join(dir, 'demo-month-usage.json');
  return { file, rows: new JsonFileCollection(file, demoMonthRowSchema) };
}

describe('DemoMonth edge cases', () => {
  it('eleven calls at once admit exactly ten (no lost update under the lock)', async () => {
    const { rows } = await fileRows();
    const demo = new DemoMonth(rows, () => new Date('2027-02-10T12:00:00Z'));
    const results = await Promise.all(Array.from({ length: 11 }, () => demo.admit('u')));
    expect(results.filter((r) => r.admitted)).toHaveLength(10);
    expect(await rows.read()).toEqual([{ user_id: 'u', month: '2027-02', calls: 10 }]);
  });

  it('a restart keeps the count (persisted to the file)', async () => {
    const { file, rows } = await fileRows();
    const now = () => new Date('2027-02-10T12:00:00Z');
    const first = new DemoMonth(rows, now);
    for (let i = 0; i < 10; i += 1) await first.admit('u');
    const restarted = new DemoMonth(new JsonFileCollection(file, demoMonthRowSchema), now);
    expect((await restarted.admit('u')).admitted).toBe(false);
  });

  it('a corrupt file throws a StoreCorruptError (routes admit and log) and is not overwritten', async () => {
    const { file, rows } = await fileRows();
    await writeFile(file, '{not json', 'utf8');
    const demo = new DemoMonth(rows, () => new Date('2027-02-10T12:00:00Z'));
    await expect(demo.admit('u')).rejects.toBeInstanceOf(StoreCorruptError);
    expect(await readFile(file, 'utf8')).toBe('{not json');
  });

  it('a negative or fractional count in the file is set aside, the rest still counts', async () => {
    const { file, rows } = await fileRows();
    await writeFile(
      file,
      JSON.stringify([
        { user_id: 'a', month: '2027-02', calls: -5 },
        { user_id: 'b', month: '2027-02', calls: 1.5 },
        { user_id: 'c', month: '2027-02', calls: 10 },
      ]),
      'utf8',
    );
    const demo = new DemoMonth(rows, () => new Date('2027-02-10T12:00:00Z'));
    expect((await demo.admit('a')).admitted).toBe(true);
    expect((await demo.admit('c')).admitted).toBe(false);
  });

  it('a refund for a month that has no row, or a pruned month, changes nothing', async () => {
    const rows = new MemoryCollection<DemoMonthRow>();
    const demo = new DemoMonth(rows, () => new Date('2027-02-10T12:00:00Z'));
    await demo.refund('u', '2027-02');
    await demo.refund('u', '2026-11');
    expect(await rows.read()).toEqual([]);
  });

  it('a refund only touches its own person and month', async () => {
    const rows = new MemoryCollection<DemoMonthRow>();
    const demo = new DemoMonth(rows, () => new Date('2027-02-10T12:00:00Z'));
    await demo.admit('a');
    await demo.admit('b');
    await demo.refund('a', '2027-02');
    expect(await rows.read()).toEqual([
      { user_id: 'a', month: '2027-02', calls: 0 },
      { user_id: 'b', month: '2027-02', calls: 1 },
    ]);
  });

  it('the year rolls over: December refuses with 1 January next year', async () => {
    const demo = new DemoMonth(
      new MemoryCollection<DemoMonthRow>(),
      () => new Date('2027-12-31T23:59:59.999Z'),
    );
    for (let i = 0; i < 10; i += 1) await demo.admit('u');
    expect(await demo.admit('u')).toEqual({
      admitted: false,
      resetsAt: new Date('2028-01-01T00:00:00Z'),
    });
  });

  it('January keeps December as last month (refund across the new year)', async () => {
    let now = new Date('2027-12-31T23:59:00Z');
    const rows = new MemoryCollection<DemoMonthRow>();
    const demo = new DemoMonth(rows, () => now);
    const first = await demo.admit('u');
    if (!first.admitted) throw new Error('expected admitted');
    now = new Date('2028-01-01T00:01:00Z');
    await demo.admit('u');
    await demo.refund('u', first.month);
    expect(await rows.read()).toEqual([
      { user_id: 'u', month: '2027-12', calls: 0 },
      { user_id: 'u', month: '2028-01', calls: 1 },
    ]);
  });

  it('a clock that steps back a month counts against the earlier month and keeps the later row', async () => {
    let now = new Date('2027-03-05T00:00:00Z');
    const rows = new MemoryCollection<DemoMonthRow>();
    const demo = new DemoMonth(rows, () => now);
    await demo.admit('u');
    now = new Date('2027-02-28T23:59:00Z');
    expect(await demo.admit('u')).toEqual({ admitted: true, month: '2027-02' });
    expect((await rows.read()).map((r) => r.month).sort()).toEqual(['2027-02', '2027-03']);
  });

  it('a limit of zero refuses the first call', async () => {
    const demo = new DemoMonth(
      new MemoryCollection<DemoMonthRow>(),
      () => new Date('2027-02-10T00:00:00Z'),
      0,
    );
    expect((await demo.admit('u')).admitted).toBe(false);
  });
});
