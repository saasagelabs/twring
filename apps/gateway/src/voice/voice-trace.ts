import { FRAME_MS } from '../audio/pcm';

/** One log line per this much call time. */
const TRACE_FRAMES = 2_000 / FRAME_MS;

/** What one 20 ms caller frame was: numbers only, never sound or words. */
export interface TraceFrame {
  /** Loudest sample, dBFS. */
  peakDbfs: number;
  /** The speech detector's probability, 0 to 1. */
  speech: number | undefined;
  /** 0 the agent plays or is silent, 1 it is ducked, 2 it is paused. */
  output: 0 | 1 | 2;
}

export interface TraceLine {
  peak: string;
  speech: string;
  /** Agent frames handed to the phone since the caller frame before, one digit each. */
  agent: string;
  output: string;
}

/**
 * VOICE_TRACE: the levels a loudspeaker call's echo bar works from, so a real call can be replayed
 * through the detector offline. It cannot be turned back into sound or words.
 */
export class VoiceTrace {
  private frames: (TraceFrame & { agent: number })[] = [];
  private agentFrames = 0;

  agentFrame(): void {
    this.agentFrames += 1;
  }

  /** Returns a full line every 2 s. */
  callerFrame(frame: TraceFrame): TraceLine | undefined {
    this.frames.push({ ...frame, agent: Math.min(9, this.agentFrames) });
    this.agentFrames = 0;
    return this.frames.length >= TRACE_FRAMES ? this.flush() : undefined;
  }

  /** What is left at the end of the call. */
  flush(): TraceLine | undefined {
    const frames = this.frames;
    if (frames.length === 0) return undefined;
    this.frames = [];
    return {
      peak: frames.map((f) => Math.max(-99, Math.round(f.peakDbfs))).join(','),
      speech: frames
        .map((f) => (f.speech === undefined ? '' : Math.round(f.speech * 100)))
        .join(','),
      agent: frames.map((f) => f.agent).join(''),
      output: frames.map((f) => f.output).join(''),
    };
  }
}
