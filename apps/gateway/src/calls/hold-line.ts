import type { SpeakerLanguage } from '@twring/contracts';

import { FrameAssembler } from '../audio/resample';
import type { TtsProvider, TtsSession } from '../voice/types';

import type { Scheduler } from './scheduler';

/** The line has this long to be made; the next hold may ask again. */
export const HOLD_LINE_MAKE_MS = 5_000;
/** Tries per language in one call. */
export const HOLD_LINE_TRIES = 2;
/** A longer line is not a short "Yes?": something went wrong, and it is not played. */
export const HOLD_LINE_MAX_FRAMES = 75;

const LINE_ID = 'hold_line';

/** About -44 dBFS: quieter than this at both ends is no part of the word. */
const SILENCE_PEAK = 200;

interface Made {
  tries: number;
  making: boolean;
  frames?: Int16Array[];
}

export interface HoldLineOptions {
  /** The call's voice, on a connection of its own: the call's one holds the waiting answer. */
  tts: (language: SpeakerLanguage) => TtsProvider;
  scheduler: Scheduler;
  /** Ends with the call. */
  signal: AbortSignal;
  onFailed: (reason: string) => void;
}

/**
 * The short line said in a loudspeaker hold ("Yes?", ADR-015), made once per call and language and
 * kept as sound. The pipeline speaks one thing at a time, and in a hold that is the answer that
 * may go on, so the line never goes through it.
 */
export class HoldLine {
  private readonly made = new Map<SpeakerLanguage, Made>();

  constructor(private readonly options: HoldLineOptions) {}

  /** Makes the line if it is not there yet. Never throws; a failure leaves the hold silent. */
  prepare(language: SpeakerLanguage, text: string): void {
    const made = this.made.get(language) ?? { tries: 0, making: false };
    this.made.set(language, made);
    if (this.options.signal.aborted || made.making || made.frames !== undefined) return;
    if (made.tries >= HOLD_LINE_TRIES) return;
    made.tries += 1;
    made.making = true;
    void this.make(language, text)
      .then((frames) => {
        made.frames = frames;
      })
      .catch((error: unknown) => {
        if (!this.options.signal.aborted)
          this.options.onFailed(error instanceof HoldLineError ? error.message : 'open_failed');
      })
      .finally(() => {
        made.making = false;
      });
  }

  frames(language: SpeakerLanguage): readonly Int16Array[] | undefined {
    return this.made.get(language)?.frames;
  }

  private async make(language: SpeakerLanguage, text: string): Promise<Int16Array[]> {
    const { scheduler, signal } = this.options;
    const own = new AbortController();
    const abort = () => own.abort();
    signal.addEventListener('abort', abort, { once: true });
    let session: TtsSession | undefined;
    let cancelTimer: (() => void) | undefined;
    try {
      const assembler = new FrameAssembler();
      const frames: Int16Array[] = [];
      let settle: { done: () => void; fail: (error: Error) => void } | undefined;
      const spoken = new Promise<void>((resolve, reject) => {
        settle = { done: resolve, fail: reject };
      });
      spoken.catch(() => undefined);
      own.signal.addEventListener('abort', () => settle?.fail(new HoldLineError('ended')), {
        once: true,
      });
      cancelTimer = scheduler.setTimeout(() => {
        settle?.fail(new HoldLineError('timeout'));
        own.abort();
      }, HOLD_LINE_MAKE_MS);
      const opening = this.options.tts(language).open((event) => {
        if (event.type === 'audio') {
          frames.push(...assembler.push(event.bytes));
          if (frames.length > HOLD_LINE_MAX_FRAMES) settle?.fail(new HoldLineError('too_long'));
        } else if (event.type === 'done') settle?.done();
        else settle?.fail(new HoldLineError(event.error.code));
      }, own.signal);
      // Opened after the time was up: closed as soon as it is there.
      opening.then(
        (late) => {
          if (own.signal.aborted) void late.close().catch(() => undefined);
        },
        () => undefined,
      );
      session = await Promise.race([opening, spoken.then(() => opening)]);
      session.speak(LINE_ID, text);
      session.flush(LINE_ID);
      await spoken;
      frames.push(...assembler.flush());
      const sound = withoutSilence(frames);
      if (sound.length === 0) throw new HoldLineError('no_audio');
      return sound;
    } finally {
      cancelTimer?.();
      signal.removeEventListener('abort', abort);
      own.abort(); // also closes a connection that opens only now
      void session?.close().catch(() => undefined);
    }
  }
}

class HoldLineError extends Error {}

/** A voice may put silence around a word: the line would come late, and its end would be a guess. */
function withoutSilence(frames: Int16Array[]): Int16Array[] {
  const heard = (frame: Int16Array) => frame.some((sample) => Math.abs(sample) >= SILENCE_PEAK);
  const first = frames.findIndex(heard);
  return first < 0 ? [] : frames.slice(first, frames.findLastIndex(heard) + 1);
}
