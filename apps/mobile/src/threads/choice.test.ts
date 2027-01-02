import type { ThreadMessage } from '@twring/contracts';
import { describe, expect, it } from 'vitest';

import {
  CHOICE_CLOSED,
  CHOICE_EXPIRED,
  choiceOutcome,
  matchingCommands,
  type ChoiceMessage,
} from './choice';
import { renderChatMarkdown } from './export-markdown';
import { rowLine } from './presentation';
import { searchRow } from './search-index';
import { statusLineContent } from '../components/chat/status-line';

const NOW = Date.parse('2026-12-29T10:00:00.000Z');
const card = (fields: Partial<ChoiceMessage> = {}) =>
  ({
    id: 'msg_aaaaaaaaaaaaaaaaaaaa',
    agent_id: 'agt_abcdefghij0123456789',
    seq: 1,
    rev: 1,
    kind: 'choice',
    choice_id: 'q1',
    question: 'Which city?',
    options: [
      { id: 'a', label: 'Chennai' },
      { id: 'b', label: 'Pune' },
    ],
    status: 'pending',
    expires_at: '2026-12-29T10:05:00.000Z',
    created_at: '2026-12-29T09:59:00.000Z',
    updated_at: '2026-12-29T09:59:00.000Z',
    ...fields,
  }) as ChoiceMessage;
const answered = card({ status: 'answered', answer: { option_ids: ['b'] } });

describe('a question with fixed answers as text', () => {
  it('says how it ended, and only the server ends it', () => {
    expect(choiceOutcome(card())).toBeUndefined();
    // This phone's clock is past its time: the agent may still be waiting.
    expect(choiceOutcome(card({ expires_at: '2020-01-01T00:00:00.000Z' }))).toBeUndefined();
    expect(choiceOutcome(card({ status: 'expired' }))).toBe(CHOICE_EXPIRED);
    expect(choiceOutcome(card({ status: 'cancelled' }))).toBe(CHOICE_CLOSED);
    expect(choiceOutcome(answered)).toBe('You answered: Pune');
    expect(
      choiceOutcome(card({ status: 'answered', answer: { option_ids: [], other: 'Goa' } })),
    ).toBe('You answered: Goa');
  });

  it('is in Recents, search and an export', () => {
    expect(rowLine(card())).toEqual({ text: 'Which city?', tone: 'accent' });
    expect(rowLine(answered)).toEqual({ text: 'You: Pune', tone: 'normal' });
    expect(searchRow(answered)).toMatchObject({
      role: 'agent',
      text: 'Which city?\n\n1. Chennai\n2. Pune\n\nPune',
    });
    const text = (message: ThreadMessage) =>
      renderChatMarkdown([message], { agentName: 'Hermes', exportedAt: new Date(NOW) });
    expect(text(answered)).toContain('Which city?');
    expect(text(answered)).toContain('1. Chennai');
    expect(text(answered)).toContain('_You answered: Pune_');
    expect(text(card({ status: 'expired' }))).toContain('_Not answered_');
    expect(text(card({ status: 'answered' }))).toContain('_Answered._');
  });

  it('has its own words while the agent waits for it', () => {
    expect(
      statusLineContent({ name: 'Hermes', aiApp: false, working: true, questioning: true }),
    ).toMatchObject({
      text: 'Waiting for your answer',
      spoken: 'Hermes is waiting for your answer',
    });
  });
});

it('commands are offered only while the draft is a slash and the start of a name', () => {
  const commands = ['help', 'status', 'stop'].map((name) => ({ name, description: '' }));
  const names = (draft: string) => matchingCommands(commands, draft).map(({ name }) => name);
  expect(names('/')).toEqual(['help', 'status', 'stop']);
  expect(names('/ST')).toEqual(['status', 'stop']);
  for (const draft of ['', 'a/', '/help', '/help ', '/x', ' /', '/st now', '/etc/hosts'])
    expect(names(draft), draft).toEqual([]);
  expect(matchingCommands([], '/')).toEqual([]);
});
