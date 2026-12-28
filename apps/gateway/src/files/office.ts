import { inflateRawSync } from 'node:zlib';

import type { FileMimeType } from '@twring/contracts';

/**
 * Checks that a file is a plain Word (.docx) or Excel (.xlsx) file (ADR-072). Both are zip files.
 * The bytes are hostile input: every offset and length is range-checked before use, only the
 * content types part is ever inflated (capped), and nothing is written to disk.
 */
export type OfficeCheck =
  | { mimeType: FileMimeType; refusal?: undefined }
  | {
      mimeType?: undefined;
      /** Why it can't be sent, for the person; undefined when it is no Office file at all. */
      refusal: string | undefined;
    };

type Kind = 'docx' | 'xlsx';
type Reason =
  | 'macros'
  | 'controls'
  | 'file_inside'
  | 'password'
  | 'template'
  | 'other_format'
  | 'wrong_name'
  | 'too_large'
  | 'damaged';

const MIME: Record<Kind, FileMimeType> = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};
const MAIN: Record<Kind, string> = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml',
};
const APP: Record<Kind, string> = { docx: 'Word', xlsx: 'Excel' };

function sentence(reason: Reason, named: Kind, real: Kind): string {
  const app = APP[named];
  switch (reason) {
    case 'macros':
      return `This ${app} file has macros, so it can't be sent.`;
    case 'controls':
      return `This ${app} file has buttons or controls that can run programs, so it can't be sent.`;
    case 'file_inside':
      return `This ${app} file has another file inside it, so it can't be sent. Take that file out and try again.`;
    case 'password':
      return `This ${app} file has a password, so it can't be sent. Save a copy without the password and send that.`;
    case 'template':
      return `This is ${app === 'Excel' ? 'an' : 'a'} ${app} template, so it can't be sent. Save it as .${named} and send that.`;
    case 'other_format':
      return `Twring can't send this kind of ${app} file. Save it as .${named} and send that.`;
    case 'wrong_name':
      return `This file is named like ${named === 'xlsx' ? 'an' : 'a'} ${app} file, but it is ${real === 'xlsx' ? 'an' : 'a'} ${APP[real]} file. End its name in .${real} and send it again.`;
    case 'too_large':
      return `This ${app} file is too large once it is opened, so it can't be sent.`;
    case 'damaged':
      return `This is not a real ${app} file, or it is damaged, so it can't be sent.`;
  }
}

class Refused extends Error {
  constructor(readonly reason: Reason) {
    super(reason);
  }
}
function need(ok: boolean, reason: Reason = 'damaged'): asserts ok {
  if (!ok) throw new Refused(reason);
}

const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;
const END = Buffer.from('504b0506', 'hex');
const OLE = Buffer.from('d0cf11e0a1b11ae1', 'hex');
/** The stream every password-protected Office file has. */
const ENCRYPTED_PACKAGE = Buffer.from('EncryptedPackage', 'utf16le');

const MAX_ENTRIES = 2_000;
const MAX_NAME_BYTES = 256;
/** What the file may say it holds once opened. */
const MAX_OPENED_BYTES = 150 * 1024 * 1024;
const MAX_TYPES_BYTES = 1024 * 1024;
const MAX_TYPES_PACKED_BYTES = 256 * 1024;
/** Deflate packs at most 1032 bytes into one: an entry that says more is lying. */
const MAX_RATIO = 1032;
/** After an entry written as a stream: at most a data descriptor. Less than any header needs. */
const MAX_GAP_BYTES = 24;
/** Flag bits: encrypted, strong encryption, hidden headers. */
const ENCRYPTED_FLAGS = 0x2041;
const STREAMED_FLAG = 0x8;
/** A letter, digit, dot or slash written as %XX, which no program needs. */
const CODED_LETTER = /%(?:2[def]|3[0-9]|[46][1-9a-f]|[57][0-9a]|5[cf]|00)/i;
const TYPES_NAME = '[content_types].xml';

interface Entry {
  /** Lower case: part names do not differ by case. */
  name: string;
  method: number;
  packed: number;
  opened: number;
  offset: number;
  dataStart: number;
}

