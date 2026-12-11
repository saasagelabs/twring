import { describe, expect, it } from 'vitest';

import { finishedActions, finishedCallExit } from './finished-actions';

const base = { needsSettings: false, failed: false, retryable: false, demo: false, lost: false };
const labels = (input: typeof base) => finishedActions(input).map((a) => `${a.kind}:${a.label}`);

describe('call ended actions', () => {
  it('a lost call that cannot be retried only offers Done', () => {
    expect(labels({ ...base, failed: true, lost: true })).toEqual(['ghost:Done']);
  });

  it('a lost call offers Call again', () => {
    expect(finishedActions({ ...base, failed: true, retryable: true, lost: true })[0]).toEqual({
      kind: 'primary',
      label: 'Call again',
      does: 'retry',
    });
  });

  it('keeps the buttons for a normal call', () => {
    expect(labels(base)).toEqual(['primary:Call again', 'ghost:Done']);
    expect(labels({ ...base, failed: true, retryable: true })).toEqual([
      'primary:Try again',
      'ghost:Done',
    ]);
    expect(labels({ ...base, failed: true })).toEqual(['ghost:Done']);
    expect(labels({ ...base, failed: true, needsSettings: true })).toEqual([
      'primary:Open Settings',
      'ghost:Done',
    ]);
  });
  it('minutes used up leads to the plans', () => {
    expect(finishedActions({ ...base, failed: true, minutesUsedUp: true })).toEqual([
      { kind: 'primary', label: 'See plans', does: 'plans' },
      { kind: 'ghost', label: 'Done', does: 'close' },
    ]);
  });
  it('leads a finished demo to connecting your own agent', () => {
    expect(labels({ ...base, demo: true })).toEqual([
      'primary:Connect your own agent',
      'ghost:Done',
    ]);
  });
  it('offers Connect your own agent when the demo line refuses a call', () => {
    for (const retryable of [false, true]) {
      expect(
        labels({ ...base, failed: true, retryable, demoRefused: true } as typeof base),
      ).toEqual(['primary:Connect your own agent', 'ghost:Done']);
    }
  });
  it('demo refusal offers connect, not call again', () => {
    expect(labels({ ...base, demo: true, failed: true })).toEqual([
      'primary:Connect your own agent',
      'ghost:Done',
    ]);
  });
  it('still sends a demo with the microphone off to Settings first', () => {
    expect(labels({ ...base, demo: true, failed: true, needsSettings: true })).toEqual([
      'primary:Open Settings',
      'ghost:Done',
    ]);
  });
  it('never offers more than one primary button', () => {
    const flags = [true, false];
    for (const demo of flags)
      for (const failed of flags)
        for (const retryable of flags)
          for (const needsSettings of flags) {
            const primaries = finishedActions({
              demo,
              failed,
              retryable,
              needsSettings,
              lost: false,
            }).filter((a) => a.kind === 'primary');
            expect(primaries.length).toBeLessThanOrEqual(1);
          }
  });
});

describe('finishedCallExit', () => {
  it('a demo that connected ends first run: leave to Agents', () => {
    expect(finishedCallExit({ demo: true, connected: true })).toBe('agents');
  });
  it('a demo that never connected goes back one step', () => {
    expect(finishedCallExit({ demo: true, connected: false })).toBe('back');
  });
  it('any other call goes back', () => {
    expect(finishedCallExit({ demo: false, connected: true })).toBe('back');
  });
});
