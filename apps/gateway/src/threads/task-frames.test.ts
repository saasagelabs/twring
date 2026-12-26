import { describe, expect, it } from 'vitest';

import { ManualScheduler } from '../calls/testing';
import { TASK_FRAME_GAP_MS, TaskFrames } from './task-frames';

const A = `agt_${'a'.repeat(20)}`;
const B = `agt_${'b'.repeat(20)}`;
function setup() {
  const scheduler = new ManualScheduler();
  const sent: string[] = [];
  const frames = new TaskFrames((userId, frame) => {
    if (frame.type === 'tasks.changed') sent.push(`${userId}:${frame.agent_id.slice(4, 5)}`);
  }, scheduler);
  return { scheduler, sent, frames };
}

describe('TaskFrames', () => {
  it('sends the first change at once and the rest as one at the end of the gap', () => {
    const { scheduler, sent, frames } = setup();
    for (let i = 0; i < 5; i++) frames.changed('u1', A);
    expect(sent).toEqual(['u1:a']);
    scheduler.advance(TASK_FRAME_GAP_MS - 1);
    expect(sent).toHaveLength(1);
    scheduler.advance(1);
    expect(sent).toHaveLength(2);
    // The trailing frame opens a gap of its own.
    frames.changed('u1', A);
    expect(sent).toHaveLength(2);
    scheduler.advance(TASK_FRAME_GAP_MS);
    expect(sent).toHaveLength(3);
  });

  it('sends nothing more after a single change, and leaves no timer', () => {
    const { scheduler, sent, frames } = setup();
    frames.changed('u1', A);
    scheduler.advance(TASK_FRAME_GAP_MS);
    expect(sent).toHaveLength(1);
    expect(scheduler.pending).toBe(0);
    frames.changed('u1', A);
    expect(sent).toHaveLength(2);
  });

  it('counts each person and agent apart', () => {
    const { sent, frames } = setup();
    frames.changed('u1', A);
    frames.changed('u1', B);
    frames.changed('u2', A);
    expect(sent).toEqual(['u1:a', 'u1:b', 'u2:a']);
  });

  it('drops what is still to come for an agent, a person, or everyone', () => {
    const { scheduler, sent, frames } = setup();
    for (const [user, agent] of [
      ['u1', A],
      ['u1', B],
      ['u2', A],
      ['u3', A],
    ] as const) {
      frames.changed(user, agent);
      frames.changed(user, agent);
    }
    frames.clear('u1', A);
    expect(scheduler.pending).toBe(3);
    frames.clear('u2');
    expect(scheduler.pending).toBe(2);
    frames.clear();
    expect(scheduler.pending).toBe(0);
    scheduler.advance(TASK_FRAME_GAP_MS);
    expect(sent).toHaveLength(4);
  });
});
