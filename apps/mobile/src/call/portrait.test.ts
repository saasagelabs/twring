import { describe, expect, it } from 'vitest';

import { activeWave, callWords, microphoneProblem, ringKey, wholeLines } from './portrait';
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
    const shown = { who: 'agent', id: 'line:gen_1', text: 'One moment.', final: true };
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
])('a room of %d with lines of %d shows %d: whole lines only', (room, line, shown) => {
  expect(wholeLines(room, line)).toBe(shown);
});