function endRecord(bytes: Buffer): number {
  const at = bytes.lastIndexOf(END);
  // The last one, which must end the file: whatever follows it, or a second one, is refused.
  need(at >= 0 && at + 22 <= bytes.length);
  need(at + 22 + bytes.readUInt16LE(at + 20) === bytes.length);
  return at;
}

function entryName(raw: Buffer): string {
  need(raw.length >= 1 && raw.length <= MAX_NAME_BYTES);
  let name: string;
  try {
    name = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw);
  } catch {
    throw new Refused('damaged');
  }
  // eslint-disable-next-line no-control-regex -- control characters have no place in a part name
  need(!/[\x00-\x1f\x7f]/.test(name));
  // Older .NET programs write folders with a backslash: every check below sees one kind of slash.
  name = name.replaceAll('\\', '/');
  need(!name.startsWith('/'));
  need(!name.split('/').includes('..'));
  // A part cut in pieces, like a coded letter, would hide a name.
  need(!CODED_LETTER.test(name) && !name.toLowerCase().endsWith('.piece'));
  return name.toLowerCase();
}

/** Zip64 sizes beside a local header that has none of its own, as some programs write. */
function zip64Sizes(extra: Buffer): [opened: number, packed: number] | undefined {
  for (let at = 0; at + 4 <= extra.length;) {
    const size = extra.readUInt16LE(at + 2);
    if (extra.readUInt16LE(at) === 1) {
      if (size < 16 || at + 20 > extra.length) return undefined;
      const [opened, packed] = [extra.readBigUInt64LE(at + 4), extra.readBigUInt64LE(at + 12)];
      return opened > 0xffffffffn || packed > 0xffffffffn
        ? undefined
        : [Number(opened), Number(packed)];
    }
    at += 4 + size;
  }
  return undefined;
}

/** Where the entry's data starts, once its own header says the same as the directory. */
function dataStart(
  bytes: Buffer,
  directory: number,
  entry: Omit<Entry, 'dataStart'>,
  rawName: Buffer,
): number {
  const { offset } = entry;
  need(offset + 30 <= directory && bytes.readUInt32LE(offset) === LOCAL);
  const flags = bytes.readUInt16LE(offset + 6);
  need((flags & ENCRYPTED_FLAGS) === 0, 'password');
  need(bytes.readUInt16LE(offset + 8) === entry.method);
  const nameLength = bytes.readUInt16LE(offset + 26);
  const nameEnd = offset + 30 + nameLength;
  const start = nameEnd + bytes.readUInt16LE(offset + 28);
  need(start + entry.packed <= directory);
  need(bytes.subarray(offset + 30, nameEnd).equals(rawName));
  let packed = bytes.readUInt32LE(offset + 18);
  let opened = bytes.readUInt32LE(offset + 22);
  if (packed === 0xffffffff && opened === 0xffffffff) {
    const sizes = zip64Sizes(bytes.subarray(nameEnd, start));
    need(sizes !== undefined);
    [opened, packed] = sizes;
  }
  // Written as a stream (Google Docs, many libraries): the sizes come after the data, zero here.
  const streamed = (flags & STREAMED_FLAG) !== 0;
  need(packed === entry.packed || (streamed && packed === 0));
  need(opened === entry.opened || (streamed && opened === 0));
  return start;
}

