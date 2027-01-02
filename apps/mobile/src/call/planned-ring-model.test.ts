import type { PlannedRing, PlannedRingResponse } from '@twring/contracts';
import { describe, expect, it, vi } from 'vitest';

import type { RingSettings } from '../ring/protocol';

import { createPlannedRing, type PlannedRingApi } from './planned-ring-model';
import type { Timers } from './timers';

const planned: PlannedRing = {
  id: `plr_${'a'.repeat(20)}`,
  agent_id: 'a1',
  due_at: '2027-01-02T03:30:00.000Z',
  created_at: '2027-01-01T13:00:00.000Z',
};
const due = new Date(planned.due_at);
const nothing: PlannedRingResponse = { planned: null, can_plan: true };
const settings: RingSettings = {
  dnd: false,
  quiet_hours: { enabled: true, start: '22:00', end: '07:00', tz: 'UTC' },
};
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
function later<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

/** With `settleMs` it is the call ended screen, without it the agent's page. */
function setup(
  over: Partial<PlannedRingApi> = {},
  settle: { settleMs?: number } = { settleMs: 1000 },
) {
  const clock: { fire?: () => void } = {};
  const timers: Timers = {
    now: () => 0,
    setTimeout: (fn) => {
      clock.fire = fn;
      return () => delete clock.fire;
    },
  };
  const plannedRing = vi.fn<NonNullable<PlannedRingApi['plannedRing']>>(
    over.plannedRing ?? (() => Promise.resolve(nothing)),
  );
  const planRing = vi.fn<NonNullable<PlannedRingApi['planRing']>>(
    over.planRing ?? (() => Promise.resolve(planned)),
  );
  const api: PlannedRingApi = {
    cancelPlannedRing: () => Promise.resolve(),
    ringSettings: () => Promise.resolve(settings),
    ...over,
    plannedRing,
    planRing,
  };
  const model = createPlannedRing({ agentId: 'a1', api, timers, ...settle });
  return { plannedRing, planRing, model, clock };
}

describe('what the call ended screen shows', () => {
  it('offers, with the quiet hours, when the answer is there in time', async () => {
    const { model, clock } = setup();
    model.load();
    expect(model.getState().phase).toBe('loading');
    await flush();
    expect(model.getState()).toMatchObject({
      phase: 'ready',
      planned: null,
      quiet: settings.quiet_hours,
    });
    expect(clock.fire).toBeUndefined();
  });

  it('shows a booking made elsewhere, even when no more can be planned', async () => {
    const { model } = setup({ plannedRing: () => Promise.resolve({ planned, can_plan: false }) });
    model.load();
    await flush();
    expect(model.getState()).toMatchObject({ phase: 'ready', planned });
  });

  it.each([
    ['an older server', () => Promise.resolve(undefined)],
    ['an agent that cannot', () => Promise.resolve({ planned: null, can_plan: false })],
    ['a failed read', () => Promise.reject(new Error('down'))],
  ])('shows nothing for %s', async (_name, plannedRing) => {
    const { model } = setup({ plannedRing });
    model.load();
    await flush();
    expect(model.getState().phase).toBe('off');
  });

  it('shows nothing after a second, whatever comes later', async () => {
    const answer = later<PlannedRingResponse>();
    const plannedRing = vi.fn(() => answer.promise);
    const { model, clock } = setup({ plannedRing });
    model.load();
    clock.fire?.();
    expect(model.getState().phase).toBe('off');
    answer.resolve(nothing);
    await flush();
    model.load();
    await flush();
    expect(model.getState().phase).toBe('off');
    expect(plannedRing).toHaveBeenCalledTimes(1);
  });

  it('leaving stops the read and its second; coming back starts both again', async () => {
    const { model, clock } = setup();
    model.load()();
    expect(clock.fire).toBeUndefined();
    await flush();
    expect(model.getState().phase).toBe('loading');
    model.load();
    await flush();
    expect(model.getState().phase).toBe('ready');
  });

  it('works without the quiet hours: the server still checks them', async () => {
    const { model } = setup({ ringSettings: () => Promise.reject(new Error('down')) });
    model.load();
    await flush();
    expect(model.getState()).toMatchObject({ phase: 'ready', quiet: null });
  });
});

describe('booking', () => {
  const ready = async (over: Partial<PlannedRingApi> = {}) => {
    const made = setup(over);
    made.model.load();
    await flush();
    return made;
  };

  it('books once for a double tap', async () => {
    const { model, planRing } = await ready();
    const [first, second] = await Promise.all([model.plan(due), model.plan(due)]);
    expect([first, second]).toEqual([true, false]);
    expect(planRing).toHaveBeenCalledTimes(1);
    expect(planRing).toHaveBeenCalledWith('a1', due);
    expect(model.getState()).toMatchObject({ planned, busy: false });
  });

  it('keeps the offer after an error, and a retry books the same time', async () => {
    const error = new Error('down');
    const planRing = vi.fn().mockRejectedValueOnce(error).mockResolvedValue(planned);
    const { model } = await ready({ planRing });
    expect(await model.plan(due)).toBe(false);
    expect(model.getState()).toMatchObject({ phase: 'ready', planned: null, busy: false, error });
    expect(await model.retry()).toBe(true);
    expect(planRing.mock.calls).toEqual([
      ['a1', due],
      ['a1', due],
    ]);
    expect(model.getState()).toMatchObject({ planned });
    expect(model.getState().error).toBeUndefined();
  });

  it('leaving while it saves does not undo it, and a read of before cannot hide it', async () => {
    const saving = later<PlannedRing>();
    const reading = later<PlannedRingResponse>();
    const { model, plannedRing } = await ready({ planRing: () => saving.promise });
    plannedRing.mockReturnValueOnce(reading.promise);
    const leave = model.load();
    const booked = model.plan(due);
    leave();
    // Back again while it still saves: no read that could race it.
    model.load();
    expect(plannedRing).toHaveBeenCalledTimes(2);
    reading.resolve(nothing);
    saving.resolve(planned);
    expect(await booked).toBe(true);
    await flush();
    expect(model.getState()).toMatchObject({ planned });
  });

  it('cancels, and a failed cancel keeps the booking', async () => {
    const cancelPlannedRing = vi
      .fn()
      .mockRejectedValueOnce(new Error('down'))
      .mockResolvedValue(undefined);
    const { model } = await ready({ cancelPlannedRing });
    await model.plan(due);
    expect(await model.cancel()).toBe(false);
    expect(model.getState().planned).toEqual(planned);
    expect(await model.retry()).toBe(true);
    expect(model.getState()).toMatchObject({ phase: 'ready', planned: null });
  });

  it('a later failed read keeps what is shown', async () => {
    const { model, plannedRing } = await ready();
    await model.plan(due);
    plannedRing.mockRejectedValueOnce(new Error('down'));
    model.load();
    await flush();
    expect(model.getState()).toMatchObject({ phase: 'ready', planned });
  });
});

describe("on the agent's page", () => {
  it('follows what is planned each time it comes back into view', async () => {
    const { model, plannedRing } = setup({}, {});
    plannedRing.mockRejectedValueOnce(new Error('down'));
    model.load();
    await flush();
    expect(model.getState().phase).toBe('off');
    plannedRing.mockResolvedValueOnce({ planned, can_plan: true });
    model.load();
    await flush();
    expect(model.getState()).toMatchObject({ phase: 'ready', planned });
    model.load();
    await flush();
    expect(model.getState().planned).toBeNull();
  });
});
