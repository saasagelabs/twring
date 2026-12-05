import { Downsampler48To16 } from '../audio/resample';

/**
 * Speech gate for the voice pause (ADR-015): a Silero VAD speech probability per 32 ms of caller
 * audio. Inference follows LiveKit agents-js plugins/silero (onnx_model.ts) exactly: 16 kHz,
 * 512-sample windows, each fed with the previous window's last 64 samples as context, and the
 * model's recurrent state carried from one window to the next.
 */

/** Samples per window at 16 kHz (32 ms). */
export const SPEECH_WINDOW_SAMPLES = 512;
/** Samples of the previous window prepended to each input. */
export const SPEECH_CONTEXT_SAMPLES = 64;
/** The model's recurrent state: float32 [2, 1, 128]. */
export const SPEECH_STATE_SIZE = 2 * 1 * 128;
/** Windows waiting past this are dropped, oldest first, so the gate stays real time. */
const DEFAULT_MAX_PENDING = 4;

/** One loaded model, shared by every call; each call's state lives in its detector. */
export interface SpeechModel {
  /** `input` is context + window (576 samples in [-1, 1]); `state` is 256 floats. */
  run(
    input: Float32Array,
    state: Float32Array,
  ): Promise<{ probability: number; state: Float32Array }>;
}

export interface SpeechDetector {
  /** One caller frame, 48 kHz mono. */
  push(samples48k: Int16Array): void;
  /** The latest speech probability; undefined before the first result or after a failure. */
  probability(): number | undefined;
  close(): void;
}

export function createSpeechDetector(
  model: SpeechModel,
  options: { onError?: (error: unknown) => void; maxPending?: number } = {},
): SpeechDetector {
  const maxPending = options.maxPending ?? DEFAULT_MAX_PENDING;
  const downsampler = new Downsampler48To16();
  const pending: Float32Array[] = [];
  let carry: Float32Array = new Float32Array(0);
  let context: Float32Array = new Float32Array(SPEECH_CONTEXT_SAMPLES);
  let state: Float32Array = new Float32Array(SPEECH_STATE_SIZE);
  let latest: number | undefined;
  let running = false;
  let failed = false;
  let closed = false;

  // Strictly one window at a time: the state of one run is the input of the next.
  const pump = (): void => {
    if (running || failed || closed) return;
    const window = pending.shift();
    if (window === undefined) return;
    const input = new Float32Array(SPEECH_CONTEXT_SAMPLES + SPEECH_WINDOW_SAMPLES);
    input.set(context);
    input.set(window, SPEECH_CONTEXT_SAMPLES);
    context = window.slice(SPEECH_WINDOW_SAMPLES - SPEECH_CONTEXT_SAMPLES);
    running = true;
    // A model that throws synchronously must fail this detector, never the caller's frame handler.
    new Promise<{ probability: number; state: Float32Array }>((resolve) => {
      resolve(model.run(input, state));
    }).then(
      (result) => {
        running = false;
        if (closed || failed) return;
        state = result.state;
        latest = result.probability;
        pump();
      },
      (error: unknown) => {
        running = false;
        if (closed || failed) return;
        // A broken model stays broken: the call falls back to the level-only rule.
        failed = true;
        pending.length = 0;
        options.onError?.(error);
      },
    );
  };

  return {
    push(samples48k) {
      if (closed || failed) return;
      const samples16k = downsampler.process(samples48k);
      const buffer = new Float32Array(carry.length + samples16k.length);
      buffer.set(carry);
      for (let i = 0; i < samples16k.length; i += 1) {
        buffer[carry.length + i] = samples16k[i]! / 32768;
      }
      let offset = 0;
      while (buffer.length - offset >= SPEECH_WINDOW_SAMPLES) {
        pending.push(buffer.slice(offset, offset + SPEECH_WINDOW_SAMPLES));
        offset += SPEECH_WINDOW_SAMPLES;
      }
      carry = buffer.slice(offset);
      while (pending.length > maxPending) pending.shift();
      pump();
    },
    probability() {
      return failed ? undefined : latest;
    },
    close() {
      closed = true;
      pending.length = 0;
    },
  };
}
