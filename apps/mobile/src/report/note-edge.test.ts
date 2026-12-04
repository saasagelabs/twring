import { MAX_APP_FEEDBACK_CHARS } from '@twring/contracts';
import { describe, expect, it } from 'vitest';

import { reportNote } from './note';

const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe('reportNote edges', () => {
  it('never splits a surrogate pair in the trimmed reply text', () => {
    for (const id of ['m1', 'm12']) {
      const out = reportNote(
        { kind: 'reply', messageId: id, agentId: 'a1', text: '😀'.repeat(2000), private: false },
        '',
      );
      expect(out.length).toBeLessThanOrEqual(MAX_APP_FEEDBACK_CHARS);
      expect(out).not.toMatch(loneSurrogate);
    }
  });

  it("never splits a surrogate pair in the person's own note", () => {
    for (const note of ['😀'.repeat(200), `x${'😀'.repeat(200)}`]) {
      const out = reportNote({ kind: 'call', callId: 'c1' }, note);
      expect(out).not.toMatch(loneSurrogate);
    }
  });

  it('private chat sends no reply text even when the text is given', () => {
    const out = reportNote(
      { kind: 'reply', messageId: 'm', agentId: 'a', text: 'secret words', private: true },
      'bad',
    );
    expect(out).not.toContain('secret');
  });
});
