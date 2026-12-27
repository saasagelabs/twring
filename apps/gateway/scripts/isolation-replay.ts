/**
 * Runs voice isolation's safety net (ADR-067) offline over pairs of recordings, the caller's plain
 * audio (`<clip>.<kind>.raw.wav`) and the same audio isolated (`<clip>.<kind>.bvc.wav`), both
 * 16 kHz mono, once per route class, and prints what it did:
 *
 *   pnpm --filter @twring/gateway exec tsx scripts/isolation-replay.ts <dir>... [--emit-envelopes <file>]
 *
 * --emit-envelopes writes the levels (no audio) that isolation.replay.test.ts runs from.
 */
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SAMPLES_PER_FRAME, peakDbfs, rmsDbfs } from '../src/audio/pcm';
import {
  packEnvelope,
  replayEnvelope,
  type Envelope,
  type PackedEnvelope,
} from '../src/voice/isolation-replay';
import { loadSileroModel } from '../src/voice/silero-model';
import { createSpeechDetector, type SpeechModel } from '../src/voice/speech-detector';

const FRAME = 320;

function readWav(path: string): Int16Array {
  const wav = readFileSync(path);
  const data = wav.indexOf('data');
  if (wav.toString('ascii', 0, 4) !== 'RIFF' || wav.readUInt32LE(24) !== 16_000 || data < 0) {
    throw new Error(`${path}: expected a 16 kHz mono WAV`);
  }
  const bytes = wav.subarray(data + 8);
  return new Int16Array(new Uint8Array(bytes.subarray(0, bytes.length & ~1)).buffer);
}

const framesOf = (audio: Int16Array) =>
  Array.from({ length: Math.floor(audio.length / FRAME) }, (_, i) =>
    audio.subarray(i * FRAME, (i + 1) * FRAME),
  );

/** The model's probability after each frame, through the same detector calls use. */
async function speechOf(model: SpeechModel, frames: Int16Array[]): Promise<number[]> {
  let running = 0;
  const detector = createSpeechDetector({
    run: (input, state) => {
      running += 1;
      return model.run(input, state).finally(() => (running -= 1));
    },
  });
  const out: number[] = [];
  for (const frame of frames) {
    // The detector takes 48 kHz: hold each sample three times (its own low-pass removes the images).
    const at48k = new Int16Array(SAMPLES_PER_FRAME);
    frame.forEach((sample, i) => at48k.fill(sample, i * 3, i * 3 + 3));
    detector.push(at48k);
    do await new Promise((resolve) => setImmediate(resolve));
    while (running > 0);
    out.push(detector.probability() ?? 0);
  }
  detector.close();
  return out;
}

const args = process.argv.slice(2);
const emitAt = args.indexOf('--emit-envelopes');
const emitTo = emitAt === -1 ? undefined : args.splice(emitAt, 2)[1];
const model = await loadSileroModel();
if (args.length === 0 || model === undefined) {
  console.error('usage: isolation-replay.ts <dir>... [--emit-envelopes <file>]  (needs the model)');
  process.exit(2);
}

const packed: Record<string, PackedEnvelope> = {};
for (const dir of args) {
  for (const file of readdirSync(dir)
    .filter((name) => name.endsWith('.raw.wav'))
    .sort()) {
    const plain = framesOf(readWav(join(dir, file)));
    const clean = framesOf(readWav(join(dir, file.replace('.raw.wav', '.bvc.wav'))));
    const name = `${dir.split(/[\\/]/).filter(Boolean).at(-1)}/${file.replace('.raw.wav', '')}`;
    const clip: Envelope = {
      name,
      plainRms: plain.map(rmsDbfs),
      plainPeak: plain.map(peakDbfs),
      cleanRms: clean.map(rmsDbfs),
      speech: await speechOf(model, plain),
    };
    packed[name] = packEnvelope(clip);
    const agentSpeaking = name.endsWith('.echo');
    const speechAt = clip.speech.findIndex((p) => p >= 0.5) * 20;
    for (const route of ['earpiece', 'speaker'] as const) {
      const { events, summary } = replayEnvelope(clip, route, { agentSpeaking });
      const promoted = events.find((event) => event.type === 'promoted');
      const trips = events.flatMap((event) =>
        event.type === 'tripped'
          ? [`${event.reason}@${event.at}(swallowed ${event.swallowedMs}, lost ${event.lostMs})`]
          : event.type === 'locked'
            ? [`locked:${event.reason}@${event.at}`]
            : [],
      );
      console.log(
        [
          name.padEnd(18),
          route === 'earpiece' ? 'held' : 'open',
          `speech@${speechAt}`,
          promoted === undefined ? 'not promoted' : `promoted@${promoted.at}`,
          `near ${summary.isolation_near_frames_max}`,
          `fed ${summary.isolation_fed_s}s`,
          `bg ${summary.isolation_bg_speech_s}s`,
          `trips ${summary.isolation_trips}`,
          ...trips,
        ].join('  '),
      );
    }
  }
}
if (emitTo !== undefined) writeFileSync(emitTo, `${JSON.stringify(packed, null, 2)}\n`);
