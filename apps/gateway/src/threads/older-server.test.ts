import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

import { OFFICE_MIME_TYPES, type ThreadMessage } from '@twring/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { CredentialCipher, messageAad, messageKeys, sealedSecretSchema } from '../store/cipher';
import { SqliteThreadStore } from './store';

/**
 * What a server from before questions (ADR-074) and Word and Excel files (ADR-072) finds in the
 * store after a rollback: one row it cannot read makes the whole chat fail to load.
 */
const A = `agt_${'a'.repeat(20)}`;
const REPORT = `fil_${'a'.repeat(20)}`;
const PHOTO = `fil_${'b'.repeat(20)}`;
const cipher = new CredentialCipher(
  messageKeys({ currentVersion: 1, keys: new Map([[1, randomBytes(32).toString('base64')]]) }),
);
let store: SqliteThreadStore;
let db: DatabaseSync;
beforeEach(() => {
  store = new SqliteThreadStore(':memory:', cipher);
  db = (store as unknown as { db: DatabaseSync }).db;
});
afterEach(() => store.close());

/** The columns as an older server reads them. */
function columns(id: string) {
  const row = db.prepare('SELECT * FROM messages WHERE id=?').get(id) as Record<string, string>;
  return {
    kind: row.kind,
    status: row.status,
    text: cipher.open(
      sealedSecretSchema.parse(JSON.parse(row.body!)),
      messageAad(row.user_id!, row.thread_id!, row.id!),
    ),
    meta: JSON.parse(row.meta!) as Record<string, unknown>,
    raw: JSON.stringify(row),
  };
}
const read = async (id: string) => (await store.findMessageById('u1', A, id))!;
const ask = () =>
  store.appendMessage('u1', A, {
    kind: 'choice',
    choice_id: 'q1',
    question: 'Which city?',
    options: [
      { id: 'c1', label: 'Chennai' },
      { id: 'c2', label: 'Pune' },
    ],
    other: true,
    status: 'pending',
    expires_at: '2026-12-29T10:00:00.000Z',
  });

describe('a question', () => {
  it('is an agent message with its answers listed, and the card is whole beside it', async () => {
    const card = await ask();
    expect(card).toMatchObject({ kind: 'choice', question: 'Which city?', other: true });
    const old = columns(card.id);
    expect(old).toMatchObject({ kind: 'agent_text', meta: { cut: false, partial: false } });
    expect(old.text).toContain('Which city?\n\n1. Chennai\n2. Pune\n\nType your answer');
    expect(old.raw).not.toMatch(/city|Chennai/);
    expect(await read(card.id)).toEqual(card);
  });

  it.each([
    [{ status: 'answered', answer: { option_ids: ['c2'] } }, 'You answered: Pune'],
    [{ status: 'answered', answer: { option_ids: [], other: 'Goa' } }, 'You answered: Goa'],
    [{ status: 'expired' }, '2. Pune'],
  ] as const)('settled as %j, both forms say so', async (outcome, last) => {
    const { id } = await ask();
    const settled = await store.settleChoice(
      'u1',
      A,
      id,
      'pending',
      outcome as Parameters<SqliteThreadStore['settleChoice']>[4],
    );
    expect(settled).toMatchObject(outcome);
    expect(columns(id)).toMatchObject({ kind: 'agent_text' });
    expect(columns(id).text.split('\n').at(-1)).toBe(last);
    expect(await read(id)).toEqual(settled);
    expect(await store.settleChoice('u1', A, id, 'pending', { status: 'expired' })).toBeUndefined();
    if (outcome.status !== 'answered') return;
    // The agent had given up before the answer came.
    await store.settleChoice('u1', A, id, 'answered', { status: 'expired' });
    expect(columns(id).text).not.toContain('You answered');
    expect((await read(id)) as { answer?: unknown }).not.toHaveProperty('answer');
  });

  it('a restart ends it in both forms, and leaves other messages alone', async () => {
    const { id } = await ask();
    const other = await store.appendMessage('u1', A, {
      kind: 'agent_text',
      text: 'hello',
      partial: false,
    });
    expect(await store.expirePendingCards()).toBe(1);
    expect(await read(id)).toMatchObject({ kind: 'choice', status: 'expired' });
    expect(columns(id).text).not.toContain('Type your answer');
    expect(await read(other.id)).toEqual(other);
  });
});

describe('a Word or Excel file', () => {
  const file = (id: string, mime_type: (typeof OFFICE_MIME_TYPES)[number] | 'image/png') =>
    store.insertFile({
      id,
      userId: 'u1',
      agentId: A,
      clientId: id,
      direction: 'owner',
      name: id === REPORT ? 'report.docx' : 'photo.png',
      mime_type,
      size_bytes: 10,
      sha256: 'x',
    }).file;
  const send = async (attachmentIds: string[], text = 'Read this') =>
    (
      await store.appendUserMessage('u1', A, {
        clientId: '11111111-1111-4111-8111-111111111111',
        text,
        status: 'queued',
        attachmentIds,
      })
    ).message as Extract<ThreadMessage, { kind: 'user_text' }>;

  it('is a line of text, and the message is whole beside it', async () => {
    expect(file(REPORT, OFFICE_MIME_TYPES[0])).toMatchObject({
      sealed: false,
      mime_type: OFFICE_MIME_TYPES[0],
    });
    file(PHOTO, 'image/png');
    const message = await send([REPORT, PHOTO]);
    expect(message.text).toBe('Read this');
    expect(message.attachments!.map((one) => one.name)).toEqual(['report.docx', 'photo.png']);
    const old = columns(message.id);
    expect(old.text).toBe('Read this\n[File: report.docx. Update Twring to open it.]');
    expect(old.meta.attachment_ids).toEqual([PHOTO]);
    expect(old.raw).not.toContain('report');
    // An error code set later, by either server, is on the message.
    const failed = await store.updateUserMessage('u1', message.id, {
      status: 'failed',
      errorCode: 'agent_timeout',
    });
    expect(failed).toMatchObject({ status: 'failed', error_code: 'agent_timeout' });
    expect((failed as typeof message).attachments).toEqual(message.attachments);
  });

  it('alone, still leaves text; its row is one an older media list leaves out', async () => {
    file(REPORT, OFFICE_MIME_TYPES[1]);
    const message = await send([REPORT], '');
    expect(message.text).toBe('');
    expect(columns(message.id).text).toBe('[File: report.docx. Update Twring to open it.]');
    expect(columns(message.id).meta.attachment_ids).toBeUndefined();
    expect(
      db.prepare('SELECT mime_type,sealed,message_id FROM files WHERE id=?').get(REPORT),
    ).toEqual({ mime_type: 'application/octet-stream', sealed: 1, message_id: message.id });
    // This server still lists it, and never takes it for a file sealed on a phone.
    expect((await store.listMedia('u1', A, { limit: 10 })).items).toMatchObject([
      { id: REPORT, mime_type: OFFICE_MIME_TYPES[1] },
    ]);
    expect(
      (await store.listMedia('u1', A, { limit: 10, withoutTypes: OFFICE_MIME_TYPES })).items,
    ).toEqual([]);
    expect(store.hasSealedFiles('u1', message.id)).toBe(false);
  });

  it('an ordinary file is stored as before', async () => {
    file(PHOTO, 'image/png');
    const message = await send([PHOTO]);
    expect(columns(message.id).meta).toEqual({ attachment_ids: [PHOTO] });
  });
});
