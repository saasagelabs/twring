import { describe, expect, it } from 'vitest';

import { errorCodeSchema } from './errors';
import {
  connectorTaskQuerySchema,
  connectorTaskUpsertSchema,
  MAX_TASK_NOTE_CHARS,
  MAX_TASK_TITLE_CHARS,
  taskKeySchema,
  taskListResponseSchema,
  taskSchema,
} from './tasks';
import { threadSocketFrameSchema } from './threads';

const cp = (code: number) => String.fromCodePoint(code);
const upsert = (extra: Record<string, unknown> = {}) =>
  connectorTaskUpsertSchema.safeParse({ local_agent: 'hermes', key: 'report', ...extra });

describe('connectorTaskUpsertSchema', () => {
  it('makes titles and notes one line of plain text', () => {
    const parsed = upsert({
      title: `  Send\r\nthe${cp(0x202e)} report${cp(0)}${cp(0x200b)} `,
      note: `Needs\n\n${cp(0x2067)}the password`,
      state: 'needs_you',
    });
    expect(parsed.data).toMatchObject({
      title: 'Send the report',
      note: 'Needs the password',
      state: 'needs_you',
    });
  });

  it('caps the text after cleaning it and refuses huge input', () => {
    expect(upsert({ title: `${'x'.repeat(MAX_TASK_TITLE_CHARS)}\n` }).success).toBe(true);
    expect(upsert({ title: 'x'.repeat(MAX_TASK_TITLE_CHARS + 1) }).success).toBe(false);
    expect(upsert({ title: 'x'.repeat(1024 * 1024) }).success).toBe(false);
    expect(upsert({ note: 'x'.repeat(MAX_TASK_NOTE_CHARS) }).success).toBe(true);
    expect(upsert({ note: 'x'.repeat(MAX_TASK_NOTE_CHARS + 1) }).success).toBe(false);
  });

  it('refuses a title with nothing to read, and takes an empty note', () => {
    expect(upsert({ title: `${cp(0x202e)}\n ` }).success).toBe(false);
    expect(upsert({ note: '' }).data?.note).toBe('');
  });

  it('is strict: no unknown field, no scoped session, no made-up state', () => {
    expect(upsert({ session_scope: 'x' }).success).toBe(false);
    expect(upsert({ state: 'paused' }).success).toBe(false);
    expect(upsert({ source: 7 }).success).toBe(false);
    expect(upsert({ reopen: 'yes' }).success).toBe(false);
    expect(connectorTaskQuerySchema.safeParse({ local_agent: 'hermes', all: '1' }).success).toBe(
      false,
    );
  });

  it('takes any source id: the server decides whether it is kept', () => {
    expect(upsert({ source: 'not-an-id' }).success).toBe(true);
  });
});

it('keeps keys to safe characters', () => {
  for (const key of ['a', 'call-prep.v2:1_x', 'x'.repeat(64)])
    expect(taskKeySchema.safeParse(key).success).toBe(true);
  for (const key of ['', 'x'.repeat(65), 'a b', 'a/b', 'a\n'])
    expect(taskKeySchema.safeParse(key).success).toBe(false);
});

it('parses the phone shape and drops what it does not know', () => {
  const task = {
    id: `tsk_${'a'.repeat(20)}`,
    agent_id: `agt_${'a'.repeat(20)}`,
    title: 'Send the report',
    state: 'working',
    source: { kind: 'call', call_id: `call_${'a'.repeat(20)}` },
    created_at: '2026-12-26T10:00:00.000Z',
    updated_at: '2026-12-26T10:00:00.000Z',
  };
  expect(taskSchema.parse(task)).toEqual(task);
  expect(taskSchema.parse({ ...task, key: 'report' })).toEqual(task);
  expect(taskSchema.safeParse({ ...task, source: { kind: 'message' } }).success).toBe(false);
});

it('reads the list task by task, and leaves out what it cannot read', () => {
  const task = {
    id: `tsk_${'a'.repeat(20)}`,
    agent_id: `agt_${'a'.repeat(20)}`,
    title: 'Send the report',
    state: 'stopped',
    created_at: '2026-12-26T10:00:00.000Z',
    updated_at: '2026-12-26T10:00:00.000Z',
  };
  const tasks = [{ ...task, state: 'paused' }, { ...task, progress: 40 }, null, 'x', {}];
  expect(taskListResponseSchema.parse({ tasks, next: 1 })).toEqual({ tasks: [task] });
  expect(taskListResponseSchema.safeParse({ tasks: 'x' }).success).toBe(false);
});

it('announces a changed list with the agent only', () => {
  const frame = { type: 'tasks.changed', agent_id: `agt_${'a'.repeat(20)}` };
  expect(threadSocketFrameSchema.parse({ ...frame, title: 'secret' })).toEqual(frame);
});

it('has a code for each refusal', () => {
  for (const code of ['tasks_full', 'task_not_found', 'private_chat', 'session_scoped'])
    expect(errorCodeSchema.safeParse(code).success).toBe(true);
});
