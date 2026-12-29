import { inflateRawSync } from 'node:zlib';

import type { FileMimeType } from '@twring/contracts';

/**
 * Checks that a file is a plain Word (.docx) or Excel (.xlsx) file (ADR-072). Both are zip files.
 * The bytes are hostile input: every offset and length is range-checked before use, nothing is
 * written to disk, and only what decides is opened, within the caps of `Budget`: the content types,
 * the relationships, links to other workbooks, and the workbooks Word keeps for its charts.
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
  | 'linked'
  | 'outside_template'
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
    case 'linked':
      return `This ${app} file brings in things from outside it when it is opened, so it can't be sent. Remove those links and try again.`;
    case 'outside_template':
      // "Save as" would keep the template, so a new document needs the text copied.
      return `This ${app} file uses a template from another place, so it can't be sent. Save a copy as PDF and send that, or copy the text into a new document.`;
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
/** A workbook with 1,900 sheets has about 330 KB. */
const MAX_TYPES_BYTES = 512 * 1024;
/** A sheet with the most web links Excel allows (65,530) has 13 MB of relationships. */
const MAX_RELS_BYTES = 15 * 1024 * 1024;
/** Word's settings have a handful. */
const MAX_SETTINGS_RELS_BYTES = 256 * 1024;
/** An attribute that is read. Web addresses, which may be longer, are not. */
const MAX_VALUE_CHARS = 4096;
const MAX_ATTRIBUTES = 64;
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

/** What one file may cost to check, the workbooks of its charts included. */
interface Budget {
  xmlBytes: number;
  /** Of those, characters read one element at a time: all but plain web links. */
  elementChars: number;
  elements: number;
  workbookBytes: number;
  workbooks: number;
  parts: number;
}
const newBudget = (): Budget => ({
  xmlBytes: 16 * 1024 * 1024,
  elementChars: 3 * 1024 * 1024,
  elements: 20_000,
  workbookBytes: 16 * 1024 * 1024,
  workbooks: 200,
  parts: 6_000,
});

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

function entriesOf(bytes: Buffer, budget: Budget): Entry[] {
  const end = endRecord(bytes);
  const count = bytes.readUInt16LE(end + 10);
  const directory = bytes.readUInt32LE(end + 16);
  need(bytes.readUInt32LE(end + 4) === 0 && bytes.readUInt16LE(end + 8) === count);
  // No zip64: a file of at most 10 MB never needs it, and its records would sit in between.
  need(directory + bytes.readUInt32LE(end + 12) === end);
  need(count >= 1);
  budget.parts -= count;
  need(count <= MAX_ENTRIES && budget.parts >= 0, 'too_large');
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
    need(!bytes.subarray(reached, entry.offset).includes(END));
    reached = entry.dataStart + entry.packed;
    room = MAX_GAP_BYTES;
  }
  need(directory >= reached && directory - reached <= room);
  need(!bytes.subarray(reached, directory).includes(END));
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

/** One part's bytes. It must open to exactly the size it states. */
function openPart(bytes: Buffer, entry: Entry, cap: number): Buffer {
  need(entry.opened <= cap, 'too_large');
  const packed = bytes.subarray(entry.dataStart, entry.dataStart + entry.packed);
  if (entry.method === 0) return packed;
  let opened: Buffer;
  try {
    opened = inflateRawSync(packed, { maxOutputLength: Math.max(1, entry.opened) });
  } catch {
    throw new Refused('damaged');
  }
  need(opened.length === entry.opened);
  return opened;
}

