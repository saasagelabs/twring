import { access } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { toSafeError } from '../redact';

import type { SpeechModel } from './speech-detector';
import {
  SPEECH_CONTEXT_SAMPLES,
  SPEECH_STATE_SIZE,
  SPEECH_WINDOW_SAMPLES,
} from './speech-detector';

/**
 * Loads the Silero VAD model (ADR-015 speech gate) with onnxruntime-node, set up as LiveKit
 * agents-js plugins/silero does. Optional: without the package or the model file the gateway runs
 * as before (level-only voice pause), so this never throws.
 */

/** The slice of onnxruntime-node used here; it is loaded lazily so a broken binary only logs. */
interface OrtTensor {
  readonly data: unknown;
}
interface OrtSession {
  run(feeds: Record<string, OrtTensor>): Promise<Record<string, OrtTensor | undefined>>;
}
interface OrtModule {
  InferenceSession: {
    create(
      path: string,
      options: {
        intraOpNumThreads: number;
        interOpNumThreads: number;
        executionMode: 'sequential';
        executionProviders: string[];
      },
    ): Promise<OrtSession>;
  };
  Tensor: new (
    type: 'float32' | 'int64',
    data: Float32Array | BigInt64Array,
    dims: readonly number[],
  ) => OrtTensor;
}

const SAMPLE_RATE = 16_000;

/** dist/ (the build copies the model next to main.js), then the repo file (vitest runs src/). */
function defaultModelPaths(): string[] {
  return [
    fileURLToPath(new URL('./silero_vad.onnx', import.meta.url)),
    fileURLToPath(new URL('../../assets/silero_vad.onnx', import.meta.url)),
  ];
}

async function firstExisting(paths: string[]): Promise<string | undefined> {
  for (const path of paths) {
    try {
      await access(path);
      return path;
    } catch {
      // Try the next one.
    }
  }
  return undefined;
}

export async function loadSileroModel(
  options: {
    modelPath?: string;
    logger?: {
      info(fields: Record<string, unknown>, message?: string): void;
      warn(fields: Record<string, unknown>, message?: string): void;
    };
  } = {},
): Promise<SpeechModel | undefined> {
  const { logger } = options;
  const startedAt = performance.now();
  const unavailable = (reason: string, error?: unknown): undefined => {
    logger?.warn(
      {
        event: 'speech_model_unavailable',
        reason,
        ...(error !== undefined && { err: toSafeError(error) }),
      },
      'speech gate off: level only',
    );
    return undefined;
  };
  const path = await firstExisting(
    options.modelPath === undefined ? defaultModelPaths() : [options.modelPath],
  );
  if (path === undefined) return unavailable('model_missing');
  let ort: OrtModule;
  try {
    // A literal specifier, so the image build's check-dist-deps loads it on each architecture.
    ort = await import('onnxruntime-node');
  } catch (error) {
    return unavailable('runtime_missing', error);
  }
  let session: OrtSession;
  try {
    session = await ort.InferenceSession.create(path, {
      intraOpNumThreads: 1,
      interOpNumThreads: 1,
      executionMode: 'sequential',
      executionProviders: ['cpu'],
    });
  } catch (error) {
    return unavailable('load_failed', error);
  }
  const sampleRate = new ort.Tensor('int64', BigInt64Array.from([BigInt(SAMPLE_RATE)]), [1]);
  logger?.info({ event: 'speech_model_loaded', ms: Math.round(performance.now() - startedAt) });
  return {
    async run(input, state) {
      const out = await session.run({
        input: new ort.Tensor('float32', input, [
          1,
          SPEECH_CONTEXT_SAMPLES + SPEECH_WINDOW_SAMPLES,
        ]),
        state: new ort.Tensor('float32', state, [2, 1, SPEECH_STATE_SIZE / 2]),
        sr: sampleRate,
      });
      const probability = (out.output?.data as Float32Array | undefined)?.[0];
      const next = out.stateN?.data;
      if (probability === undefined || !(next instanceof Float32Array)) {
        throw new Error('silero output missing');
      }
      return { probability, state: next };
    },
  };
}
