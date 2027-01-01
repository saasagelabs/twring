import type { ThreadMessage } from '@twring/contracts';
import { describe, expect, it } from 'vitest';

import { afterCallJobs, askAgainText, isFromTwring } from './after-call';
import { renderChatMarkdown } from './export-markdown';
import { messageActions } from './message-actions';
import { rowSecondLine } from './presentation';
import { searchRow } from './search-index';

const ONE = 'From Twring, after your call. Still to do:\n- Tell the time in London and in Tokyo';
const message = (extra: object = {}) =>
  ({
    id: 'msg_abcdefghij0123456789',
    agent_id: 'agt_abcdefghij0123456789',
    seq: 1,
    rev: 1,
    kind: 'user_text',
    auto: 'after_call',
    text: ONE,
    status: 'answered',
    client_id: '123e4567-e89b-42d3-a456-426614174000',
    created_at: '2027-01-01T17:26:27.000Z',
    updated_at: '2027-01-01T17:26:27.000Z',
    ...extra,
  }) as ThreadMessage;

describe('Twring’s message after a call', () => {
  it('is known by its mark, never by its words', () => {
    expect(isFromTwring(message())).toBe(true);
    expect(isFromTwring(message({ auto: undefined }))).toBe(false);
    expect(isFromTwring(message({ kind: 'agent_text' }))).toBe(false);
  });

  it('counts its jobs', () => {
    expect(afterCallJobs(ONE)).toBe('your job');
    expect(afterCallJobs(`${ONE}\n- Two\n- Three`)).toBe('your 3 jobs');
    const ten = Array.from({ length: 10 }, (_, i) => `- Job ${i}`).join('\n');
    expect(afterCallJobs(`From Twring:\n${ten}\nAnd 4 more on the work list.`)).toBe(
      'your 14 jobs',
    );
    // Words this app does not know still say something true.
    expect(afterCallJobs('Something else')).toBe('your job');
  });

  it('is asked for again in the person’s own words', () => {
    expect(askAgainText(ONE)).toBe('Please do this now:\n- Tell the time in London and in Tokyo');
  });

  it('is never shown as the person’s own', () => {
    expect(rowSecondLine(message())).toBe('Twring: start your job');
    expect(rowSecondLine(message({ status: 'working' }))).toBe('Working…');
    expect(searchRow(message())).toBeUndefined();
    const file = renderChatMarkdown([message()], { agentName: 'Hermes', exportedAt: new Date(0) });
    expect(file).toContain('Twring');
    expect(file).not.toMatch(/\bYou\b/);
  });

  it('offers only what makes sense for it', () => {
    const actions = (extra: object, stars = true) =>
      messageActions({ kind: 'message', message: message(extra), stars });
    expect(actions({})).toEqual(['copy', 'delete']);
    expect(actions({ status: 'working' })).toEqual(['copy']);
    expect(actions({ starred: true })).toEqual(['copy', 'unstar', 'delete']);
  });
});
