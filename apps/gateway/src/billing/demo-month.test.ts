import { DEMO_CALLS_PER_MONTH } from '@twring/contracts';
import { describe, expect, it } from 'vitest';

import { MemoryCollection } from '../store/collection';

import { DemoMonth, demoMonthRowSchema, type DemoMonthRow } from './demo-month';

function setup(nowIso: string) {
  let now = new Date(nowIso);
  const rows = new MemoryCollection<DemoMonthRow>();
  const demo = new DemoMonth(rows, () => now);
  return {
    demo,
    rows,
    at: (iso: string) => {
      now = new Date(iso);
    },
  };
}

describe('DemoMonth', () => {
  it('allows 10 demo calls a month', () => {
    expect(DEMO_CALLS_PER_MONTH).toBe(10);
  });

  it('the 11th demo call in a UTC month is refused with the next month start', async () => {
    const { demo } = setup('2027-02-10T12:00:00Z');
    for (let i = 0; i < 10; i += 1) expect((await demo.admit('u')).admitted).toBe(true);
    expect(await demo.admit('u')).toEqual({
      admitted: false,
      resetsAt: new Date('2027-03-01T00:00:00Z'),
    });
  });

  it('counts reset on the 1st (UTC)', async () => {
    const { demo, at } = setup('2027-02-28T23:59:59Z');
    for (let i = 0; i < 10; i += 1) await demo.admit('u');
    expect((await demo.admit('u')).admitted).toBe(false);
    at('2027-03-01T00:00:00Z');
    expect(await demo.admit('u')).toEqual({ admitted: true, month: '2027-03' });
  });

  it('counts each person on their own', async () => {
    const { demo } = setup('2027-02-10T12:00:00Z');
    for (let i = 0; i < 10; i += 1) await demo.admit('a');
    expect((await demo.admit('a')).admitted).toBe(false);
    expect((await demo.admit('b')).admitted).toBe(true);
  });

  it('refund gives one call back to the month it was counted in, never below zero', async () => {
    const { demo, rows, at } = setup('2027-01-31T23:00:00Z');
    const first = await demo.admit('u');
    if (!first.admitted) throw new Error('expected admitted');
    expect(first.month).toBe('2027-01');
    at('2027-02-01T00:30:00Z');
    await demo.admit('u');
    await demo.refund('u', first.month);
    await demo.refund('u', first.month);
    expect(await rows.read()).toEqual([
      { user_id: 'u', month: '2027-01', calls: 0 },
      { user_id: 'u', month: '2027-02', calls: 1 },
    ]);
  });

  it('keeps only this month and last month in the file', async () => {
    const { demo, rows, at } = setup('2027-01-15T00:00:00Z');
    await demo.admit('u');
    at('2027-03-02T00:00:00Z');
    await demo.admit('u');
    expect((await rows.read()).map((r) => r.month)).toEqual(['2027-03']);
  });

  it('the row schema rejects a malformed month', () => {
    expect(demoMonthRowSchema.safeParse({ user_id: 'u', month: '2027-1', calls: 1 }).success).toBe(
      false,
    );
  });
});