function xmlText(opened: Buffer): string {
  let xml: string;
  try {
    xml = new TextDecoder('utf-8', { fatal: true }).decode(opened);
  } catch {
    throw new Refused('damaged');
  }
  // Another encoding would make Office read other words here than this does.
  if (xml.startsWith('<?xml')) {
    const declaration = xml.slice(0, 300).split('?>', 1)[0]!;
    need(declaration.length < 300);
    const encoding = /\sencoding\s*=\s*["']([^"']*)/.exec(declaration)?.[1];
    need(encoding === undefined || /^(?:utf-8|us-ascii|iso-8859-1|windows-1252)$/i.test(encoding));
  }
  return xml;
}

function openXml(bytes: Buffer, entry: Entry, cap: number, budget: Budget): string {
  budget.xmlBytes -= entry.opened;
  need(budget.xmlBytes >= 0, 'too_large');
  return xmlText(openPart(bytes, entry, cap));
}

interface Element {
  prefix: string | undefined;
  name: string;
  /** How many elements it is inside. */
  depth: number;
  has(attribute: string): boolean;
  /** An attribute as Office reads it; undefined when it is not there. */
  value(attribute: string): string | undefined;
}

/** A web link as programs write it. Passed over quickly, because a sheet can have thousands. */
const WEB_LINK =
  /<Relationship(?: (?:Id|TargetMode)="\w{1,64}"| Target="[^"<]*"){0,3} Type="http:\/\/[\w./]{1,80}\/hyperlink"(?: (?:Id|TargetMode)="\w{1,64}"| Target="[^"<]*"){0,3} ?\/>/y;

/** The elements of an XML part, in one pass, if asked without plain web links. Anything unexpected refuses the file. */
function* elementsOf(xml: string, budget: Budget, skipWebLinks = false): Generator<Element, void> {
  const skip = (from: number, mark: string): number => {
    const found = xml.indexOf(mark, from);
    need(found >= 0);
    return found + mark.length;
  };
  let depth = 0;
  for (let at = xml.indexOf('<'); at >= 0; at = xml.indexOf('<', at)) {
    WEB_LINK.lastIndex = at;
    if (skipWebLinks && WEB_LINK.test(xml)) {
      at = WEB_LINK.lastIndex;
      continue;
    }
    need(--budget.elements >= 0, 'too_large');
    if (xml.startsWith('<!--', at)) at = skip(at + 4, '-->');
    else if (xml.startsWith('<?', at)) at = skip(at + 2, '?>');
    else if (xml.startsWith('</', at)) {
      at = skip(at + 2, '>');
      need(--depth >= 0);
    } else {
      const open = /<(?:([\w.-]+):)?([\w.-]+)/y;
      open.lastIndex = at;
      const element = open.exec(xml);
      need(element !== null);
      const attributes = new Map<string, string>();
      const attribute = /\s+([^\s=<>"'/]+)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/y;
      attribute.lastIndex = open.lastIndex;
      let after = open.lastIndex;
      for (let found = attribute.exec(xml); found !== null; found = attribute.exec(xml)) {
        need(!attributes.has(found[1]!) && attributes.size < MAX_ATTRIBUTES);
        attributes.set(found[1]!, found[2] ?? found[3]!);
        after = attribute.lastIndex;
      }
      const close = /\s*(\/?)>/y;
      close.lastIndex = after;
      const end = close.exec(xml);
      need(end !== null);
      budget.elementChars -= close.lastIndex - at;
      need(budget.elementChars >= 0, 'too_large');
      at = close.lastIndex;
      yield {
        prefix: element[1],
        name: element[2]!,
        depth,
        has: (key) => attributes.has(key),
        value: (key) => {
          const raw = attributes.get(key);
          need(raw === undefined || raw.length <= MAX_VALUE_CHARS);
          return raw === undefined ? undefined : attributeText(raw);
        },
      };
      if (end[1] === '') depth++;
    }
  }
}

interface ContentTypes {
  typeOf(name: string): string | undefined;
}

const TYPES_NAMESPACE = 'http://schemas.openxmlformats.org/package/2006/content-types';

function readTypes(bytes: Buffer, entries: Entry[], budget: Budget): ContentTypes | undefined {
  const entry = entries.find(({ name }) => name === TYPES_NAME);
  if (entry === undefined) return undefined;
  const byName = new Map<string, string>();
  const byExtension = new Map<string, string>();
  let root = false;
  for (const element of elementsOf(openXml(bytes, entry, MAX_TYPES_BYTES, budget), budget)) {
    // Office skips an element of another namespace: one here would say what Office never reads.
    // (SheetJS names two more namespaces on the root and uses neither.)
    need(element.prefix === undefined);
    if (element.depth === 0) {
      need(!root && element.name === 'Types' && element.value('xmlns') === TYPES_NAMESPACE);
      root = true;
      continue;
    }
    need(element.depth === 1 && !element.has('xmlns'));
    const type = element.value('ContentType')?.trim().toLowerCase();
    let key: string | undefined;
    if (element.name === 'Override') {
      key = element.value('PartName');
      need(key !== undefined && key.startsWith('/'));
      key = key.slice(1);
    } else {
      need(element.name === 'Default');
      key = element.value('Extension');
    }
    const map = element.name === 'Override' ? byName : byExtension;
    need(key !== undefined && type !== undefined && !map.has(key.toLowerCase()));
    need(!CODED_LETTER.test(key));
    map.set(key.toLowerCase(), type);
  }
  need(root);
  return {
    typeOf: (name) => byName.get(name) ?? byExtension.get(name.slice(name.lastIndexOf('.') + 1)),
  };
}

/** Links to another workbook: Excel shows the saved numbers and asks before it reads the other. */
const WORKBOOK_LINKS = new Set([
  'externallinkpath',
  'externallinklongpath',
  'xlpathmissing',
  'xlstartup',
  'xlalternatestartup',
  'xllibrary',
]);

/** A path on the person's own disk, where Word notes its template; never a server or the web. */
function onLocalDisk(target: string): boolean {
  let path: string;
  try {
    path = decodeURIComponent(target);
  } catch {
    path = target; // a plain path with a percent sign in it
  }
  // eslint-disable-next-line no-control-regex -- Windows drops some of these from an address
  if (/[\x00-\x1f?*]|%(?:2f|5c)/i.test(path)) return false;
  path = path.trim().replaceAll('\\', '/');
  const file = /^file:/i.test(path);
  if (file) path = path.slice(5).replace(/^\/\/(?:localhost(?=\/)|(?=\/))/i, '');
  // An address further on, as in "C:/a!x-usc:https://...", is one Office may fetch.
  if (path.startsWith('//') || path.includes('://')) return false;
  // C:/ or /C:/, or no scheme. (An old Mac path has colons: "/Macintosh HD:Users:...".)
  return /^\/?[a-z]:/i.test(path) || path.startsWith('/') || !/^[a-z][a-z0-9+.-]*:/i.test(path);
}

/** The part a relationship of a part in `folder` points at, named as `Entry` names it. */
function partAt(folder: string, target: string): string {
  const slashes = target.replaceAll('\\', '/').toLowerCase();
  const path = slashes.startsWith('/') ? [] : folder.split('/');
  for (const step of slashes.split('/')) {
    if (step === '..') path.pop();
    else if (step !== '' && step !== '.') path.push(step);
  }
  return path.filter((step) => step !== '').join('/');
}

const SETTINGS_TYPE = 'wordprocessingml.settings+xml';
const WORKBOOK_LINK_TYPE = 'externallink+xml';
/** Parts Office finds by a relationship, whatever their name, and that this check finds by type. */
const TYPE_BY_KIND = new Map([
  ['settings', SETTINGS_TYPE],
  ['externallink', WORKBOOK_LINK_TYPE],
]);

/** Refuses what a file would fetch or open from outside it, other than what Office asks about. */
function refuseLinks(bytes: Buffer, entries: Entry[], types: ContentTypes, budget: Budget): void {
  const names = new Set(entries.map(({ name }) => name));
  const isType = (name: string, type: string) => types.typeOf(name)?.includes(type) === true;
  for (const entry of entries) {
    const { name } = entry;
    if (name.endsWith('.rels')) {
      const source = name.replace(/(^|\/)_rels\/([^/]*)\.rels$/, '$1$2');
      const folder = source.slice(0, Math.max(0, source.lastIndexOf('/')));
      // Word takes its template from here by number and does not look at the kind.
      const settings = isType(source, SETTINGS_TYPE) || /(?:^|\/)settings\.xml$/.test(source);
      const workbookLink =
        name.startsWith('xl/externallinks/_rels/') && isType(source, WORKBOOK_LINK_TYPE);
      // A chart pasted from Excel "with a link" names the workbook its numbers came from.
      const chart = name.startsWith('word/charts/_rels/');
      const xml = openXml(
        bytes,
        entry,
        settings ? MAX_SETTINGS_RELS_BYTES : MAX_RELS_BYTES,
        budget,
      );
      for (const element of elementsOf(xml, budget, !settings)) {
        if (element.name === 'Relationships') continue;
        need(element.name === 'Relationship');
        const type = element.value('Type')?.trim().toLowerCase();
        need(type !== undefined && element.has('Target'));
        const kind = type.slice(type.lastIndexOf('/') + 1);
        if (kind === 'hyperlink' && !settings) continue;
        const target = element.value('Target')!.trim();
        const mode = element.value('TargetMode') ?? 'Internal';
        // An address counts as outside whatever the mode says.
        if (mode === 'Internal' && !/^(?:[a-z][a-z0-9+.-]*:|[\\/]{2})/i.test(target)) {
          // Another document, or a web page, that Word reads into this one.
          need(kind !== 'afchunk', 'file_inside');
          const expected = TYPE_BY_KIND.get(kind);
          const part = partAt(folder, target);
          need(expected === undefined || (names.has(part) && isType(part, expected)));
          continue;
        }
        const web = /^https?:\/\//i.test(target);
        const local = onLocalDisk(target);
        if (kind === 'attachedtemplate') need(local, 'outside_template');
        else if (kind === 'oleobject')
          need((local && !PROGRAM.test(target.split('!', 1)[0]!)) || (chart && web), 'linked');
        else if (settings) need(local, 'linked');
        else if (kind === 'image') need(web || local, 'linked');
        else need(workbookLink && WORKBOOK_LINKS.has(kind), 'linked');
      }
    } else if (isType(name, WORKBOOK_LINK_TYPE) || /^xl\/externallinks\/[^/]*\.xml$/.test(name))
      refuseProgramLink(bytes, entry, budget);
  }
}

/** A "link to a workbook" part can instead talk to a program (DDE) or an object (OLE). */
function refuseProgramLink(bytes: Buffer, entry: Entry, budget: Budget): void {
  const xml = openXml(bytes, entry, MAX_OPENED_BYTES, budget);
  // Searched whole, because Excel would read one after a long comment too.
  need(!/[<:](?:dde|ole)Link[\s/>]/.test(xml), 'linked');
  const first = elementsOf(xml, budget);
  need(nextName(first) === 'externalLink' && nextName(first) === 'externalBook', 'linked');
}
const nextName = (elements: Iterator<Element, void>): string | undefined => {
  const next = elements.next();
  return next.done === true ? undefined : next.value.name;
};

/** Binary parts of ordinary spreadsheets and documents: a printer's settings, an add-in's notes. */
const PLAIN_BIN = /^(?:printersettings|customproperty)\d*\.bin$/;

/** Parts nobody's document needs, whatever type they claim. */
const PROGRAM = /\.(?:exe|dll|js|vbs|ps1|bat|cmd|hta|lnk|scr|msi|jar|rtf|x?html?|mht(?:ml)?)[. ]*$/;

/** Refuses what a part's name or type gives away; returns the workbooks of a document's charts. */
function refuseUnsafeParts(entries: Entry[], types: ContentTypes, kind: Kind | undefined): Entry[] {
  // Only types a part really has: SheetJS lists the .xlsb type in every file, used or not.
  const used = new Set(entries.map(({ name }) => types.typeOf(name) ?? ''));
  const has = (word: string) => [...used].some((type) => type.includes(word));
  // .xlsb, whose type says "macroEnabled" whether it has any or not.
  need(!has('sheet.binary.macroenabled.main'), 'other_format');
  let charts = 0;
  const chartData: Entry[] = [];
  let macros = has('vbaproject') || has('vbadata') || has('macrosheet') || has('macroenabled');
  let controls = has('activex');
  let inside = ['oleobject', '/rtf', 'html', 'message/rfc822'].some(has);
  for (const entry of entries) {
    const { name } = entry;
    const folders = name.split('/');
    const base = folders.pop()!;
    macros ||= /^vba(?:project|data)/.test(base) || folders.includes('macrosheets');
    controls ||= folders.includes('activex');
    if (/^word\/charts\/chart[^/]*\.xml$/.test(name)) charts++;
    if (folders.includes('embeddings') && base !== '') {
      if (kind === 'docx' && base.endsWith('.xlsx')) chartData.push(entry);
      else inside = true;
    } else if (PROGRAM.test(base) || (base.endsWith('.bin') && !PLAIN_BIN.test(base)))
      inside = true;
  }
  need(!macros, 'macros');
  need(!controls, 'controls');
  // Word keeps each chart's numbers in a small .xlsx of its own. Any more are files put inside.
  need(!inside && chartData.length <= charts, 'file_inside');
  need(!has('.template.main'), 'template');
  return chartData;
}

/** Each must itself be a workbook that could be sent: anything can be named .xlsx. */
function refuseUnsafeWorkbooks(bytes: Buffer, workbooks: Entry[], budget: Budget): void {
  for (const entry of workbooks) {
    budget.workbookBytes -= entry.opened;
    need(--budget.workbooks >= 0 && budget.workbookBytes >= 0, 'too_large');
    const workbook = openPart(bytes, entry, MAX_OPENED_BYTES);
    try {
      const parts = entriesOf(workbook, budget);
      const types = readTypes(workbook, parts, budget);
      // One level only: a workbook has no charts' workbooks of its own.
      need(types !== undefined && kindOf(parts, types) === 'xlsx');
      refuseUnsafeParts(parts, types, 'xlsx');
      refuseLinks(workbook, parts, types, budget);
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      throw new Refused(error.reason === 'too_large' ? 'too_large' : 'file_inside');
    }
  }
}

function kindOf(entries: Entry[], types: ContentTypes): Kind | undefined {
  const kinds = (['docx', 'xlsx'] as const).filter((each) =>
    entries.some((entry) => types.typeOf(entry.name) === MAIN[each]),
  );
  return kinds.length === 1 ? kinds[0] : undefined;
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
    const budget = newBudget();
    const entries = entriesOf(bytes, budget);
    const types = readTypes(bytes, entries, budget);
    need(types !== undefined);
    kind = kindOf(entries, types);
    const workbooks = refuseUnsafeParts(entries, types, kind ?? named);
    need(kind !== undefined);
    need(named === undefined || named === kind, 'wrong_name');
    refuseLinks(bytes, entries, types, budget);
    refuseUnsafeWorkbooks(bytes, workbooks, budget);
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
