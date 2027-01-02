/** Word and Excel files through the real routes and socket (ADR-072), with old and new clients. */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  APPROVAL_DETAIL_FEATURE,
  CAN_SEAL_HEADER,
  CLIENT_FEATURES_HEADER,
  errorResponseSchema,
  fileMimeTypeSchema,
  fileUploadResponseSchema,
  isOfficeMime,
  MAX_FILE_BYTES,
  MAX_STORED_AGENT_MESSAGE_CHARS,
  MAX_USER_MESSAGE_CHARS,
  mediaPageResponseSchema,
  messagePageResponseSchema,
  OFFICE_FILES_FEATURE,
  OFFICE_MIME_TYPES,
  type ThreadMessage,
} from '@twring/contracts';
import { afterEach, describe, expect, it } from 'vitest';

import { startConnectorGateway, type ConnectorGateway } from '../connectors/harness';
import { frameForApp, messageForApp } from '../threads/approval-details';

const sample = (name: string) => readFileSync(join(__dirname, 'office-samples', name));
const NEW_APP = {
  [CLIENT_FEATURES_HEADER]: `sealed_chat,${APPROVAL_DETAIL_FEATURE},${OFFICE_FILES_FEATURE}`,
};
const OLD_APP = { [CLIENT_FEATURES_HEADER]: `sealed_chat,${APPROVAL_DETAIL_FEATURE}` };

const gateways: ConnectorGateway[] = [];
afterEach(async () => {
  await Promise.all(gateways.splice(0).map((g) => g.close()));
});

