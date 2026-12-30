import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  base64urlDecode,
  fileAad,
  MAX_FILE_BYTES,
  openFile,
  SEALED_FILE_OVERHEAD,
  type SealedPayload,
} from '@twring/contracts';
import { afterEach, describe, expect, it } from 'vitest';

import { saveConfig } from '../config';
import { UploadError } from '../upload';
import { PrivatePostError, sealedPost } from './post';
import { openIncoming } from './sealed';
import { updateE2e } from './store';
import { baseConfig, pairedFixture } from './test-fixtures';

const AGENT = 'claude-code';
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
const tempDir = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'twring-post-'));
  dirs.push(dir);
  return dir;
};

const okUpload = (id: string) =>
  new Response(JSON.stringify({ file: { id, size_bytes: 40 } }), { status: 201 });

describe('sealedPost', () => {
  it('seals the text under one seq the phone opens, and uploads each file sealed', async () => {
    const fixture = pairedFixture();
    const dir = await tempDir();
    const path = join(dir, 'report.txt');
    await writeFile(path, 'file body');
    const uploads: { url: URL; body: Uint8Array }[] = [];
    const fetch = ((input: string | URL, init?: RequestInit) => {
      uploads.push({ url: new URL(input.toString()), body: new Uint8Array(init!.body as Buffer) });
      return Promise.resolve(okUpload(`fil_${'a'.repeat(20)}`));
    }) as typeof globalThis.fetch;
    const post = await sealedPost({
      store: fixture.store,
      config: fixture.config,
      localAgent: AGENT,
      text: 'Done.',
      paths: [path],
      server: 'https://api.twring.com',
      token: baseConfig.token,
      fetch,
    });
    expect(post.fileIds).toEqual([`fil_${'a'.repeat(20)}`]);
    expect(post.sealed).toHaveLength(1);
    expect(new Set(post.sealed.map((envelope) => envelope.sender_seq)).size).toBe(1);
    const opened = openIncoming(fixture.phoneCtx, post.sealed[0]!);
    expect(opened.ok).toBe(true);
    const payload = (opened as { payload: SealedPayload }).payload;
    expect(payload.text).toBe('Done.');
    expect(payload.files).toHaveLength(1);
    const ref = payload.files![0]!;
    expect(ref).toMatchObject({ file_id: post.fileIds[0], name: 'report.txt', mime: 'text/plain' });
    // The uploaded bytes are the sealed blob, sent with no name.
    expect(uploads[0]!.url.searchParams.get('sealed')).toBe('1');
    expect(uploads[0]!.url.searchParams.has('name')).toBe(false);
    expect(uploads[0]!.body.byteLength).toBe('file body'.length + SEALED_FILE_OVERHEAD);
    const plain = openFile(
      base64urlDecode(ref.key),
      uploads[0]!.body,
      fileAad({ accountId: baseConfig.connector_id, agentId: AGENT }),
    );
    expect(Buffer.from(plain).toString('utf8')).toBe('file body');
  });

  it('refuses an unsupported, empty or too large file like a plain upload', async () => {
    const fixture = pairedFixture();
    const dir = await tempDir();
    const docx = join(dir, 'report.pptx');
    await writeFile(docx, 'bytes');
    const empty = join(dir, 'empty.txt');
    await writeFile(empty, '');
    const big = join(dir, 'big.pdf');
    await writeFile(big, Buffer.alloc(MAX_FILE_BYTES + 1));
    let calls = 0;
    const fetch = (() => {
      calls++;
      return Promise.resolve(okUpload(`fil_${'a'.repeat(20)}`));
    }) as typeof globalThis.fetch;
    const post = (path: string) =>
      sealedPost({
        store: fixture.store,
        config: fixture.config,
        localAgent: AGENT,
        text: 'hi',
        paths: [path],
        server: 'https://api.twring.com',
        token: baseConfig.token,
        fetch,
      });
    for (const [path, code] of [
      [docx, 'unsupported_file_type'],
      [empty, 'empty_file'],
      [big, 'file_too_large'],
    ] as const) {
      const error = await post(path).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(UploadError);
      expect((error as UploadError).code).toBe(code);
    }
    expect(calls).toBe(0);
  });

  it('asks which kind of chat this is before any file goes up, and stores nothing by asking', async () => {
    const fixture = pairedFixture();
    const dir = await tempDir();
    const [notes, plan, empty] = ['notes.txt', 'plan.docx', 'empty.txt'].map((n) => join(dir, n));
    await writeFile(notes!, 'plain notes');
    await writeFile(plan!, 'the document itself');
    await writeFile(empty!, '');
    const sent: { size: number; url: URL }[] = [];
    const refuse = (code: string, status: number) => () =>
      new Response(JSON.stringify({ error: { code, message: 'x', request_id: 'r' } }), { status });
    const post = (paths: string[], answer: () => Response) => {
      sent.length = 0;
      return sealedPost({
        store: fixture.store,
        config: fixture.config,
        localAgent: AGENT,
        text: 'hi',
        paths,
        server: 'https://api.twring.com',
        token: baseConfig.token,
        fetch: ((url: string, init?: RequestInit) => {
          sent.push({ size: (init!.body as Buffer).byteLength, url: new URL(url) });
          return Promise.resolve(answer());
        }) as typeof globalThis.fetch,
      });
    };
    await expect(post([notes!, plan!], refuse('seal_required', 409))).rejects.toMatchObject({
      code: 'private_office_file',
      message: "Word and Excel files can't be sent in a private chat yet.",
    });
    // Nothing of either file: one empty question, which no server keeps.
    expect(sent.map(({ size }) => size)).toEqual([0]);
    expect(sent[0]!.url.search).not.toMatch(/plan|notes|sealed/);
    await expect(post([notes!, plan!], refuse('bad_request', 400))).rejects.toMatchObject({
      code: 'not_private',
    });
    expect(sent).toHaveLength(1);
    // Not knowing is not "ordinary": the message fails instead of going out plain.
    await expect(post([plan!], refuse('rate_limited', 429))).rejects.toMatchObject({
      code: 'rate_limited',
    });
    // A later file that cannot go leaves no earlier one behind.
    await expect(post([notes!, empty!], refuse('storage_full', 507))).rejects.toMatchObject({
      code: 'empty_file',
    });
    expect(sent).toHaveLength(0);
  });

  it('chunks long text under one seq with the files on the last piece', async () => {
    const fixture = pairedFixture();
    const post = await sealedPost({
      store: fixture.store,
      config: fixture.config,
      localAgent: AGENT,
      text: 'x'.repeat(8_001),
      paths: [],
      server: 'https://api.twring.com',
      token: baseConfig.token,
    });
    expect(post.sealed).toHaveLength(2);
    expect(post.sealed.map((envelope) => envelope.sender_seq)).toEqual(
      post.sealed.map(() => post.sealed[0]!.sender_seq),
    );
    expect(post.sealed.map((envelope) => envelope.chunk)).toEqual([
      { index: 0, final: false },
      { index: 1, final: true },
    ]);
  });

  it('the service and the CLI never reuse a seq', async () => {
    const dir = await tempDir();
    const fixture = pairedFixture();
    const path = join(dir, 'config.json');
    await saveConfig(path, fixture.config);
    const run = () =>
      sealedPost({
        store: (change) => updateE2e(path, change),
        config: fixture.config,
        localAgent: AGENT,
        text: 'hi',
        paths: [],
        server: 'https://api.twring.com',
        token: baseConfig.token,
      });
    const posts = await Promise.all([run(), run(), run()]);
    const seqs = posts.map((post) => post.sealed[0]!.sender_seq);
    expect(new Set(seqs).size).toBe(3);
  });

  it('throws not_private when the gateway says a sealed upload is for an ordinary chat', async () => {
    const fixture = pairedFixture();
    const dir = await tempDir();
    const path = join(dir, 'a.txt');
    await writeFile(path, 'x');
    const fetch = (() =>
      Promise.resolve(
        new Response(JSON.stringify({ error: { code: 'not_private', message: 'x' } }), {
          status: 409,
        }),
      )) as unknown as typeof globalThis.fetch;
    await expect(
      sealedPost({
        store: fixture.store,
        config: fixture.config,
        localAgent: AGENT,
        text: '',
        paths: [path],
        server: 'https://api.twring.com',
        token: baseConfig.token,
        fetch,
      }),
    ).rejects.toMatchObject({ code: 'not_private' });
  });

  it('in a chat known to be private a refused file is never for a plain upload, and the server is not asked', async () => {
    const fixture = pairedFixture();
    await fixture.store((e2e) => ({ ...e2e, private_agents: [AGENT] }));
    const dir = await tempDir();
    const [notes, plan] = ['notes.txt', 'plan.docx'].map((n) => join(dir, n));
    await writeFile(notes!, 'plain notes');
    await writeFile(plan!, 'the document itself');
    let calls = 0;
    const post = (path: string) =>
      sealedPost({
        store: fixture.store,
        config: fixture.config,
        localAgent: AGENT,
        text: 'hi',
        paths: [path],
        server: 'https://api.twring.com',
        token: baseConfig.token,
        fetch: () => {
          calls += 1;
          const error = { code: 'not_private', message: 'x', request_id: 'r' };
          return Promise.resolve(new Response(JSON.stringify({ error }), { status: 409 }));
        },
      }).catch((e: unknown) => e);
    expect(await post(plan!)).toMatchObject({ code: 'private_office_file' });
    expect(calls).toBe(0);
    expect(await post(notes!)).toMatchObject({ code: 'private_post_refused' });
    expect(calls).toBe(1);
  });

  it('throws private_post_unpaired with no trusted phone and uploads nothing', async () => {
    const fixture = pairedFixture();
    await fixture.store((current) => ({ ...current, devices: [] }));
    let calls = 0;
    const fetch = (() => {
      calls++;
      return Promise.resolve(okUpload(`fil_${'a'.repeat(20)}`));
    }) as unknown as typeof globalThis.fetch;
    const dir = await tempDir();
    const path = join(dir, 'a.txt');
    await writeFile(path, 'x');
    const attempt = sealedPost({
      store: fixture.store,
      config: fixture.config,
      localAgent: AGENT,
      text: 'hi',
      paths: [path],
      server: 'https://api.twring.com',
      token: baseConfig.token,
      fetch,
    });
    await expect(attempt).rejects.toBeInstanceOf(PrivatePostError);
    await expect(attempt).rejects.toMatchObject({ code: 'private_post_unpaired' });
    expect(calls).toBe(0);
  });
});
