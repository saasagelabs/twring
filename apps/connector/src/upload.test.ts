import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { MAX_FILE_BYTES, SEALED_FILE_OVERHEAD } from '@twring/contracts';
import { describe, expect, it, vi } from 'vitest';

import { uploadFile } from './upload';

const file = {
  server: 'http://localhost:3000',
  token: 'secret',
  localAgent: 'echo',
  clientId: '00000000-0000-4000-8000-000000000001',
};
const response = () =>
  new Response(
    JSON.stringify({
      file: {
        id: `fil_${'a'.repeat(20)}`,
        name: 'photo.jpg',
        mime_type: 'image/jpeg',
        size_bytes: 2,
      },
    }),
    { status: 201 },
  );

describe('connector file upload', () => {
  it.each([
    ['photo.jpg', 'image/jpeg'],
    ['photo.jpeg', 'image/jpeg'],
    ['photo.png', 'image/png'],
    ['photo.webp', 'image/webp'],
    ['report.pdf', 'application/pdf'],
    ['notes.txt', 'text/plain'],
    ['notes.md', 'text/markdown'],
    ['table.csv', 'text/csv'],
    ['data.json', 'application/json'],
    ['Plan.DOCX', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ['sales.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ])('infers %s and sends the connector token', async (name, mimeType) => {
    const fetch = vi.fn((_url: string | URL | Request, _init?: RequestInit) =>
      Promise.resolve(response()),
    );
    await expect(uploadFile({ ...file, name, bytes: Buffer.from('ok'), fetch })).resolves.toBe(
      `fil_${'a'.repeat(20)}`,
    );
    const [url, init] = fetch.mock.calls[0]!;
    expect(new URL(url).searchParams.get('client_id')).toBe(file.clientId);
    expect(init?.headers).toMatchObject({
      authorization: 'Bearer secret',
      'content-type': mimeType,
    });
  });

  it("sends the person's session scope with the file", async () => {
    const fetch = vi.fn((_url: string | URL | Request, _init?: RequestInit) =>
      Promise.resolve(response()),
    );
    const scope = 'c'.repeat(32);
    await uploadFile({
      ...file,
      sessionScope: scope,
      name: 'a.txt',
      bytes: Buffer.from('ok'),
      fetch,
    });
    await uploadFile({ ...file, name: 'a.txt', bytes: Buffer.from('ok'), fetch });
    expect(new URL(fetch.mock.calls[0]![0] as string).searchParams.get('session_scope')).toBe(
      scope,
    );
    expect(new URL(fetch.mock.calls[1]![0] as string).searchParams.has('session_scope')).toBe(
      false,
    );
  });

  it('refuses an oversized path before calling fetch', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cord-upload-'));
    try {
      const path = join(dir, 'large.pdf');
      await writeFile(path, Buffer.alloc(MAX_FILE_BYTES + 1));
      const fetch = vi.fn(() => Promise.resolve(response()));
      await expect(uploadFile({ ...file, path, name: 'large.pdf', fetch })).rejects.toMatchObject({
        code: 'file_too_large',
      });
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("shows the server's own reason for a file it checked, without control characters", async () => {
    const refused = (code: string, message: string) =>
      uploadFile({
        ...file,
        name: 'a.docx',
        bytes: Buffer.from('PK'),
        fetch: () =>
          Promise.resolve(
            new Response(JSON.stringify({ error: { code, message, request_id: 'r' } }), {
              status: 415,
            }),
          ),
      });
    await expect(
      refused('unsupported_file_type', "This Word file has macros,\u001b[2J\nso it can't be sent."),
    ).rejects.toMatchObject({
      code: 'unsupported_file_type',
      message: "This Word file has macros, [2J so it can't be sent.",
    });
    await expect(refused('storage_full', 'Other words.')).rejects.not.toMatchObject({
      message: 'Other words.',
    });
  });

  it('refuses unsupported extensions locally', async () => {
    const fetch = vi.fn(() => Promise.resolve(response()));
    await expect(
      uploadFile({ ...file, name: 'archive.zip', bytes: Buffer.from('ok'), fetch }),
    ).rejects.toMatchObject({
      code: 'unsupported_file_type',
      message: 'Twring can send photos, PDFs, Word, Excel and text files.',
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('maps gateway refusal codes without exposing the name', async () => {
    for (const code of [
      'file_too_large',
      'unsupported_file_type',
      'storage_full',
      'files_daily_limit',
      'rate_limited',
    ]) {
      const fetch = vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify({ error: { code, message: 'server detail' } }), {
            status: 413,
          }),
        ),
      );
      await expect(
        uploadFile({ ...file, name: 'secret.pdf', bytes: Buffer.from('ok'), fetch }),
      ).rejects.toMatchObject({ code });
    }
  });

  describe('sealed uploads', () => {
    const sealedOk = () =>
      new Response(JSON.stringify({ file: { id: `fil_${'b'.repeat(20)}`, size_bytes: 50 } }), {
        status: 201,
      });

    it('posts the opaque blob with ?sealed=1, no name and no type check', async () => {
      const fetch = vi.fn((_url: string | URL | Request, _init?: RequestInit) =>
        Promise.resolve(sealedOk()),
      );
      await expect(
        uploadFile({
          ...file,
          name: 'secret-name.bin',
          bytes: Buffer.alloc(50, 7),
          sealed: true,
          fetch,
        }),
      ).resolves.toBe(`fil_${'b'.repeat(20)}`);
      const [url, init] = fetch.mock.calls[0]!;
      const params = new URL(url).searchParams;
      expect(params.get('sealed')).toBe('1');
      expect(params.get('local_agent')).toBe('echo');
      expect(params.get('client_id')).toBe(file.clientId);
      expect(params.has('name')).toBe(false);
      expect(init?.headers).toMatchObject({
        authorization: 'Bearer secret',
        'content-type': 'application/octet-stream',
      });
    });

    it('refuses a blob over the sealed limit or with nothing inside', async () => {
      const fetch = vi.fn(() => Promise.resolve(sealedOk()));
      await expect(
        uploadFile({ ...file, name: 'x', bytes: Buffer.alloc(10), sealed: true, fetch }),
      ).rejects.toMatchObject({ code: 'empty_file' });
      await expect(
        uploadFile({
          ...file,
          name: 'x',
          bytes: new Uint8Array(MAX_FILE_BYTES + SEALED_FILE_OVERHEAD + 1),
          sealed: true,
          fetch,
        }),
      ).rejects.toMatchObject({ code: 'file_too_large' });
      expect(fetch).not.toHaveBeenCalled();
    });
  });
});