async function setup(features: string[] = [OFFICE_FILES_FEATURE]) {
  const g = await startConnectorGateway({ ring: {}, threads: { files: true } });
  gateways.push(g);
  const linked = await g.connect('alice', { features });
  const agentId = await g.createAgent('alice', linked.connectorId);
  const base = `/v1/agents/${agentId}`;
  const upload = (name: string, body: Buffer, headers = NEW_APP, clientId = randomUUID()) =>
    g.send('POST', `${base}/files?client_id=${clientId}&name=${encodeURIComponent(name)}`, {
      user: 'alice',
      headers: { ...headers, 'content-type': 'application/octet-stream' },
      body,
    });
  const fileId = (res: { json(): unknown }) => fileUploadResponseSchema.parse(res.json()).file.id;
  return {
    g,
    ...linked,
    agentId,
    upload,
    fileId,
    send: (text: string, attachmentIds: string[]) =>
      g.send('POST', `${base}/messages`, {
        user: 'alice',
        headers: NEW_APP,
        body: { client_id: randomUUID(), text, attachment_ids: attachmentIds },
      }),
    page: async (headers: Record<string, string>) =>
      messagePageResponseSchema.parse(
        (await g.send('GET', `${base}/messages`, { user: 'alice', headers })).json(),
      ).messages,
    media: async (headers: Record<string, string>, limit = 20) =>
      mediaPageResponseSchema.parse(
        (await g.send('GET', `${base}/media?limit=${limit}`, { user: 'alice', headers })).json(),
      ),
    fromAgent: (name: string, body: Buffer) =>
      g.send(
        'POST',
        `/v1/connectors/files?local_agent=claude-code&client_id=${randomUUID()}&name=${name}`,
        {
          headers: {
            authorization: `Bearer ${linked.token}`,
            'content-type': 'application/octet-stream',
          },
          body,
        },
      ),
    turns: () =>
      linked.connector.received.flatMap(({ message }) =>
        message.type === 'user.turn' ? [message] : [],
      ),
  };
}
type Setup = Awaited<ReturnType<typeof setup>>;
const settled = async (t: Setup) => {
  for (let i = 0; i < 400; i++) {
    const mine = (await t.page(NEW_APP)).find((message) => message.kind === 'user_text');
    if (mine?.kind === 'user_text' && ['answered', 'failed'].includes(mine.status)) return mine;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('the message never settled');
};
const refusal = (res: { statusCode: number; json(): unknown }) => ({
  status: res.statusCode,
  ...errorResponseSchema.parse(res.json()).error,
});
/** What an app from before this change parses with: its closed list of types. */
const knownToOldApps = (messages: ThreadMessage[]) =>
  messages.every(
    (message) =>
      !('attachments' in message) ||
      (message.attachments ?? []).every(
        (file) =>
          fileMimeTypeSchema.safeParse(file.mime_type).success && !isOfficeMime(file.mime_type),
      ),
  );

describe('Word and Excel files in a chat', () => {
  it('goes from the phone to the computer, and back', async () => {
    const t = await setup();
    const uploaded = await t.upload('Plan 2027.docx', sample('word.docx'));
    expect(uploaded.statusCode).toBe(201);
    expect((await t.send('Read this', [t.fileId(uploaded)])).statusCode).toBe(201);
    expect((await settled(t)).status).toBe('answered');
    const [turn] = t.turns();
    expect(turn!.text).toContain('[Attached: Plan 2027.docx (Word document, 14 KB)]');
    expect(turn!.attachments).toMatchObject([{ mime_type: OFFICE_MIME_TYPES[0] }]);

    const back = await t.fromAgent('sales.xlsx', sample('excel-chart.xlsx'));
    expect(back.statusCode).toBe(201);
    const posted = await t.g.send('POST', '/v1/connectors/messages', {
      headers: { authorization: `Bearer ${t.token}`, 'idempotency-key': randomUUID() },
      body: {
        local_agent: 'claude-code',
        text: 'Here',
        origin: 'agent',
        file_ids: [t.fileId(back)],
      },
    });
    expect(posted.statusCode).toBeLessThan(300);
    expect(
      (await t.page(NEW_APP)).flatMap((m) => ('attachments' in m && m.attachments) || []),
    ).toHaveLength(2);
  });

  it('an app from before it still opens the chat, and reads what it cannot show', async () => {
    const t = await setup();
    await t.send('Read this', [t.fileId(await t.upload('Plan.docx', sample('word.docx')))]);
    await settled(t);
    const old = await t.page(OLD_APP);
    expect(knownToOldApps(old)).toBe(true);
    expect(old.find((message) => message.kind === 'user_text')).toMatchObject({
      text: 'Read this\n[File: Plan.docx. Update Twring to open it.]',
    });
    expect(knownToOldApps(await t.page(NEW_APP))).toBe(false);
    // The media page drops it in the query, so a page of older photos stays full.
    const png = Buffer.alloc(24);
    png.write('89504e470d0a1a0a', 'hex');
    png.write('IHDR', 12);
    png.writeUInt32BE(9, 16);
    png.writeUInt32BE(9, 20);
    const { items } = await t.media(NEW_APP);
    expect(items.map((item) => item.name)).toEqual(['Plan.docx']);
    expect((await t.media(OLD_APP)).items).toEqual([]);
    await t.send('And this', [t.fileId(await t.upload('a.png', png))]);
    expect((await t.media(OLD_APP, 1)).items.map((item) => item.name)).toEqual(['a.png']);
  });

  it('is refused from an app that could not read the chat again', async () => {
    const t = await setup();
    expect(refusal(await t.upload('a.docx', sample('word.docx'), OLD_APP))).toMatchObject({
      status: 415,
      code: 'unsupported_file_type',
      message: 'Update Twring to send Word and Excel files.',
    });
  });

  it('is never sent to a computer that does not know it: the message fails at once', async () => {
    const t = await setup([]);
    await t.send('Read this', [t.fileId(await t.upload('a.xlsx', sample('openpyxl.xlsx')))]);
    expect(await settled(t)).toMatchObject({
      status: 'failed',
      error_code: 'computer_files_update',
    });
    expect(t.turns()).toEqual([]);
  });

  it('says why a file is refused, on both ways in, and keeps nothing of it', async () => {
    const t = await setup();
    const macros = {
      code: 'unsupported_file_type',
      message: "This Word file has macros, so it can't be sent.",
    };
    expect(refusal(await t.upload('a.docx', sample('word.docm')))).toMatchObject(macros);
    expect(refusal(await t.fromAgent('a.docm', sample('word.docm')))).toMatchObject(macros);
    expect(refusal(await t.upload('a.docx', sample('word.docx').subarray(0, 5000)))).toMatchObject({
      status: 415,
      message: "This is not a real Word file, or it is damaged, so it can't be sent.",
    });
    expect((await t.upload('a.docx', Buffer.alloc(MAX_FILE_BYTES + 1))).statusCode).toBe(413);
    expect(t.g.threads!.store.staleUnattachedFiles(new Date(Date.now() + 1e9))).toHaveLength(0);
  });

  it('in a private chat it is refused unsealed from the phone, and nothing is kept', async () => {
    const t = await setup();
    await t.g.threads!.store.setPrivate('alice', t.agentId);
    for (const headers of [NEW_APP, OLD_APP])
      expect(refusal(await t.upload('a.docx', sample('word.docx'), headers))).toMatchObject({
        status: 409,
        code: 'seal_required',
      });
    // What is wrong with the file itself still comes first, and older types are as before.
    expect(refusal(await t.upload('a.docx', sample('word.docm')))).toMatchObject({ status: 415 });
    expect((await t.upload('a.txt', Buffer.from('hi'))).statusCode).toBe(201);
    expect(t.g.threads!.store.staleUnattachedFiles(new Date(Date.now() + 1e9))).toHaveLength(1);
  });

  it('a computer can ask which kind of chat this is, and nothing is stored', async () => {
    const t = await setup();
    const ask = () =>
      t.g.send(
        'POST',
        `/v1/connectors/files?local_agent=claude-code&client_id=${randomUUID()}&name=empty`,
        {
          headers: {
            authorization: `Bearer ${t.token}`,
            'content-type': 'application/octet-stream',
            [CAN_SEAL_HEADER]: '1',
          },
          body: Buffer.alloc(0),
        },
      );
    expect(refusal(await ask())).toMatchObject({ status: 400, code: 'bad_request' });
    await t.g.threads!.store.setPrivate('alice', t.agentId);
    expect(refusal(await ask())).toMatchObject({ status: 409, code: 'seal_required' });
    expect(t.g.threads!.store.staleUnattachedFiles(new Date(Date.now() + 1e9))).toHaveLength(0);
  });

  it('the same upload twice is one file', async () => {
    const t = await setup();
    const id = randomUUID();
    const first = await t.upload('a.docx', sample('word.docx'), NEW_APP, id);
    const again = await t.upload('a.docx', sample('word.docx'), NEW_APP, id);
    expect(t.fileId(again)).toBe(t.fileId(first));
  });
});

describe('what an older app gets instead', () => {
  const file = (n: number, mime: (typeof OFFICE_MIME_TYPES)[number] | 'image/png') => ({
    id: `fil_${String.fromCharCode(97 + n).repeat(20)}`,
    name: `f${n}.x`,
    mime_type: mime,
    size_bytes: 10,
  });
  const message = (text: string, kind: 'user_text' | 'agent_text' = 'agent_text') =>
    ({
      kind,
      id: 'm',
      text,
      attachments: [
        file(0, OFFICE_MIME_TYPES[0]),
        file(1, 'image/png'),
        file(2, OFFICE_MIME_TYPES[1]),
      ],
    }) as unknown as Extract<ThreadMessage, { kind: 'agent_text' }>;
  const none = new Set<string>();

  it('keeps the photo, names the others, and leaves a message without them alone', () => {
    const seen = messageForApp(message(''), none);
    expect(seen.attachments).toEqual([file(1, 'image/png')]);
    expect(seen.text).toBe(
      '[File: f0.x. Update Twring to open it.]\n[File: f2.x. Update Twring to open it.]',
    );
    expect(messageForApp(message('a'), new Set([OFFICE_FILES_FEATURE]))).toEqual(message('a'));
    const photo = { ...message('a'), attachments: [file(1, 'image/png')] };
    expect(messageForApp(photo, none)).toBe(photo);
  });

  it('fits the longest text the app takes, without cutting an emoji in half', () => {
    for (const [kind, max] of [
      ['user_text', MAX_USER_MESSAGE_CHARS],
      ['agent_text', MAX_STORED_AGENT_MESSAGE_CHARS],
    ] as const)
      for (const lead of ['', 'x']) {
        const text = lead + '😀'.repeat(max / 2 - 1);
        const seen = messageForApp(message(text, kind), none).text;
        expect(seen.length).toBeLessThanOrEqual(max);
        expect(seen).toContain('f2.x');
        expect(() => encodeURIComponent(seen)).not.toThrow(); // throws on half an emoji
      }
  });

  it('is decided for each phone on the socket', () => {
    const frame = { type: 'message.upserted' as const, message: message('a') };
    expect(JSON.stringify(frameForApp(frame, none))).not.toContain('officedocument');
    expect(JSON.stringify(frameForApp(frame, new Set([OFFICE_FILES_FEATURE])))).toContain(
      'officedocument',
    );
  });
});
