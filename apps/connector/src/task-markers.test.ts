import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, onTestFinished } from 'vitest';

import { MAX_HELD_CHARS, WorkLineFilter, type WorkMark } from '@twring/contracts';
import { workTag } from './task-markers';

const TAG = 'k3x7';

/** What a whole turn becomes when its text arrives in these pieces. */
function run(pieces: string[], tag: string | null = TAG) {
  const filter = new WorkLineFilter(tag ?? undefined);
  let text = '';
  const marks: WorkMark[] = [];
  for (const out of [...pieces.map((piece) => filter.push(piece)), filter.flush()]) {
    text += out.text;
    marks.push(...out.marks);
  }
  return { text, marks };
}

/** The same answer however the text is split: whole, at every position, and one by one. */
function same(input: string, tag: string | null = TAG) {
  const whole = run([input], tag);
  for (let i = 1; i < input.length; i++)
    expect(run([input.slice(0, i), input.slice(i)], tag), `split at ${i}`).toEqual(whole);
  expect(run(input.split(''), tag)).toEqual(whole);
  return whole;
}

const docs: WorkMark = { name: 'docs', state: 'working', text: 'Update the docs' };

describe('the tag', () => {
  const folder = () => {
    const dir = mkdtempSync(join(tmpdir(), 'twring-tag-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  };

  it('is four plain characters, and stays the same for this computer', () => {
    const dir = join(folder(), 'new');
    const tag = workTag(dir);
    expect(tag).toMatch(/^[a-z2-7]{4}$/);
    expect(workTag(dir)).toBe(tag);
    expect(readFileSync(join(dir, 'work-tag'), 'utf8')).toBe(`${tag}\n`);
  });

  it('is made again when the file is damaged', () => {
    const dir = folder();
    writeFileSync(join(dir, 'work-tag'), 'not a tag');
    const tag = workTag(dir);
    expect(tag).toMatch(/^[a-z2-7]{4}$/);
    expect(workTag(dir)).toBe(tag);
  });

  it('works for this run when it cannot be saved', () => {
    const file = join(folder(), 'a-file');
    writeFileSync(file, '');
    expect(workTag(file)).toMatch(/^[a-z2-7]{4}$/);
  });
});

describe('work lines that count', () => {
  it.each([
    ['⟪work k3x7 docs working: Update the docs⟫'],
    ['[[work k3x7 docs working: Update the docs]]'],
    ['⟪WORK k3x7 docs Working:Update the docs⟫'],
  ])('%s is taken out, wherever the text was split', (line) => {
    expect(same(`On it.\n${line}\nStarting now.`)).toEqual({
      text: 'On it.\nStarting now.',
      marks: [docs],
    });
    expect(same(line)).toEqual({ text: '', marks: [docs] });
    expect(same(`On it.\r\n${line}\r\nStarting now.`)).toEqual({
      text: 'On it.\r\nStarting now.',
      marks: [docs],
    });
  });

  it('reads every state, and a note that is empty', () => {
    for (const state of ['working', 'needs_you', 'done', 'stopped'] as const)
      expect(same(`⟪work k3x7 a.b_c-1 ${state}: x⟫`).marks).toEqual([
        { name: 'a.b_c-1', state, text: 'x' },
      ]);
    expect(same('⟪work k3x7 docs done:⟫').marks).toEqual([
      { name: 'docs', state: 'done', text: '' },
    ]);
    expect(same('⟪work k3x7 docs done⟫').marks).toEqual([
      { name: 'docs', state: 'done', text: '' },
    ]);
  });

  it('leaves no double empty line where it stood', () => {
    expect(same('On it.\n\n⟪work k3x7 docs working: Update the docs⟫\n\nStarting.').text).toBe(
      'On it.\n\nStarting.',
    );
    expect(same('⟪work k3x7 docs working: Update the docs⟫\n\n  Starting.').text).toBe(
      '  Starting.',
    );
  });

  it('takes at most five a turn and still removes the rest', () => {
    const lines = ['a', 'b', 'c', 'd', 'e', 'f'].map(
      (name) => `⟪work k3x7 ${name} working: do ${name}⟫`,
    );
    const out = same(`Sure.\n${lines.join('\n')}\nDone.`);
    expect(out.text).toBe('Sure.\nDone.');
    expect(out.marks.map((mark) => mark.name)).toEqual(['a', 'b', 'c', 'd', 'e']);
    // Also when a tool ran in between.
    const filter = new WorkLineFilter(TAG);
    const names = lines.flatMap((line) =>
      [filter.push(line), filter.flush()].flatMap((found) => found.marks.map((mark) => mark.name)),
    );
    expect(names).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('keeps both jobs when one line holds two and nothing else', () => {
    const out = same('⟪work k3x7 a working: one⟫ ⟪work k3x7 b working: two⟫\nOk.');
    expect(out).toEqual({
      text: 'Ok.',
      marks: [
        { name: 'a', state: 'working', text: 'one' },
        { name: 'b', state: 'working', text: 'two' },
      ],
    });
  });

  it.each([
    ['Bye.\n⟪work k3x7 docs working: Update the docs⟫⟪hangup⟫'],
    ['Bye.\n⟪work k3x7 docs working: Update the docs⟫ [[hangup]]'],
    ['Bye.\n⟪hangup⟫ ⟪work k3x7 docs working: Update the docs⟫'],
  ])('counts on one line with the hang-up marker: %s', (input) => {
    const { text, marks } = same(input);
    expect(marks).toEqual([docs]);
    expect(text).toMatch(/^Bye\.\n\s*(⟪hangup⟫|\[\[hangup\]\])\s*$/);
  });

  it('stands beside the hang-up marker', () => {
    expect(same('Bye.\n⟪work k3x7 docs working: Update the docs⟫\n⟪hangup⟫')).toEqual({
      text: 'Bye.\n⟪hangup⟫',
      marks: [docs],
    });
  });
});

describe('a job among other words', () => {
  it.each([
    ['Ok. ⟪work k3x7 docs working: Update the docs⟫\nBye.', 'Ok. \nBye.'],
    ['⟪work k3x7 docs working: Update the docs⟫ I will start.', ' I will start.'],
  ])('is saved as well: %s', (input, text) => {
    expect(same(input)).toEqual({ text, marks: [docs] });
  });
});

describe('work lines that are only taken out', () => {
  it.each([
    ['a wrong tag', 'Ok.\n⟪work zzzz docs working: x⟫\nBye.', 'Ok.\nBye.'],
    ['a code block', '```\n⟪work k3x7 docs working: x⟫\n```\nBye.', '```\n```\nBye.'],
    ['a code block with tildes', '~~~\n```\n⟪work k3x7 docs done: x⟫\n~~~\n', '~~~\n```\n~~~\n'],
    ['our tag, badly written', '⟪work k3x7 docs finished x⟫\nBye.', 'Bye.'],
    ['no closing bracket on its line', '⟪work k3x7 docs working: x\nBye.', 'Bye.'],
  ])('%s', (_what, input, text) => {
    expect(same(input)).toEqual({ text, marks: [] });
  });

  it('counts again after a code block has closed', () => {
    expect(same('```js\na[[0]]\n```\n⟪work k3x7 docs working: Update the docs⟫').marks).toEqual([
      docs,
    ]);
  });

  it('every one of them, when there is no tag', () => {
    expect(same('A\n⟪work k3x7 docs working: x⟫\nB', null)).toEqual({
      text: 'A\nB',
      marks: [],
    });
  });

  it('one that never ended', () => {
    expect(same('Ok.\n⟪work k3x7 docs working: Update th')).toEqual({ text: 'Ok.\n', marks: [] });
    expect(same('Ok.\n[[work k3x7 do')).toEqual({ text: 'Ok.\n', marks: [] });
  });
});

describe('ordinary text', () => {
  it.each([
    'Bye! ⟪hangup⟫',
    'Bye! [[hangup]]',
    'See [[wiki]] and [[work in progress]] and [[work on the docs]].',
    'A [link](https://example.com), a[0] and [[1, 2], [3]].\n\n\nEnd [',
    '⟪workshop⟫ ⟪work⟫ [[work]] [[workflow a b done: x]]',
    'The end of a cut off [[wo',
    `⟪work zzzz docs working: ${'x'.repeat(MAX_HELD_CHARS)}⟫ after`,
  ])('%s passes unchanged', (input) => {
    expect(same(input)).toEqual({ text: input, marks: [] });
  });

  it('is never held back without a start character', () => {
    const filter = new WorkLineFilter(TAG);
    expect(filter.push('Hello the').text).toBe('Hello the');
    expect(filter.push('re. ').text).toBe('re. ');
    expect(filter.push('a [').text).toBe('a ');
    expect(filter.push('l').text).toBe('[l');
    expect(filter.push('⟪h').text).toBe('⟪h');
  });

  it('is released once it is too long to be a work line', () => {
    const filter = new WorkLineFilter(TAG);
    const long = `⟪work zzzz docs working: ${'x'.repeat(MAX_HELD_CHARS)}`;
    expect(filter.push(long.slice(0, MAX_HELD_CHARS - 1)).text).toBe('');
    expect(filter.push('x').text).toHaveLength(MAX_HELD_CHARS);
  });
});

it('a finished line need not wait for its line end', () => {
  const filter = new WorkLineFilter(TAG);
  expect(filter.push('⟪work k3x7 docs working: Update the docs⟫').marks).toEqual([docs]);
  expect(filter.push('\nOk.')).toEqual({ text: 'Ok.', marks: [] });
  expect(filter.flush()).toEqual({ text: '', marks: [] });
});
