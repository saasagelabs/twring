import { describe, expect, it, vi } from 'vitest';

vi.mock('@/threads/presentation', () => import('../threads/presentation'));

import { messageBlocks, shownText } from '../threads/presentation';
import { blocksText, liveBlocks } from './live-blocks';
import { closeMarkdown, Reveal, UNSEEN } from './reveal';

const colors = { first: '#19D6F2', text: '#FFFFFF', link: '#19D6F2' };
/** What a finished message draws: the text of each block, as MessageText does. */
const finished = (text: string) =>
  messageBlocks(text).map((parts) => parts.map(shownText).join(''));
const settled = (text: string) => {
  const blocks = messageBlocks(text);
  const reveal = new Reveal(320);
  return liveBlocks(blocks, reveal.finish(blocksText(blocks)), colors);
};
const textOf = (blocks: ReturnType<typeof liveBlocks>) =>
  blocks.map((block) =>
    block.lines.map((line) => line.map((piece) => piece.text).join('')).join('\n'),
  );

const MESSAGES = {
  'text, code, text': 'Run:\n```bash\nls -la\npwd\n```\nDone, see [this](https://a.test/b).',
  'two code blocks': '```\none\n```\n```\ntwo\n```',
  'empty lines beside code': 'Run:\n\n```\nls\n```\n\nThen **stop**.\n\n- a\n- b',
  'Windows line ends': 'Run:\r\n```\r\nls\r\n```\r\nDone.\r\nBye.',
  'only code': '```\nls\n```',
};

describe('a reply being written', () => {
  it.each(Object.entries(MESSAGES))('ends exactly as the finished message: %s', (_name, text) => {
    const live = settled(text);
    expect(textOf(live)).toEqual(finished(text));
    expect(live.map((block) => block.code)).toEqual(
      messageBlocks(text).map((parts) => (parts[0]?.kind === 'code' ? parts[0].value : undefined)),
    );
    expect(live.flatMap((block) => block.lines.flat()).every((p) => p.color === undefined)).toBe(
      true,
    );
  });

  it.each(Object.entries(MESSAGES))('only ever adds, frame by frame: %s', (_name, text) => {
    const reveal = new Reveal(320);
    let before = '';
    let now = 0;
    for (let end = 7; end < text.length + 7; end += 7) {
      const blocks = messageBlocks(closeMarkdown(text.slice(0, end)));
      reveal.to(blocksText(blocks));
      for (let step = 0; step < 15; step += 1) {
        const seen = liveBlocks(blocks, reveal.step((now += 16)), colors)
          .map((block) =>
            block.lines
              .map((line) =>
                line
                  .filter((piece) => piece.color !== UNSEEN)
                  .map((piece) => piece.text)
                  .join(''),
              )
              .join('\n'),
          )
          .join('\n')
          .trimEnd();
        expect(seen.startsWith(before)).toBe(true);
        before = seen;
      }
    }
  });
});

describe('messageBlocks', () => {
  it('leaves no empty block or line at the edge of code', () => {
    expect(finished(MESSAGES['text, code, text'])).toEqual([
      'Run:',
      'ls -la\npwd',
      'Done, see this.',
    ]);
    expect(finished(MESSAGES['two code blocks'])).toEqual(['one', 'two']);
    expect(finished(MESSAGES['Windows line ends'])).toEqual(['Run:', 'ls', 'Done.\nBye.']);
  });
  it('keeps an empty line the agent meant', () => {
    expect(finished(MESSAGES['empty lines beside code'])[0]).toBe('Run:\n');
  });
});
