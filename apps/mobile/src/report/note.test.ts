import { MAX_APP_FEEDBACK_CHARS } from '@twring/contracts';
import { describe, expect, it, vi } from 'vitest';

import { ApiError } from '../api/client';
import { sendFeedback } from '../feedback/send';
import { REPORT_COPY, reportNote } from './note';

const reply = { kind: 'reply', messageId: 'm1', agentId: 'a1', private: false } as const;

describe('report note', () => {
  it('quotes the reply with the ids and the note', () => {
    expect(reportNote({ ...reply, text: 'Bad words' }, ' rude ')).toBe(
      '[Report] reply m1 in chat a1: "Bad words" Note: rude',
    );
  });
  it("trims a long reply so the whole note fits, keeping the person's note", () => {
    const note = reportNote({ ...reply, text: 'x'.repeat(5000) }, 'n'.repeat(280));
    expect(note.length).toBeLessThanOrEqual(MAX_APP_FEEDBACK_CHARS);
    expect(note.endsWith(` Note: ${'n'.repeat(280)}`)).toBe(true);
    expect(note).toContain('…"');
  });
  it("never sends a private chat's text", () => {
    const note = reportNote({ ...reply, private: true, text: 'secret plan' }, '');
    expect(note).not.toContain('secret');
    expect(note).toContain('m1');
  });
  it('reports a call by its id', () => {
    expect(reportNote({ kind: 'call', callId: 'c9' }, 'it swore')).toBe(
      '[Report] call c9: Note: it swore',
    );
  });
  it('has no em dash in its copy', () => {
    expect(JSON.stringify(REPORT_COPY)).not.toContain('\u2014');
  });
  it('a rate limit shows the usual wait copy', async () => {
    const api = {
      sendAppFeedback: vi.fn().mockRejectedValue(new ApiError('http', 'rate_limited')),
    };
    const result = await sendFeedback(api, reportNote({ kind: 'call', callId: 'c9' }, ''));
    expect(result).toEqual({
      ok: false,
      kind: 'notice',
      message: 'Thanks! You can send more in a little while.',
    });
  });
});
