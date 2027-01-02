import { randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { basename } from 'node:path';

import {
  base64urlDecode,
  base64urlEncode,
  CAN_SEAL_HEADER,
  CONNECTOR_CLI_NAME,
  errorResponseSchema,
  fileAad,
  isOfficeMime,
  MAX_FILE_BYTES,
  newFileKey,
  sealFile,
  type SealedEnvelopeV1,
  type SealedPayload,
} from '@twring/contracts';

import type { ConnectorConfig } from '../config';
import { isPrivateChat, mimeForName, UploadError, uploadFile } from '../upload';
import { cleanName } from '../turn-files';
import type { E2eConfig } from './keys';
import { ReplayWindow, sealOutgoing, type SealContext } from './sealed';
import { CHUNK_CHARS, PRIVATE_OFFICE_LINE, splitText } from './turn';

export const UNPAIRED_LINE = 'This chat is private. Pair this computer again from your phone.';
export const REFUSED_LINE = `This chat is private, but the server says it is not, so nothing was sent. If you added this agent again as an ordinary chat, run: node ${CONNECTOR_CLI_NAME}.mjs private reset (your phones then pair again)`;

const TYPES_LINE = 'Twring can send photos, PDFs, Word, Excel and text files.';

export class PrivatePostError extends Error {
  constructor(
    readonly code: 'private_post_unpaired' | 'private_post_refused' | 'not_private' | 'cancelled',
    message: string,
  ) {
    super(message);
    this.name = 'PrivatePostError';
  }
}

/** The header every plain post of this connector carries (see ADR-045). */
export const CAN_SEAL = { [CAN_SEAL_HEADER]: '1' } as const;

/** True when the gateway refused a plain post because the chat is private. */
export async function isSealRequired(response: Response | undefined): Promise<boolean> {
  if (response?.status !== 409) return false;
  const parsed = errorResponseSchema.safeParse(
    await response
      .clone()
      .json()
      .catch(() => undefined),
  );
  return parsed.success && parsed.data.error.code === 'seal_required';
}

/** Codes an old gateway answers a sealed request with (400/415 class): treated as "not private". */
const OLD_GATEWAY_CODES = new Set(['bad_request', 'invalid_request', 'unsupported_file_type']);

/** The sealed request was refused because the chat is ordinary or the gateway is too old. */
export function isPlainFallbackCode(code: string | undefined): boolean {
  return code === 'not_private' || (code !== undefined && OLD_GATEWAY_CODES.has(code));
}

/** True when a sealed post was refused in a way that means: send it plain, as today. */
export async function shouldSendPlain(response: Response | undefined): Promise<boolean> {
  if (response === undefined || ![400, 409, 415].includes(response.status)) return false;
  const parsed = errorResponseSchema.safeParse(
    await response
      .clone()
      .json()
      .catch(() => undefined),
  );
  if (!parsed.success) return false;
  const code = parsed.data.error.code;
  return response.status === 409 ? code === 'not_private' : isPlainFallbackCode(code);
}

/** Whether this computer has a phone it can seal to (otherwise it posts plain, marked). */
export function hasTrustedPhone(config: ConnectorConfig): boolean {
  return config.e2e?.devices.some((device) => device.kind === 'phone') === true;
}

/**
 * Whether this computer knows the owner's chat with `agentId` is private: their phone wrote to it
 * sealed. Then nothing goes out plain, whatever the server answers. A team member's chat with the
 * same agent (`scope`) is another chat.
 */
export function isKnownPrivate(
  e2e: E2eConfig | undefined,
  agentId: string,
  scope: string | undefined,
): boolean {
  return scope === undefined && e2e?.private_agents?.includes(agentId) === true;
}

/** Whether a message is sealed before anything is sent, so nothing plain reaches a private chat. */
export function sealsFirst(
  config: ConnectorConfig,
  agentId: string,
  scope: string | undefined,
): boolean {
  return hasTrustedPhone(config) || isKnownPrivate(config.e2e, agentId, scope);
}

export interface SealedPostOptions {
  /** Changes the saved private chat state under the cross-process lock (`updateE2e`). */
  store: (change: (current: E2eConfig) => E2eConfig) => Promise<E2eConfig | undefined>;
  config: ConnectorConfig;
  localAgent: string;
  text: string;
  /** Local files to seal and upload, in order. */
  paths: readonly string[];
  server: string | URL;
  token: string;
  /** The person's session on a shared server agent (as for a plain upload). */
  sessionScope?: string | undefined;
  signal?: AbortSignal;
  fetch?: typeof fetch;
}

/**
 * Seals the computer's own message for a private chat (ADR-045): one seq reserved through the
 * store lock, the text cut in chunks the way a reply is, and each file sealed with its own key and
 * uploaded as an opaque blob. A file is listed only once the gateway answered with its id; one that
 * cannot be sent throws, so nothing is posted. `private`: this computer knows the chat is private, so
 * the caller must not fall back to a plain post. Nothing here logs, and neither a key nor a file name
 * reaches an error.
 */
export async function sealedPost(
  options: SealedPostOptions,
): Promise<{ sealed: SealedEnvelopeV1[]; fileIds: string[]; private: boolean }> {
  const unpaired = () => new PrivatePostError('private_post_unpaired', UNPAIRED_LINE);
  // The seq is reserved first, so no file is uploaded for a computer with no phone to read it.
  const saved = await options.store((current) => ({ ...current, seq: current.seq + 1 }));
  if (saved === undefined || !saved.devices.some((device) => device.kind === 'phone'))
    throw unpaired();
  const known = isKnownPrivate(saved, options.localAgent, options.sessionScope);
  const aad = fileAad({ accountId: options.config.connector_id, agentId: options.localAgent });
  const to = {
    server: options.server,
    token: options.token,
    localAgent: options.localAgent,
    sessionScope: options.sessionScope,
    ...(options.signal !== undefined && { signal: options.signal }),
    ...(options.fetch !== undefined && { fetch: options.fetch }),
  };
  const files: NonNullable<SealedPayload['files']> = [];
  const chosen = options.paths.map((path) => {
    const name = cleanName(basename(path));
    return { path, name, mime: mimeForName(name) };
  });
  // Every file is checked before the first goes up, so a refused one leaves none behind. These fail
  // the way a plain upload does (uploadFile).
  if (chosen.some(({ mime }) => mime === undefined))
    throw new UploadError('unsupported_file_type', TYPES_LINE);
  for (const { path } of chosen) {
    const size = await stat(path).then(
      (found) => found.size,
      () => {
        throw new UploadError('upload_failed', 'Could not send the file.');
      },
    );
    if (size === 0) throw new UploadError('empty_file', 'The file is empty.');
    if (size > MAX_FILE_BYTES)
      throw new UploadError('file_too_large', 'The file is too large (maximum 10 MB).');
  }
  try {
    // An ordinary chat takes a Word or Excel file plain, a private one does not. The server is asked
    // which this is, unless this computer knows.
    if (chosen.some(({ mime }) => mime !== undefined && isOfficeMime(mime)))
      throw known || (await isPrivateChat(to))
        ? new UploadError('private_office_file', PRIVATE_OFFICE_LINE)
        : new UploadError('not_private', '');
    for (const { path, name, mime } of chosen) {
      const data = await readFile(path);
      const key = newFileKey();
      const id = await uploadFile({
        ...to,
        bytes: sealFile(key, data, aad),
        name,
        sealed: true,
        clientId: randomUUID(),
      });
      files.push({
        file_id: id,
        key: base64urlEncode(key),
        name,
        mime: mime!,
        size: data.byteLength,
      });
    }
  } catch (error) {
    if (options.signal?.aborted)
      throw new PrivatePostError('cancelled', 'Message sending cancelled.');
    if (!(error instanceof UploadError))
      throw new UploadError('upload_failed', 'Could not send the file.');
    // An ordinary chat or an old gateway: the caller sends the whole message plain instead.
    if (isPlainFallbackCode(error.code)) {
      if (known) throw new PrivatePostError('private_post_refused', REFUSED_LINE);
      throw new PrivatePostError(
        'not_private',
        error.code === 'not_private'
          ? 'This chat is not private.'
          : 'The server could not take a sealed file.',
      );
    }
    throw error;
  }
  const ctx: SealContext = {
    accountId: options.config.connector_id,
    agentId: options.localAgent,
    myDeviceId: saved.device_id,
    myPublic: saved.public_key,
    myPrivate: base64urlDecode(saved.private_key),
    trusted: saved.devices,
    seen: new ReplayWindow({}),
  };
  const pieces = splitText(options.text, CHUNK_CHARS);
  const sealed = pieces.map((piece, index) => {
    const last = index === pieces.length - 1;
    const payload: SealedPayload = {
      text: piece,
      ...(last && files.length > 0 && { files }),
    };
    return sealOutgoing(
      ctx,
      payload,
      saved.seq,
      pieces.length > 1 ? { index, final: last } : undefined,
    );
  });
  return { sealed, fileIds: files.map((file) => file.file_id), private: known };
}
