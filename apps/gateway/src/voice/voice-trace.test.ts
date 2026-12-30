import { describe, expect, it } from 'vitest';

import { VoiceTrace } from './voice-trace';

describe('voice trace', () => {
  it('gives one line of numbers every 2 s, and the rest at the end', () => {
    const trace = new VoiceTrace();
    trace.agentFrame();
    trace.agentFrame();
    for (let i = 0; i < 99; i += 1)
      expect(trace.callerFrame({ peakDbfs: -40.4, speech: 0.5, output: 0 })).toBeUndefined();
    const line = trace.callerFrame({ peakDbfs: -Infinity, speech: undefined, output: 2 });
    expect(line?.peak.split(',')).toHaveLength(100);
    expect(line?.peak.endsWith('-40,-99')).toBe(true);
    expect(line?.speech.endsWith('50,')).toBe(true);
    expect(line?.agent).toBe(`2${'0'.repeat(99)}`);
    expect(line?.output).toBe(`${'0'.repeat(99)}2`);
    expect(trace.flush()).toBeUndefined();
    trace.callerFrame({ peakDbfs: -20, speech: 1, output: 1 });
    expect(trace.flush()).toEqual({ peak: '-20', speech: '100', agent: '0', output: '1' });
  });
});
