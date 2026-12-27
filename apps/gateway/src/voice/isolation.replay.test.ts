import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { replayEnvelope, unpackEnvelope, type PackedEnvelope } from './isolation-replay';

/**
 * Levels measured on synthetic voices sent through a real LiveKit room, plain and isolated
 * (2026-12-27; regenerate with scripts/isolation-replay.ts --emit-envelopes). Kinds: clean, noise,
 * talk (a second voice behind the caller); far, fartalk (the caller across an echoing room, whom
 * isolation removes); tvnear and echo are only checked for never losing audio.
 */
const packed = JSON.parse(
  readFileSync(new URL('./__fixtures__/isolation-envelopes.json', import.meta.url), 'utf8'),
) as Record<string, PackedEnvelope>;
const clips = Object.entries(packed).map(([name, envelope]) => unpackEnvelope(name, envelope));
const ofKind = (...kinds: string[]) =>
  clips.filter((clip) => kinds.includes(clip.name.split('.')[1] ?? '')).map((c) => [c.name, c]);
const ROUTES = ['earpiece', 'speaker'] as const;

describe('voice isolation on recorded levels', () => {
  it('has every kind of clip', () => {
    expect(ofKind('clean', 'noise', 'talk')).toHaveLength(25);
    expect(ofKind('far', 'fartalk')).toHaveLength(13);
  });

  it.each(ofKind('far', 'fartalk') as [string, (typeof clips)[number]][])(
    '%s: a caller isolation removes is never taken off plain audio',
    (_name, clip) => {
      for (const route of ROUTES) {
        const { events, summary } = replayEnvelope(clip, route);
        expect(events).toEqual([]);
        expect(summary.isolation_fed_s).toBe(0);
      }
    },
  );

  it.each(ofKind('clean', 'noise', 'talk') as [string, (typeof clips)[number]][])(
    '%s: a near caller is proven, and nothing is lost',
    (_name, clip) => {
      const held = replayEnvelope(clip, 'earpiece');
      expect(held.events.map((event) => event.type)).toEqual(['promoted']);
      const open = replayEnvelope(clip, 'speaker');
      expect(open.events[0]?.type).toBe('promoted');
      // On a loudspeaker the proof runs out; nothing else may go wrong.
      for (const event of open.events.slice(1)) {
        expect(event).toMatchObject({ type: 'tripped', reason: 'stale', lostMs: 0 });
      }
    },
  );

  it.each(ofKind('talk') as [string, (typeof clips)[number]][])(
    '%s: at the ear, the second voice is kept from STT',
    (_name, clip) => {
      expect(replayEnvelope(clip, 'earpiece').summary.isolation_bg_speech_s).toBeGreaterThan(0.5);
    },
  );

  it.each(ofKind('echo') as [string, (typeof clips)[number]][])(
    "%s: the agent's own echo proves nothing",
    (_name, clip) => {
      for (const route of ROUTES) {
        expect(replayEnvelope(clip, route, { agentSpeaking: true }).events).toEqual([]);
      }
    },
  );

  it('a caller talking over the agent can still be proven', () => {
    // The agent alone first, at a level the duck detector measures as its echo.
    const lead = <T>(value: T, rest: T[]) => [...Array<T>(100).fill(value), ...rest];
    const talk = ofKind('talk') as [string, (typeof clips)[number]][];
    const proven = talk.filter(([, clip]) => {
      const { events } = replayEnvelope(
        {
          name: clip.name,
          plainRms: lead(-52, clip.plainRms),
          plainPeak: lead(-42, clip.plainPeak),
          cleanRms: lead(-52, clip.cleanRms),
          speech: lead(0, clip.speech),
        },
        'speaker',
        { agentSpeaking: true },
      );
      return events[0]?.type === 'promoted';
    });
    // In the ninth the second voice before the caller is learned as echo: that call stays on plain.
    expect(proven.length).toBeGreaterThanOrEqual(talk.length - 1);
  });

  it.each(ofKind('tvnear', 'echo') as [string, (typeof clips)[number]][])(
    '%s: never loses held-back audio',
    (name, clip) => {
      for (const route of ROUTES) {
        const { summary } = replayEnvelope(clip, route, { agentSpeaking: name.endsWith('.echo') });
        expect(summary.isolation_lost_ms).toBe(0);
      }
    },
  );
});