function entriesOf(bytes: Buffer): Entry[] {
  const end = endRecord(bytes);
  const count = bytes.readUInt16LE(end + 10);
  const directory = bytes.readUInt32LE(end + 16);
  need(bytes.readUInt32LE(end + 4) === 0 && bytes.readUInt16LE(end + 8) === count);
  // No zip64: a file of at most 10 MB never needs it, and its records would sit in between.
  need(directory + bytes.readUInt32LE(end + 12) === end);
  need(count >= 1);
  need(count <= MAX_ENTRIES, 'too_large');
  const entries: Entry[] = [];
  const names = new Set<string>();
  let total = 0;
  let at = directory;
  for (let index = 0; index < count; index++) {
    need(at + 46 <= end && bytes.readUInt32LE(at) === CENTRAL);
    need((bytes.readUInt16LE(at + 8) & ENCRYPTED_FLAGS) === 0, 'password');
    const nameLength = bytes.readUInt16LE(at + 28);
    const next = at + 46 + nameLength + bytes.readUInt16LE(at + 30) + bytes.readUInt16LE(at + 32);
    need(next <= end && bytes.readUInt16LE(at + 34) === 0);
    const rawName = bytes.subarray(at + 46, at + 46 + nameLength);
    const entry = {
      name: entryName(rawName),
      method: bytes.readUInt16LE(at + 10),
      packed: bytes.readUInt32LE(at + 20),
      opened: bytes.readUInt32LE(at + 24),
      offset: bytes.readUInt32LE(at + 42),
    };
    need(!names.has(entry.name));
    names.add(entry.name);
    need(entry.method === 0 ? entry.packed === entry.opened : entry.method === 8);
    need(!entry.name.endsWith('/') || entry.opened === 0);
    total += entry.opened;
    need(total <= MAX_OPENED_BYTES, 'too_large');
    need(entry.opened <= (entry.packed + 1) * MAX_RATIO);
    entries.push({ ...entry, dataStart: dataStart(bytes, directory, entry, rawName) });
    at = next;
  }
  need(at === end);
  // The entries fill the file from its start: none overlaps another (a bomb), and nothing hides.
  let reached = 0;
  let room = 0;
  for (const entry of [...entries].sort((a, b) => a.offset - b.offset)) {
    need(entry.offset >= reached && entry.offset - reached <= room);
    reached = entry.dataStart + entry.packed;
    room = MAX_GAP_BYTES;
  }
  need(directory >= reached && directory - reached <= room);
  return entries;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function attributeText(raw: string): string {
  return raw.replace(/&([^;&]{0,10};?)/g, (_whole, body: string) => {
    const code = /^#(?:x([0-9a-f]{1,6})|([0-9]{1,7}));$/i.exec(body);
    const char = code
      ? String.fromCodePoint(
          Math.min(0x10ffff, parseInt(code[1] ?? code[2]!, code[1] === undefined ? 10 : 16)),
        )
      : ENTITIES[body.slice(0, -1)];
    need(char !== undefined && body.endsWith(';'));
    return char;
  });
}

interface ContentTypes {
  typeOf(name: string): string | undefined;
}

/** Reads `[Content_Types].xml` in one pass. Anything it does not expect refuses the file. */
function contentTypes(xml: string): ContentTypes {
  const byName = new Map<string, string>();
  const byExtension = new Map<string, string>();
  const skip = (from: number, mark: string): number => {
    const found = xml.indexOf(mark, from);
    need(found >= 0);
    return found + mark.length;
  };
  for (let at = xml.indexOf('<'); at >= 0; at = xml.indexOf('<', at)) {
    if (xml.startsWith('<!--', at)) at = skip(at + 4, '-->');
    else if (xml.startsWith('<?', at)) at = skip(at + 2, '?>');
    else if (xml.startsWith('</', at)) at = skip(at + 2, '>');
    else {
      const open = /<(?:[\w.-]+:)?([\w.-]+)/y;
      open.lastIndex = at;
      const element = open.exec(xml);
      need(element !== null);
      const attributes = new Map<string, string>();
      const attribute = /\s+([^\s=<>"'/]+)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/y;
      attribute.lastIndex = open.lastIndex;
      let after = open.lastIndex;
      for (let found = attribute.exec(xml); found !== null; found = attribute.exec(xml)) {
        need(!attributes.has(found[1]!));
        attributes.set(found[1]!, attributeText(found[2] ?? found[3]!));
        after = attribute.lastIndex;
      }
      const close = /\s*\/?>/y;
      close.lastIndex = after;
      need(close.test(xml));
      at = close.lastIndex;
      const [map, key] =
        element[1] === 'Override'
          ? [byName, attributes.get('PartName')?.replace(/^\//, '')]
          : element[1] === 'Default'
            ? [byExtension, attributes.get('Extension')]
            : [undefined, undefined];
      if (map === undefined) continue;
      const type = attributes.get('ContentType')?.trim().toLowerCase();
      need(key !== undefined && type !== undefined && !map.has(key.toLowerCase()));
      need(!CODED_LETTER.test(key));
      map.set(key.toLowerCase(), type);
    }
  }
  return {
    typeOf: (name) => byName.get(name) ?? byExtension.get(name.slice(name.lastIndexOf('.') + 1)),
  };
}

function readTypes(bytes: Buffer, entries: Entry[]): ContentTypes | undefined {
  const entry = entries.find(({ name }) => name === TYPES_NAME);
  if (entry === undefined) return undefined;
  need(entry.opened <= MAX_TYPES_BYTES && entry.packed <= MAX_TYPES_PACKED_BYTES);
  const packed = bytes.subarray(entry.dataStart, entry.dataStart + entry.packed);
  let xml: string;
  try {
    const opened =
      entry.method === 0 ? packed : inflateRawSync(packed, { maxOutputLength: MAX_TYPES_BYTES });
    need(opened.length === entry.opened);
    xml = new TextDecoder('utf-8', { fatal: true }).decode(opened);
  } catch {
    throw new Refused('damaged');
  }
  return contentTypes(xml);
}

/** Binary parts of ordinary spreadsheets and documents: a printer's settings, an add-in's notes. */
const PLAIN_BIN = /^(?:printersettings|customproperty)\d*\.bin$/;

function refuseUnsafeParts(entries: Entry[], types: ContentTypes, kind: Kind | undefined): void {
  // Only types a part really has: SheetJS lists the .xlsb type in every file, used or not.
  const used = new Set(entries.map(({ name }) => types.typeOf(name) ?? ''));
  const has = (word: string) => [...used].some((type) => type.includes(word));
  // .xlsb, whose type says "macroEnabled" whether it has any or not.
  need(!has('sheet.binary.macroenabled.main'), 'other_format');
  let charts = 0;
  let chartData = 0;
  let macros = has('vbaproject') || has('vbadata') || has('macrosheet') || has('macroenabled');
  let controls = has('activex');
  let inside = has('oleobject');
  for (const { name } of entries) {
    const folders = name.split('/');
    const base = folders.pop()!;
    macros ||= /^vba(?:project|data)/.test(base) || folders.includes('macrosheets');
    controls ||= folders.includes('activex');
    if (/^word\/charts\/chart[^/]*\.xml$/.test(name)) charts++;
    if (folders.includes('embeddings') && base !== '') {
      if (kind === 'docx' && base.endsWith('.xlsx')) chartData++;
      else inside = true;
    } else if (base.endsWith('.bin') && !PLAIN_BIN.test(base)) inside = true;
  }
  need(!macros, 'macros');
  need(!controls, 'controls');
  // Word keeps each chart's numbers in a small .xlsx of its own. Any more are files put inside.
  need(!inside && chartData <= charts, 'file_inside');
  need(!has('.template.main'), 'template');
}

const WORD_NAME = /\.do(?:c|t)[xm]?$/;
const EXCEL_NAME = /\.xl(?:s|t|a)[xmb]?$/;

/** Undefined when the bytes are neither a zip nor an old Office file. */
export function checkOffice(bytes: Buffer, name: string): OfficeCheck | undefined {
  const zip = bytes.length >= 4 && bytes.readUInt32LE(0) === LOCAL;
  if (!zip && !bytes.subarray(0, OLE.length).equals(OLE)) return undefined;
  const lower = name.trim().toLowerCase();
  const named: Kind | undefined = WORD_NAME.test(lower)
    ? 'docx'
    : EXCEL_NAME.test(lower)
      ? 'xlsx'
      : undefined;
  let kind: Kind | undefined;
  try {
    if (!zip) throw new Refused(bytes.includes(ENCRYPTED_PACKAGE) ? 'password' : 'other_format');
    const entries = entriesOf(bytes);
    const types = readTypes(bytes, entries);
    need(types !== undefined);
    const mains = (['docx', 'xlsx'] as const).filter((each) =>
      entries.some((entry) => types.typeOf(entry.name) === MAIN[each]),
    );
    if (mains.length === 1) kind = mains[0];
    refuseUnsafeParts(entries, types, kind ?? named);
    need(kind !== undefined);
    need(named === undefined || named === kind, 'wrong_name');
    return { mimeType: MIME[kind] };
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    // Some other zip (or an old file of another program) is just a type Twring does not carry.
    const shown = named ?? kind;
    return {
      refusal: shown && sentence(error.reason, shown, kind ?? shown),
    };
  }
}
