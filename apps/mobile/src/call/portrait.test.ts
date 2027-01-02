import { describe, expect, it } from 'vitest';

import {
  activeWave,
  callWords,
  linePitch,
  lineRoom,
  microphoneProblem,
  ringKey,
  wholeLines,
} from './portrait';
import { callLook } from './wave';

describe('ringKey', () => {
  it('maps each call state to its palette colour', () => {
    expect(ringKey(callLook('CONNECTING', false, false))).toBe('textTertiary');
    expect(ringKey(callLook('LISTENING', false, false))).toBe('listening');
    expect(ringKey(callLook('USER_SPEAKING', false, false))).toBe('userSpeaking');
    expect(ringKey(callLook('AGENT_WORKING', false, true))).toBe('working');
    expect(ringKey(callLook('AGENT_SPEAKING', false, false))).toBe('speaking');
    expect(ringKey(callLook('RECONNECTING', false, false))).toBe('reconnecting');
  });

  it('does not show the user speaking while muted', () => {
    expect(ringKey(callLook('USER_SPEAKING', true, false))).toBe('listening');
  });
});

describe('activeWave', () => {
  it('follows the speaker and lies flat otherwise', () => {
    expect(activeWave(callLook('AGENT_SPEAKING', false, false))).toEqual({
      who: 'agent',
      mode: 'live',
    });
    expect(activeWave(callLook('USER_SPEAKING', false, false))).toEqual({
      who: 'you',
      mode: 'live',
    });
    expect(activeWave(callLook('LISTENING', false, false))).toEqual({ who: 'none', mode: 'flat' });
    expect(activeWave(callLook('RECONNECTING', false, false))).toEqual({
      who: 'none',
      mode: 'frozen',
    });
  });
});

describe('callWords', () => {
  const caption = { turnIndex: 1, text: 'What time is it?', final: true };
  const reply = { turnId: 't1', text: 'It is ten.', final: false };
  it('shows the reply while there is one, otherwise what the caller said', () => {
    expect(callWords({ caption, reply })).toEqual({
      who: 'agent',
      id: 'reply:t1',
      text: 'It is ten.',
      final: false,
    });
    expect(callWords({ caption })).toEqual({
      who: 'you',
      id: 'you:1',
      text: 'What time is it?',
      final: true,
    });
    expect(callWords({})).toBeUndefined();
  });
  it('a line of Twring’s own is shown while it is the last thing said', () => {
    const line = { id: 'gen_1', text: 'One moment.' };
    const shown = {
      who: 'agent',
      id: 'line:gen_1',
      text: 'One moment.',
      final: true,
      ownLine: true,
    };
    expect(callWords({ caption, line })).toEqual(shown);
    expect(callWords({ caption, reply, line })).toEqual(shown);
  });
  it('an empty reply does not hide the question it answers', () => {
    expect(callWords({ caption, reply: { ...reply, text: ' ' } })?.who).toBe('you');
    expect(callWords({ caption: { ...caption, text: '' } })).toBeUndefined();
  });
});

describe('microphoneProblem', () => {
  it('speaks up only when no sound arrives and the caller is not muted', () => {
    const well = { muted: false, mutedSaid: false, fresh: true };
    expect(microphoneProblem(well)).toBeUndefined();
    expect(microphoneProblem({ ...well, fresh: false })).toBe('Waiting for audio…');
    expect(microphoneProblem({ muted: true, mutedSaid: true, fresh: false })).toBeUndefined();
  });
  it('says muted when the status line has something else to say', () => {
    expect(microphoneProblem({ muted: true, mutedSaid: false, fresh: false })).toBe(
      'You are muted',
    );
  });
});

it.each([
  [104, 26, 104],
  [103.6, 26, 104],
  [120, 27, 108],
  [90, 26, 78],
  [10, 26, 26],
  // Very large text on Android: a fifth line would fit, and is not shown.
  [208, 40, 160],
])('a room of %d with lines of %d shows %d: whole lines only', (room, line, shown) => {
  expect(wholeLines(room, line, 4)).toBe(shown);
});

describe('the frame around the words', () => {
  // Moto g86, text size 1.15: a line of 26 is drawn 76 pixels under the one before, not 84.
  const DENSITY = 2.8125;
  const PITCH = 76 / DENSITY;
  const lines = (count: number, first = PITCH) =>
    Array.from({ length: count }, (_, at) => ({
      y: at === 0 ? 0 : first + (at - 1) * PITCH,
      ascender: 59 / DENSITY + (at === 0 ? first - PITCH : 0),
    }));

  it('is a whole number of drawn lines, where the setting alone cut one', () => {
    const room = 4 * lineRoom(26, 1.15, DENSITY);
    expect((room * DENSITY) / 76).toBeGreaterThan(4.3);
    const pitch = linePitch(lines(3)) ?? 0;
    expect((wholeLines(room, pitch, 4) * DENSITY) / 76).toBeCloseTo(4);
  });

  it('is not misled by a first line that reports another height', () => {
    // Four lines of 82 pixels are the frame seen on the phone: a third of a fifth line showed.
    expect((linePitch(lines(2, 82 / DENSITY)) ?? 0) * DENSITY).toBeCloseTo(76);
  });

  it('learns nothing from a single line', () => {
    expect(linePitch(lines(1))).toBeUndefined();
    expect(linePitch([])).toBeUndefined();
  });

  it('keeps every line where Android rounds each one up to whole pixels', () => {
    for (const density of [1.5, 2, 2.625, 2.75, 2.8125, 3, 3.5])
      for (const fontScale of [0.85, 1, 1.15, 1.3, 1.5, 2])
        for (const most of [3, 4]) {
          const drawn = Math.ceil(26 * fontScale * density) / density;
          const room = most * lineRoom(26, fontScale, density);
          expect(wholeLines(room, drawn, most)).toBeCloseTo(most * drawn);
        }
  });
});
