import { randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { extname } from 'node:path';

import {
  CAN_SEAL_HEADER,
  MAX_FILE_BYTES,
  SEALED_FILE_OVERHEAD,
  errorResponseSchema,
  fileIdSchema,
  fileMimeTypeSchema,
  fileUploadResponseSchema,
  type FileMimeType,
} from '@twring/contracts';

import { z } from 'zod';

import { apiUrl, checkServerUrl } from './config';

const TYPES: Record<string, FileMimeType> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

/** What the gateway answers a sealed upload: no name or type, it never learned them. */
const sealedUploadResponseSchema = z.object({
  file: z.object({ id: fileIdSchema, size_bytes: z.number().int().nonnegative() }),
});

/** The file type a name's extension stands for, or undefined when Twring cannot send it. */
export function mimeForName(name: string): FileMimeType | undefined {
  return TYPES[extname(name).toLowerCase()];
}

export class UploadError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'UploadError';
  }
}

/** Whose chat an upload is for, and how to reach the gateway. */
interface UploadTarget {
  server: string | URL;
  token: string;
  localAgent: string;
  /** The person's session on a shared server agent, so the file reaches them, not the owner. */
  sessionScope?: string | undefined;
  signal?: AbortSignal;
  fetch?: typeof fetch;
}

export interface UploadFileOptions extends UploadTarget {
  path?: string;
  bytes?: Uint8Array;
  name: string;
  mimeType?: string;
  /**
   * `bytes` is already a sealed blob (private chat): sent as opaque octets with `?sealed=1`, no
   * name and no type, so the gateway learns neither. Its limit is the file limit plus the seal.
   */
  sealed?: true;
  /**
   * A plain upload that tells the gateway this connector can seal: a private chat refuses it with
   * `seal_required` (stores nothing) instead of keeping the file readable.
   */
  canSeal?: true;
  clientId: string;
}

const ERROR_MESSAGES: Record<string, string> = {
  file_too_large: 'The file is too large (maximum 10 MB).',
  unsupported_file_type: 'Twring can send photos, PDFs, Word, Excel and text files.',
  storage_full: "Storage is full: the owner's file space is used up.",
  files_daily_limit: "The owner's daily file limit has been reached (100 files).",
  rate_limited: 'Too many requests. Try again later.',
};

/** The server's own words for a file it checked and refused: which of many reasons, e.g. macros. */
function refusedText(code: string, message: string): string | undefined {
  if (code !== 'unsupported_file_type') return undefined;
  // eslint-disable-next-line no-control-regex -- a terminal must not act on what a server says
  const plain = message.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').trim();
  return plain === '' ? undefined : plain.slice(0, 200);
}

/** Uploads one file with an idempotent client id. Never includes a name or path in errors. */
export async function uploadFile(options: UploadFileOptions): Promise<string> {
  if ((options.path === undefined) === (options.bytes === undefined))
    throw new UploadError('invalid_file', 'Choose one file to send.');
  const mimeType = options.mimeType ?? TYPES[extname(options.name).toLowerCase()];
  const parsedType = fileMimeTypeSchema.safeParse(mimeType);
  if (options.sealed !== true && !parsedType.success)
    throw new UploadError('unsupported_file_type', ERROR_MESSAGES.unsupported_file_type!);
  const limit = options.sealed === true ? MAX_FILE_BYTES + SEALED_FILE_OVERHEAD : MAX_FILE_BYTES;

  let bytes: Uint8Array;
  try {
    if (options.path !== undefined) {
      if ((await stat(options.path)).size > limit)
        throw new UploadError('file_too_large', ERROR_MESSAGES.file_too_large!);
      bytes = await readFile(options.path);
    } else {
      bytes = options.bytes!;
    }
  } catch (error) {
    if (error instanceof UploadError) throw error;
    throw new UploadError('file_unreadable', 'Could not read the file.');
  }
  if (bytes.byteLength > limit)
    throw new UploadError('file_too_large', ERROR_MESSAGES.file_too_large!);
  if (bytes.byteLength <= (options.sealed === true ? SEALED_FILE_OVERHEAD : 0))
    throw new UploadError('empty_file', 'The file is empty.');

  const response = await postBytes(
    options,
    {
      client_id: options.clientId,
      ...(options.sealed === true ? { sealed: '1' } : { name: options.name }),
    },
    {
      ...(options.canSeal === true && options.sealed !== true && { [CAN_SEAL_HEADER]: '1' }),
      'content-type':
        parsedType.success && options.sealed !== true
          ? parsedType.data
          : 'application/octet-stream',
    },
    bytes,
  );
  const json: unknown = await response.json().catch(() => undefined);
  if (options.sealed === true) {
    const sealed = sealedUploadResponseSchema.safeParse(json);
    if (!sealed.success)
      throw new UploadError('invalid_response', 'The server returned an invalid file response.');
    return sealed.data.file.id;
  }
  const body = fileUploadResponseSchema.safeParse(json);
  if (!body.success)
    throw new UploadError('invalid_response', 'The server returned an invalid file response.');
  return body.data.file.id;
}

/**
 * Whether the chat is private, which only the server knows. An empty upload asks: a private chat
 * wants it sealed, any other finds it empty. Nothing is stored, but an ordinary chat counts it as one
 * of the computer's 30 uploads a minute.
 */
export async function isPrivateChat(target: UploadTarget): Promise<boolean> {
  try {
    await postBytes(
      target,
      { client_id: randomUUID(), name: 'empty' },
      { [CAN_SEAL_HEADER]: '1', 'content-type': 'application/octet-stream' },
      new Uint8Array(0),
    );
  } catch (error) {
    if (error instanceof UploadError && error.code === 'seal_required') return true;
    if (error instanceof UploadError && error.code === 'bad_request') return false;
    throw error;
  }
  throw new UploadError('invalid_response', 'The server returned an invalid file response.');
}

/** One upload request; a refusal throws `UploadError` with the server's code. */
async function postBytes(
  options: UploadTarget,
  query: Record<string, string>,
  headers: Record<string, string>,
  bytes: Uint8Array,
): Promise<Response> {
  const server = checkServerUrl(options.server.toString());
  const url = new URL(apiUrl(server, '/v1/connectors/files'));
  url.searchParams.set('local_agent', options.localAgent);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  if (options.sessionScope !== undefined)
    url.searchParams.set('session_scope', options.sessionScope);
  let response: Response;
  try {
    response = await (options.fetch ?? fetch)(url.toString(), {
      method: 'POST',
      headers: { authorization: `Bearer ${options.token}`, ...headers },
      body: Buffer.from(bytes),
      redirect: 'error',
      signal:
        options.signal === undefined
          ? AbortSignal.timeout(60_000)
          : AbortSignal.any([options.signal, AbortSignal.timeout(60_000)]),
    });
  } catch {
    throw new UploadError(
      options.signal?.aborted ? 'cancelled' : 'upload_failed',
      options.signal?.aborted ? 'File sending cancelled.' : 'Could not send the file.',
    );
  }
  if (!response.ok) {
    const parsed = errorResponseSchema.safeParse(await response.json().catch(() => undefined));
    const code = parsed.success ? parsed.data.error.code : `http_${response.status}`;
    const words = parsed.success ? refusedText(code, parsed.data.error.message) : undefined;
    throw new UploadError(code, words ?? ERROR_MESSAGES[code] ?? 'Could not send the file.');
  }
  return response;
}
