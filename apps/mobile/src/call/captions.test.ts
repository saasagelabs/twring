import { describe, expect, it } from 'vitest';

import { captionTail, continued, readableReply, withoutEmptyLines } from './captions';

describe('captionTail', () => {
  it('keeps short text as is', () => {
    expect(captionTail('Hello there', 600)).toBe('Hello there');
  });

  it('keeps the end of long text, starting on a word, with a leading ellipsis', () => {
    const text = `${'alpha '.repeat(200)}the end`;
    const tail = captionTail(text, 50);
    expect(tail.startsWith('…alpha')).toBe(true);
    expect(tail.endsWith('the end')).toBe(true);
    expect(tail.length).toBeLessThanOrEqual(51);
  });

  it('does not double an ellipsis the server already put on', () => {
    expect(captionTail(`…${'x'.repeat(20)} …tail`, 8)).toBe('…tail');
  });

  it('cuts mid-word when there is no space to cut at', () => {
    expect(captionTail('x'.repeat(30), 10)).toBe(`…${'x'.repeat(10)}`);
  });
});

describe('continued', () => {
  const words = Array.from({ length: 200 }, (_, index) => `word${index % 7} of ${index}`);
  /** As the server sends it: the last 400 characters, from a word on, after an ellipsis. */
  const sent = (said: string) =>
    said.length <= 400 ? said : `…${said.slice(said.indexOf(' ', said.length - 400) + 1)}`;

  it('puts a reply whose start is cut off back together', () => {
    let whole = '';
    for (let count = 1; count <= words.length; count += 1) {
      const said = words.slice(0, count).join(' ');
      whole = continued(whole, sent(said));
      expect(whole).toBe(said);
    }
  });

  it('goes on from a reply that was cut when it was first seen', () => {
    expect(continued('…and the sea is calm', '…the sea is calm today')).toBe(
      '…and the sea is calm today',
    );
  });

  it('changes nothing already there when the whole reply comes at the end', () => {
    const said = words.slice(0, 150).join(' ');
    const reply = words.join(' ');
    expect(continued(said, reply).startsWith(said)).toBe(true);
    // The screen was opened in the middle of the answer: it has only the end of what was said.
    const opened = continued(sent(said), sent(words.slice(0, 160).join(' ')));
    expect(opened.startsWith(sent(said))).toBe(true);
    const all = continued(opened, reply);
    expect(all.startsWith(opened)).toBe(true);
    expect(reply.endsWith(all.slice(1))).toBe(true);
    // A very long reply is itself sent without its start.
    expect(continued(opened, `…${reply.slice(200)}`)).toBe(all);
    expect(continued(said, `…${reply.slice(200)}`)).toBe(reply);
  });

  it('keeps its place when the caller cuts in and some of it was not heard', () => {
    const said = words.slice(0, 150).join(' ');
    const heard = words.slice(0, 140).join(' ');
    expect(continued(said, sent(heard))).toBe(heard);
    expect(continued(sent(said), sent(heard)).endsWith(heard.slice(-200))).toBe(true);
  });

  it('takes other words as they are', () => {
    expect(continued('The sea is calm', 'No. Stop.')).toBe('No. Stop.');
    expect(continued('The sea is calm', '…something else')).toBe('…something else');
    expect(continued('', '…')).toBe('…');
  });
});

describe('readableReply', () => {
  it('says nothing until the first sentence ends', () => {
    expect(readableReply('Sure, I can look', false)).toBe('');
  });

  it('gives the last finished sentence while words stream', () => {
    expect(readableReply('Sure. I checked the logs and', false)).toBe('Sure.');
    expect(readableReply('Sure. I checked the logs.', false)).toBe('I checked the logs.');
    expect(readableReply('Sure. I checked the logs. Then', false)).toBe('I checked the logs.');
    expect(readableReply('Really?! Wow', false)).toBe('Really?!');
    expect(readableReply('Hmm… okay', false)).toBe('Hmm…');
  });

  it('does not change while a sentence streams, so a screen reader reads it once', () => {
    const a = readableReply('Done. It took three', false);
    const b = readableReply('Done. It took three minutes and', false);
    expect(a).toBe(b);
  });

  it('ignores a decimal point and the clipped-start ellipsis', () => {
    expect(readableReply('It is 3.5 percent', false)).toBe('');
    expect(readableReply('…the build passed', false)).toBe('');
    // Clipped: the text before the only sentence end is the tail of a cut sentence.
    expect(readableReply('…the build passed. Next', false)).toBe('');
    expect(readableReply('…ing the file. The build passed. Next', false)).toBe('The build passed.');
  });

  it('gives the whole reply once it is final', () => {
    expect(readableReply(' All done, nothing failed ', true)).toBe('All done, nothing failed');
  });
});

describe('withoutEmptyLines', () => {
  it('starts a new paragraph on the next line, and grows without changing what was there', () => {
    const reply = '\n\nLess mysterious.\n\nSteam changed everything. \n \n- One\n- Two\n';
    expect(withoutEmptyLines(reply)).toBe(
      'Less mysterious.\nSteam changed everything.\n- One\n- Two',
    );
    let before = '';
    for (let end = 1; end <= reply.length; end += 1) {
      const now = withoutEmptyLines(reply.slice(0, end));
      expect(now.startsWith(before)).toBe(true);
      before = now;
    }
  });
});
