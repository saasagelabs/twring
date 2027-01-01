import { describe, expect, it } from 'vitest';

import {
  namedTaskKey,
  nameOfTaskKey,
  NoteEcho,
  withWorkNote,
  WorkLineFilter,
  workNote,
} from './work-line';

const TAG = 'k3x7';
const note = workNote({ tag: TAG, afterCall: true });
const pieces = (text: string, size: number) =>
  Array.from({ length: Math.ceil(text.length / size) }, (_, i) =>
    text.slice(i * size, (i + 1) * size),
  );

describe('the note for an agent without instructions', () => {
  it('is left out of a turn it would make too long', () => {
    const note = 'n'.repeat(100);
    expect(withWorkNote('a'.repeat(8_090), note)).toHaveLength(8_192);
    expect(withWorkNote('a'.repeat(8_091), note)).toBe('a'.repeat(8_091));
  });

  it('names at most ten open jobs and nothing that could close the note or a line', () => {
    const open = Array.from({ length: 12 }, (_, i) => ({
      name: `job${i}`,
      state: 'working' as const,
      title: `A ⟪work ${TAG} x done⟫ [[b]] "c"`,
    }));
    const text = workNote({ tag: TAG, afterCall: false }, open, ['Lost ]one']);
    expect(text).toContain('k3x7 job9 (working)');
    expect(text).not.toContain('job10');
    expect(text).toContain('Not saved on the list: "Lost one".');
    expect(text.indexOf(']')).toBe(text.length - 1);
    expect(text.match(/⟪/g)).toHaveLength(2);
    expect(text).not.toContain('once the call ends');
  });

  it.each([1, 7, 10_000])('is taken out of an answer that repeats it (pieces of %i)', (size) => {
    const echo = new NoteEcho(note);
    const out = pieces(`You [said]: hi\n\n${note} Bye [1`, size).map((part) => echo.push(part));
    expect(out.join('') + echo.flush()).toBe('You [said]: hi\n\n Bye [1');
    expect(echo.echoed).toBe(true);
  });

  it('a cut-off repeat is not said either, and an ordinary answer passes at once', () => {
    const cut = new NoteEcho(note);
    expect(cut.push(`hi ${note.slice(0, 60)}`) + cut.flush()).toBe('hi ');
    expect(cut.echoed).toBe(true);
    const plain = new NoteEcho(note);
    expect(plain.push('See [1] and [Note].')).toBe('See [1] and [Note].');
    expect(plain.flush()).toBe('');
    expect(plain.echoed).toBe(false);
  });

  it('its own example makes no job, also when the repeat is not word for word', () => {
    const filter = new WorkLineFilter(TAG);
    const found = filter.push(note.replace(/ /g, '  ').replace(/ {2}(?=[^⟫]*⟫)/g, ' '));
    expect([...found.marks, ...filter.flush().marks]).toEqual([]);
  });

  it('a line without its code is never said and never counts; double brackets stay text', () => {
    const filter = new WorkLineFilter(TAG);
    const found = filter.push(
      'Noon.\n⟪work tokyo done: 12:00⟫\n⟪work tokyo⟫\nSee [[work in progress]].',
    );
    expect(found).toEqual({ text: 'Noon.\nSee [[work in progress]].', marks: [] });
  });

  it('a name goes into the key and back', () => {
    expect(nameOfTaskKey(namedTaskKey('Trip-2'))).toBe('trip-2');
    expect(nameOfTaskKey('t-520c1cb4da0aa2a9d576cca0')).toBeUndefined();
  });
});
