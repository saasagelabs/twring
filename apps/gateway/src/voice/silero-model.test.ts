import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { recordingLogger } from '../calls/testing';
import { loadSileroModel } from './silero-model';

const modelPath = fileURLToPath(new URL('../../assets/silero_vad.onnx', import.meta.url));
const modelAvailable = existsSync(modelPath);

describe('loadSileroModel', () => {
  it('returns undefined and logs why when the model file is missing', async () => {
    const logger = recordingLogger();
    const model = await loadSileroModel({ modelPath: 'no/such/silero_vad.onnx', logger });
    expect(model).toBeUndefined();
    expect(
      logger.events.find((e) => e.fields.event === 'speech_model_unavailable')?.fields,
    ).toMatchObject({
      reason: 'model_missing',
    });
  });

  it.skipIf(!modelAvailable)(
    'loads the shipped model and scores silence and noise as not speech',
    async () => {
      const logger = recordingLogger();
      const model = await loadSileroModel({ logger });
      expect(model).toBeDefined();
      expect(logger.names()).toContain('speech_model_loaded');
      let state: Float32Array = new Float32Array(256);
      const silence = await model!.run(new Float32Array(576), state);
      expect(silence.probability).toBeLessThan(0.2);
      expect(silence.state).toHaveLength(256);
      // Taps and bumps (owner call 2026-12-06): short near-full-scale clicks are not speech.
      let seed = 7;
      const noise = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
      let max = 0;
      for (let w = 0; w < 30; w += 1) {
        const input = new Float32Array(576).map((_, i) => (i % 160 < 8 ? noise() * 0.9 : 0));
        const out = await model!.run(input, state);
        state = out.state;
        max = Math.max(max, out.probability);
      }
      expect(max).toBeLessThan(0.5);
    },
  );
});
