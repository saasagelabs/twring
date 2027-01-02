import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';

import { MAX_FILE_BYTES, OFFICE_MIME_TYPES } from '@twring/contracts';
import { describe, expect, it } from 'vitest';

import { checkOffice } from './office';
import { checkFile } from './sniff';

const SAMPLES = join(__dirname, 'office-samples');
const sample = (name: string) => readFileSync(join(SAMPLES, name));
const [DOCX, XLSX] = OFFICE_MIME_TYPES;

interface Part {
  name: string;
  data?: Buffer | string;
  stored?: boolean;
  flags?: number;
  localFlags?: number;
  /** Written over the true opened size, in both headers. */
  opened?: number;
  localName?: string;
  /** Points the directory at another entry's data. */
  offset?: number;
}
/**
 * How long a check takes, in ms. Whatever else the machine is doing can only add time, so a run that
 * took too long is measured again: a check that is really too slow is too slow every time.
 */
function timeOf(limit: number, check: () => void): number {
  let best = Infinity;
  for (let run = 0; run < 3 && best >= limit; run++) {
    const started = performance.now();
    check();
    best = Math.min(best, performance.now() - started);
  }
  return best;
}
/** A zip written by hand, so that each field can lie. */
function zip(parts: Part[], tail: { comment?: Buffer; count?: number } = {}): Buffer {
  const bodies: Buffer[] = [];
  const directory: Buffer[] = [];
  let at = 0;
  for (const part of parts) {
    const data = Buffer.from(part.data ?? '');
    const packed = part.stored ? data : deflateRawSync(data);
    const [name, localName] = [part.name, part.localName ?? part.name].map((n) => Buffer.from(n));
    const fields = Buffer.alloc(26);
    fields.writeUInt16LE(20, 0);
    fields.writeUInt16LE(part.flags ?? 0, 2);
    fields.writeUInt16LE(part.stored ? 0 : 8, 4);
    fields.writeUInt32LE(crc32(data), 10);
    fields.writeUInt32LE(packed.length, 14);
    fields.writeUInt32LE(part.opened ?? data.length, 18);
    const local = Buffer.from(fields);
    local.writeUInt16LE(part.localFlags ?? part.flags ?? 0, 2);
    local.writeUInt16LE(localName!.length, 22);
    fields.writeUInt16LE(name!.length, 22);
    const rest = Buffer.alloc(14);
    rest.writeUInt32LE(part.offset ?? at, 10);
    const body = Buffer.concat([Buffer.from('504b0304', 'hex'), local, localName!, packed]);
    bodies.push(body);
    directory.push(Buffer.from('504b01021400', 'hex'), fields, rest, name!);
    at += body.length;
  }
  const central = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.write('504b0506', 'hex');
  end.writeUInt16LE(tail.count ?? parts.length, 8);
  end.writeUInt16LE(tail.count ?? parts.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(at, 16);
  end.writeUInt16LE(tail.comment?.length ?? 0, 20);
  return Buffer.concat([...bodies, central, end, tail.comment ?? Buffer.alloc(0)]);
}
/** The parts of a real file, to build one that differs in a single thing. */
function partsOf(bytes: Buffer): Part[] {
  const parts: Part[] = [];
  let at = bytes.readUInt32LE(bytes.length - 6);
  while (bytes.readUInt32LE(at) === 0x02014b50) {
    const [nameLength, extra] = [bytes.readUInt16LE(at + 28), bytes.readUInt16LE(at + 30)];
    const local = bytes.readUInt32LE(at + 42);
    const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
    const packed = bytes.subarray(start, start + bytes.readUInt32LE(at + 20));
    parts.push({
      name: bytes.toString('utf8', at + 46, at + 46 + nameLength),
      data: bytes.readUInt16LE(at + 10) === 0 ? packed : inflateRawSync(packed),
    });
    at += 46 + nameLength + extra + bytes.readUInt16LE(at + 32);
  }
  return parts;
}
/** A real file with parts put in, replaced, or (given a function) rewritten. */
function edited(
  file: string,
  changes: Record<string, string | Buffer | ((was: string) => string)>,
) {
  const parts = partsOf(sample(file));
  for (const [name, change] of Object.entries(changes)) {
    const part = parts.find((each) => each.name === name);
    if (typeof change === 'function') {
      const was = part!.data!.toString();
      part!.data = change(was);
      expect(part!.data, `${name} did not change`).not.toBe(was);
    } else if (part) part.data = change;
    else parts.push({ name, data: change });
  }
  return zip(parts);
}
const types = (part: string, type: string, more = '') =>
  `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/>` +
  `<Override PartName="/${part}" ContentType="${type}"/>${more}</Types>`;
const word = (extra: Part[] = [], more = ''): Part[] => [
  { name: '[Content_Types].xml', data: types('word/document.xml', `${DOCX}.main+xml`, more) },
  { name: 'word/document.xml', data: '<w/>' },
  ...extra,
];
const excel = (extra: Part[] = [], more = ''): Part[] => [
  { name: '[Content_Types].xml', data: types('xl/workbook.xml', `${XLSX}.main+xml`, more) },
  { name: 'xl/workbook.xml', data: '<w/>' },
  ...extra,
];
const refusal = (bytes: Buffer, name: string) => {
  const found = checkOffice(bytes, name);
  expect(found?.mimeType).toBeUndefined();
  return found?.refusal;
};
const DAMAGED = /not a real (Word|Excel) file, or it is damaged/;

describe('real Word and Excel files', () => {
  it.each([
    ['word.docx', DOCX],
    ['word-chart.docx', DOCX],
    ['python-docx.docx', DOCX],
    ['python-streamed.docx', DOCX],
    ['net-rezip.docx', DOCX],
    ['excel-chart.xlsx', XLSX],
    ['openpyxl.xlsx', XLSX],
    ['java-streamed.xlsx', XLSX],
    ['xlsxwriter-zip64.xlsx', XLSX],
    ['sheetjs-comp.xlsx', XLSX],
    ['excel-links.xlsx', XLSX],
    ['word-template.docx', DOCX],
  ])('takes %s', (name, mimeType) => {
    expect(checkOffice(sample(name), name)).toEqual({ mimeType });
    // A name with no ending, and one in capitals, are fine too.
    expect(checkOffice(sample(name), 'report')).toEqual({ mimeType });
    expect(checkOffice(sample(name), name.toUpperCase())).toEqual({ mimeType });
  });

  it.each([
    ['word.docm', 'word.docm', "This Word file has macros, so it can't be sent."],
    ['word.docm', 'renamed.docx', "This Word file has macros, so it can't be sent."],
    ['excel-xlm.xlsm', 'old.xlsm', "This Excel file has macros, so it can't be sent."],
    ['excel-xlm.xlsm', 'old.xlsx', "This Excel file has macros, so it can't be sent."],
    [
      'excel-word-object.xlsx',
      'a.xlsx',
      "This Excel file has another file inside it, so it can't be sent. Take that file out and try again.",
    ],
    [
      'word.dotx',
      'a.dotx',
      "This is a Word template, so it can't be sent. Save it as .docx and send that.",
    ],
    [
      'excel.xlsb',
      'a.xlsb',
      "Twring can't send this kind of Excel file. Save it as .xlsx and send that.",
    ],
    [
      'word.docx',
      'budget.xlsx',
      'This file is named like an Excel file, but it is a Word file. End its name in .docx and send it again.',
    ],
  ])('refuses %s sent as %s, in plain words', (file, name, said) => {
    expect(refusal(sample(file), name)).toBe(said);
  });

  it('names a password and an old format from the old container', () => {
    const ole = Buffer.concat([Buffer.from('d0cf11e0a1b11ae1', 'hex'), Buffer.alloc(600)]);
    const locked = Buffer.concat([ole, Buffer.from('EncryptedPackage', 'utf16le')]);
    expect(refusal(locked, 'a.xlsx')).toMatch(/^This Excel file has a password/);
    expect(refusal(ole, 'a.doc')).toBe(
      "Twring can't send this kind of Word file. Save it as .docx and send that.",
    );
    expect(checkOffice(ole, 'installer.msi')).toEqual({ refusal: undefined });
  });
});

describe('what is inside', () => {
  it.each<[string, Part[], RegExp]>([
    ['a VBA project', word([{ name: 'word/vbaProject.bin' }]), /macros/],
    ['a VBA project behind a backslash', word([{ name: 'word\\vbaProject.bin' }]), /macros/],
    ['a VBA project in capitals', word([{ name: 'word/VBAPROJECT.BIN' }]), /macros/],
    [
      'a VBA project under another name',
      word(
        [{ name: 'word/x.xml' }],
        '<Override PartName="/word/x.xml" ContentType="application/vnd.ms-office.vbaProject"/>',
      ),
      /macros/,
    ],
    [
      'a type hidden with character codes',
      word(
        [{ name: 'word/x.xml' }],
        "<Override PartName='/word/x.xml' ContentType='application/vnd.ms-office.vba&#80;roject'/>",
      ),
      /macros/,
    ],
    ['a macro sheet', excel([{ name: 'xl/macrosheets/sheet1.xml' }]), /macros/],
    ['ActiveX', word([{ name: 'word/activeX/activeX1.xml' }]), /controls/],
    ['an embedded object', word([{ name: 'word/embeddings/oleObject1.bin' }]), /another file/],
    ['any other binary part', excel([{ name: 'xl/thing.bin' }]), /another file/],
    ['a workbook with no chart', word([{ name: 'word/embeddings/a.xlsx' }]), /another file/],
    ['a percent-coded name', word([{ name: 'word/vba%50roject.bin' }]), DAMAGED],
    [
      'a percent-coded name in the types',
      word(
        [{ name: 'word/x.xml' }],
        '<Override PartName="/word/%78.xml" ContentType="application/vnd.ms-office.vbaProject"/>',
      ),
      DAMAGED,
    ],
    ['a name in pieces', word([{ name: 'word/a.bin/[0].piece' }]), DAMAGED],
  ])('refuses %s', (_what, parts, said) => {
    const name = parts[1]!.name.startsWith('xl/') ? 'a.xlsx' : 'a.docx';
    expect(refusal(zip(parts), name)).toMatch(said);
  });

  it('takes printer settings, and a main part under another name', () => {
    expect(
      checkOffice(zip(excel([{ name: 'xl/printerSettings/printerSettings1.bin' }])), 'a.xlsx'),
    ).toEqual({ mimeType: XLSX });
    const online = [
      { name: '[Content_Types].xml', data: types('word/document2.xml', `${DOCX}.main+xml`) },
      { name: 'word/document2.xml', data: '<w/>' },
    ];
    expect(checkOffice(zip(online), 'a.docx')).toEqual({ mimeType: DOCX });
  });

  it('refuses a plain zip renamed, and leaves other zips to the general answer', () => {
    const plain = zip([{ name: 'a.txt', data: 'hi' }]);
    expect(refusal(plain, 'a.docx')).toMatch(DAMAGED);
    expect(checkOffice(plain, 'a.zip')).toEqual({ refusal: undefined });
    expect(checkFile(plain, 'application/zip', 'a.zip', true).refusal).toBe(
      'Twring can send photos, PDFs, Word, Excel and text files. This file is another type.',
    );
  });

  it.each([
    ['a DOCTYPE', '<!DOCTYPE x [<!ENTITY a "b">]><Types/>'],
    ['an open tag', '<Types><Override PartName="/a"'],
    [
      'a repeated part',
      types('word/document.xml', 'a', '<Override PartName="/WORD/document.xml" ContentType="b"/>'),
    ],
    ['many attributes left open', `<Types ${'a="b" '.repeat(40_000)}`],
    ['many spaces', `<Types${' '.repeat(250_000)}`],
  ])('refuses content types with %s, quickly', (_what, data) => {
    const bytes = zip([{ name: '[Content_Types].xml', data }, { name: 'word/document.xml' }]);
    const check = () => expect(refusal(bytes, 'a.docx')).toMatch(DAMAGED);
    expect(timeOf(500, check)).toBeLessThan(500);
  });
});

const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const rels = (type: string, target: string, mode = ' TargetMode="External"') =>
  `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
  `<Relationship Id="rId1" Type="${type.includes('://') ? type : `${REL}/${type}`}" Target="${target}"${mode}/></Relationships>`;
const BOOK = 'word/embeddings/Microsoft_Excel_Worksheet.xlsx';
const INSIDE = /has another file inside it/;
const LINKED = /brings in things from outside it/;

describe("the workbook behind a chart in Word's own file", () => {
  it('may be any workbook that could be sent', () => {
    for (const file of ['openpyxl.xlsx', 'excel-chart.xlsx', 'excel-links.xlsx'])
      expect(checkOffice(edited('word-chart.docx', { [BOOK]: sample(file) }), 'a.docx')).toEqual({
        mimeType: DOCX,
      });
  });
  it.each<[string, () => Buffer]>([
    ['a program', () => Buffer.concat([Buffer.from('MZ'), Buffer.alloc(500)])],
    ['a workbook with macros', () => sample('excel-xlm.xlsm')],
    ['a document', () => sample('word.docx')],
    ['a document with charts of its own', () => sample('word-chart.docx')],
    ['a workbook with a document in it', () => sample('excel-word-object.xlsx')],
    ['a cut workbook', () => sample('openpyxl.xlsx').subarray(0, 4000)],
    ['nothing', () => Buffer.alloc(0)],
  ])('may not be %s', (_what, book) => {
    expect(refusal(edited('word-chart.docx', { [BOOK]: book() }), 'a.docx')).toMatch(INSIDE);
  });
  it('is bounded: many workbooks, or ones that open large, stop quickly', () => {
    const many = (count: number, book: Buffer) => {
      const changes: Record<string, Buffer | string> = {};
      for (let i = 0; i < count; i++) {
        changes[`word/charts/chart9${i}.xml`] = '<c/>';
        changes[`word/embeddings/b${i}.xlsx`] = book;
      }
      return edited('word-chart.docx', changes);
    };
    const small = sample('openpyxl.xlsx');
    expect(checkOffice(many(100, small), 'a.docx')).toEqual({ mimeType: DOCX });
    const wide = zip(
      excel(Array.from({ length: 1900 }, (_, i) => ({ name: `xl/${i}.xml`, stored: true }))),
    );
    for (const bytes of [many(250, small), many(3, Buffer.alloc(8e6)), many(20, wide)]) {
      const check = () =>
        expect(refusal(bytes, 'a.docx')).toMatch(/too large once|another file inside/);
      expect(timeOf(250, check)).toBeLessThan(250);
    }
  });
});

describe('content types Office would read another way', () => {
  const TYPES = '[Content_Types].xml';
  it.each<[string, (was: string) => string]>([
    [
      'a prefixed element',
      (was) => was.replace('</Types>', '<x:Default Extension="q" ContentType="a/b"/></Types>'),
    ],
    [
      'a prefixed root',
      (was) => was.replace('<Types xmlns=', '<x:Types xmlns:x=').replace('</Types>', '</x:Types>'),
    ],
    [
      'an element of another namespace',
      (was) => was.replace('<Override ', '<Override xmlns="urn:x" '),
    ],
    ['another namespace on the root', (was) => was.replace('2006/content-types', '2006/other')],
    ['a part name with no slash', (was) => was.replace('PartName="/', 'PartName="')],
    ['an element inside another', (was) => was.replace(/(<Override [^>]*)\/>/, '<Foo>$1/></Foo>')],
    ['another encoding', (was) => was.replace('UTF-8', 'UTF-7')],
    [
      'another encoding, far along',
      (was) => was.replace('<?xml', `<?xml${' '.repeat(400)}`).replace('UTF-8', 'UTF-7'),
    ],
  ])('refuses %s', (_what, change) => {
    expect(refusal(edited('word.docx', { [TYPES]: change }), 'a.docx')).toMatch(DAMAGED);
  });
  it('opens at most 512 KB of them, and more than any ordinary file has', () => {
    const more = (count: number) => (was: string) =>
      was.replace(
        '</Types>',
        `${Array.from({ length: count }, (_, i) => `<Override PartName="/xl/worksheets/sheet${i + 100}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>`,
      );
    expect(checkOffice(edited('excel-chart.xlsx', { [TYPES]: more(1900) }), 'a.xlsx')).toEqual({
      mimeType: XLSX,
    });
    expect(refusal(edited('excel-chart.xlsx', { [TYPES]: more(4000) }), 'a.xlsx')).toMatch(
      /too large/,
    );
  });
});

describe('what a file brings in from outside', () => {
  const SETTINGS = 'word/_rels/settings.xml.rels';
  const DOCUMENT = 'word/_rels/document2.xml.rels';
  it.each<[string, string, string]>([
    [
      'a template on this disk',
      'attachedTemplate',
      'file:///C:\\Users\\A%20B\\Templates\\Normal.dotm',
    ],
    ['a template with a percent sign', 'attachedTemplate', 'C:\\Letters 100%\\a.dotx'],
    ['a template on a Mac', 'attachedTemplate', 'file:///Users/a/Library/Normal.dotm'],
    ['a template on this Mac', 'attachedTemplate', 'file://localhost/Users/a/Normal.dotm'],
    ['a template on an old Mac', 'attachedTemplate', 'file:///Macintosh%20HD:Users:a:Normal.dotm'],
    ['a template by its name', 'attachedTemplate', 'Normal.dotm'],
    ['a picture on the web', 'image', 'https://example.com/a.png'],
    ['a web link', 'hyperlink', 'https://example.com/a?b=1&amp;c=2'],
    ['a link to a shared folder', 'hyperlink', 'file:///\\\\server\\share\\a.pdf'],
    ['a very long web link', 'hyperlink', `https://example.com/${'a'.repeat(9000)}`],
    ["Word's broken picture", 'image', 'NULL'],
    ['a picture on this disk', 'image', 'file:///C:\\Pictures\\a.png'],
    ['a pasted link', 'oleObject', 'file:///C:\\Sales\\Book1.xlsx!Sheet1!R1C1:R2C2'],
  ])('allows %s', (_what, type, target) => {
    const bytes = edited('word.docx', { [DOCUMENT]: rels(type, target) });
    expect(checkOffice(bytes, 'a.docx')).toEqual({ mimeType: DOCX });
  });

  it.each<[string, string, string, string?]>([
    ['a template on the web', 'attachedTemplate', 'https://evil.example/a.dotm'],
    ['a template on a server', 'attachedTemplate', '\\\\evil\\a.dotm'],
    ['a template on a server, as an address', 'attachedTemplate', 'file://evil/a.dotm'],
    ['a template on a server, with more slashes', 'attachedTemplate', 'file://///evil/a.dotm'],
    ['a template on a server, with backslashes', 'attachedTemplate', 'file:\\\\evil\\a.dotm'],
    ['a template on a server, coded', 'attachedTemplate', 'file:///%5C%5Cevil%5Ca.dotm'],
    ['a template on a server, coded in XML', 'attachedTemplate', '&#92;&#x5c;evil\\a.dotm'],
    ['a template on a server, as a device', 'attachedTemplate', 'file:///\\??\\UNC\\evil\\a.dotm'],
    ['a template on the web, with a break', 'attachedTemplate', 'ht&#9;tps://evil.example/a.dotm'],
    ['a template on the web, said to be inside', 'attachedTemplate', 'https://evil.example/a', ''],
    [
      'a template on the web, in another case',
      'attachedTemplate',
      'https://evil.example/a',
      ' TargetMode="external"',
    ],
    ['an object', 'oleObject', 'https://evil.example/a.doc'],
    ['an object on this disk', 'oleObject', 'file:///C:\\a.exe'],
    ['an MHTML object', 'oleObject', 'mhtml:https://evil.example/a!x-usc:https://evil.example/a'],
    ['a frame', 'frame', 'https://evil.example/a'],
    ['a part of a document', 'subDocument', 'https://evil.example/a'],
    ['a chunk', 'aFChunk', 'https://evil.example/a'],
    ['a picture on a server', 'image', 'file://evil/a.png'],
    ['a new kind', 'somethingNew', 'https://evil.example/a'],
  ])('refuses %s', (_what, type, target, mode) => {
    for (const name of [SETTINGS, 'word/_rels/header9.xml.rels'])
      expect(refusal(edited('word.docx', { [name]: rels(type, target, mode) }), 'a.docx')).toBe(
        type === 'attachedTemplate'
          ? "This Word file uses a template from another place, so it can't be sent. Save a copy as PDF and send that, or copy the text into a new document."
          : "This Word file brings in things from outside it when it is opened, so it can't be sent. Remove those links and try again.",
      );
  });

  it('in the settings part allows only what is on this disk, whatever kind it says', () => {
    const settings = (type: string, target: string, name = SETTINGS) =>
      edited('word.docx', { [name]: rels(type, target) });
    for (const type of ['mailMergeSource', 'mailMergeHeaderSource', 'attachedTemplate'])
      expect(checkOffice(settings(type, 'file:///C:\\Data\\people.xlsx'), 'a.docx')).toEqual({
        mimeType: DOCX,
      });
    for (const [type, target] of [
      ['hyperlink', 'file://evil/a.dotm'],
      ['hyperlink', 'https://evil.example/a.dotm'],
      ['image', 'https://evil.example/a.dotm'],
      ['externalLinkPath', 'https://evil.example/a.dotm'],
      ['mailMergeSource', '\\\\evil\\people.xlsx'],
    ] as const)
      expect(refusal(settings(type, target), 'a.docx')).toMatch(LINKED);
    // The same part under another name, and one Word would find that says it is something else.
    const renamed = (contentType: string) =>
      edited('word.docx', {
        '[Content_Types].xml': (was) =>
          was.replace(
            '</Types>',
            `<Override PartName="/word/s.xml" ContentType="${contentType}"/></Types>`,
          ),
        'word/s.xml': '<w:settings/>',
        'word/_rels/document.xml.rels': (was) =>
          was.replace(/Target="settings\.xml"/, 'Target="s.xml"'),
        'word/_rels/s.xml.rels': rels('hyperlink', 'https://evil.example/a.dotm'),
      });
    const real = 'application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml';
    expect(refusal(renamed(real), 'a.docx')).toMatch(LINKED);
    expect(refusal(renamed('application/xml'), 'a.docx')).toMatch(DAMAGED);
  });

  it('allows links to other workbooks only where Excel keeps them', () => {
    const LINK_RELS = 'xl/externalLinks/_rels/externalLink1.xml.rels';
    const missing =
      'http://schemas.microsoft.com/office/2006/relationships/xlExternalLinkPath/xlPathMissing';
    for (const [type, target] of [
      ['externalLinkPath', '\\\\server\\share\\a.xlsx'],
      ['externalLinkPath', 'https://example.sharepoint.com/a.xlsx'],
      [missing, 'a.xlsx'],
    ] as const) {
      const link = rels(type, target);
      expect(checkOffice(edited('excel-links.xlsx', { [LINK_RELS]: link }), 'a.xlsx')).toEqual({
        mimeType: XLSX,
      });
      expect(refusal(edited('word.docx', { [DOCUMENT]: link }), 'a.docx')).toMatch(LINKED);
      expect(
        refusal(edited('word.docx', { 'xl/externalLinks/_rels/a.xml.rels': link }), 'a.docx'),
      ).toMatch(LINKED);
    }
  });

  it('refuses a relationship that does not say its kind', () => {
    const typeless = `<Relationships><Relationship Id="rId1" Target="https://evil.example/a" TargetMode="External"/></Relationships>`;
    const twice = typeless.replace('Id="rId1"', 'Id="rId1" Id="rId2"');
    for (const xml of [typeless, twice])
      for (const name of [SETTINGS, DOCUMENT])
        expect(refusal(edited('word.docx', { [name]: xml }), 'a.docx')).toMatch(DAMAGED);
  });

  it('refuses a page or document that Word would read into this one', () => {
    const chunk = (name: string, type = 'aFChunk') =>
      edited('word.docx', { [DOCUMENT]: rels(type, name, ''), [`word/${name}`]: 'hello' });
    for (const name of ['a.htm', 'a.mht', 'a.dat', 'a.txt'])
      expect(refusal(chunk(name), 'a.docx')).toMatch(INSIDE);
    // Under another kind of relationship the part itself gives it away.
    for (const name of ['a.html', 'a.mhtml'])
      expect(refusal(chunk(name, 'hyperlink'), 'a.docx')).toMatch(INSIDE);
  });

  it('allows a chart linked to its workbook, and no other object there', () => {
    const chart = 'word/charts/_rels/chart1.xml.rels';
    const linked = (type: string, target: string) =>
      edited('word-chart.docx', { [chart]: rels(type, target) });
    expect(checkOffice(linked('oleObject', 'file:///C:\\Sales\\a.xlsx'), 'a.docx')).toEqual({
      mimeType: DOCX,
    });
    expect(refusal(linked('oleObject', 'file://evil/a.xlsx'), 'a.docx')).toMatch(LINKED);
    expect(refusal(linked('frame', 'https://evil.example/a'), 'a.docx')).toMatch(LINKED);
  });

  it('refuses rich text put inside, whatever it is called', () => {
    const typed = (was: string) =>
      was.replace(
        '</Types>',
        '<Override PartName="/word/a.dat" ContentType="application/rtf"/></Types>',
      );
    expect(
      refusal(
        edited('word.docx', { '[Content_Types].xml': typed, 'word/a.dat': '{\\rtf1}' }),
        'a.docx',
      ),
    ).toMatch(INSIDE);
  });

  it('refuses a link to a program where a link to a workbook should be', () => {
    const LINK = 'xl/externalLinks/externalLink1.xml';
    const link = (change: (was: string) => string) =>
      edited('excel-links.xlsx', { [LINK]: change });
    const pad = 'x'.repeat(400_000);
    const late = (element: string) => (was: string) =>
      was.replace('</externalLink>', `<!--${pad}-->${element}</externalLink>`);
    for (const change of [
      (was: string) =>
        was.replace(
          /<externalBook.*<\/externalBook>/s,
          '<ddeLink ddeService="cmd" ddeTopic="/c calc"/>',
        ),
      (was: string) =>
        was.replace(
          /<externalBook.*<\/externalBook>/s,
          '<x:oleLink xmlns:x="a" progId="Package"/>',
        ),
      (was: string) => was.replace('</externalBook>', '</externalBook><ddeLink ddeService="cmd"/>'),
      (was: string) =>
        was.replace(/<externalBook.*<\/externalBook>/s, `<!--${pad}--><ddeLink ddeService="cmd"/>`),
      late('<ddeLink ddeService="cmd"/>'),
      late('<oleLink progId="Package"/>'),
      late('<\u00e9:ddeLink ddeService="cmd"/>'),
    ])
      expect(refusal(link(change), 'a.xlsx')).toMatch(LINKED);
    // Under another name it must still say what it is, and then it is searched.
    const moved = (contentType: string) =>
      edited('excel-links.xlsx', {
        '[Content_Types].xml': (was) =>
          was.replace(
            '</Types>',
            `<Override PartName="/xl/a.xml" ContentType="${contentType}"/></Types>`,
          ),
        'xl/a.xml': '<externalLink><ddeLink ddeService="cmd"/></externalLink>',
        'xl/_rels/workbook.xml.rels': (was) =>
          was.replace('externalLinks/externalLink1.xml', '/xl/worksheets/../a.xml'),
      });
    const real = 'application/vnd.openxmlformats-officedocument.spreadsheetml.externalLink+xml';
    expect(refusal(moved(real), 'a.xlsx')).toMatch(LINKED);
    expect(refusal(moved('application/xml'), 'a.xlsx')).toMatch(DAMAGED);
    // A workbook with many saved cells is an ordinary one.
    const cells = Array.from(
      { length: 30_000 },
      (_, i) => `<row r="${i + 2}"><cell r="A${i + 2}"><v>${i}</v></cell></row>`,
    ).join('');
    expect(
      checkOffice(
        link((was) => was.replace('</sheetData>', `${cells}</sheetData>`)),
        'a.xlsx',
      ),
    ).toEqual({ mimeType: XLSX });
  });

  it('reads the links of a sheet full of them, and gives up quickly on more', () => {
    const many = (count: number, link: (i: number) => string) =>
      edited('excel-links.xlsx', {
        'xl/worksheets/_rels/sheet1.xml.rels': `<Relationships>${Array.from({ length: count }, (_, i) => link(i)).join('')}</Relationships>`,
      });
    const web = (i: number) =>
      `<Relationship Id="rId${i}" Type="${REL}/hyperlink" Target="https://shop.example.com/item/${i}" TargetMode="External"/>`;
    const time = (bytes: Buffer) => {
      let found: ReturnType<typeof checkOffice>;
      expect(timeOf(250, () => (found = checkOffice(bytes, 'a.xlsx')))).toBeLessThan(250);
      return found;
    };
    expect(time(many(65_530, web))).toEqual({ mimeType: XLSX });
    expect(time(many(200_000, web))?.refusal).toMatch(/too large/);
    expect(time(many(300_000, () => '<a/>'))?.refusal).toBeDefined();
    expect(
      time(many(65_530, (i) => (i < 65_000 ? web(i) : web(i).replace('hyperlink', 'frame'))))
        ?.refusal,
    ).toMatch(LINKED);
    expect(time(many(1, () => `<Relationship ${'a '.repeat(2_000_000)}`))?.refusal).toMatch(
      DAMAGED,
    );
  });
});

describe('hostile zips', () => {
  const big = { name: 'xl/a.xml', data: Buffer.alloc(200_000) };
  it.each<[string, () => Buffer]>([
    ['bytes after the end', () => Buffer.concat([zip(excel()), Buffer.from('x')])],
    ['bytes before the start', () => Buffer.concat([Buffer.from('PK\x03\x04'), zip(excel())])],
    ['a second end record in the comment', () => zip(excel(), { comment: zip([]) })],
    ['a wrong count', () => zip(excel(), { count: 1 })],
    ['a size that lies', () => zip(excel([{ name: 'xl/a.xml', data: 'hi', opened: 90_000_000 }]))],
    [
      'content types longer than said',
      () => zip([{ ...excel()[0]!, opened: 10 }, ...excel().slice(1)]),
    ],
    ['two entries on one piece of data', () => zip(excel([big, { ...big, offset: 0 }]))],
    [
      'a local name that differs',
      () => zip(excel([{ name: 'xl/ok.xml', localName: 'xl/no.xml' }])),
    ],
    ['the same name twice', () => zip(excel([{ name: 'xl/WORKBOOK.xml' }]))],
    ['a path that climbs', () => zip(excel([{ name: 'xl/../../a.xml' }]))],
    ['an absolute path', () => zip(excel([{ name: '/etc/a.xml' }]))],
    ['a backslash path that climbs', () => zip(excel([{ name: 'xl\\..\\a.xml' }]))],
    ['one name with both slashes', () => zip(excel([{ name: 'xl\\workbook.xml' }]))],
    ['a very long name', () => zip(excel([{ name: `xl/${'a'.repeat(300)}` }]))],
  ])('refuses %s', (_what, make) => {
    expect(refusal(make(), 'a.xlsx')).toMatch(DAMAGED);
  });

  it.each([
    'exe',
    'dll',
    'js',
    'vbs',
    'ps1',
    'bat',
    'cmd',
    'hta',
    'lnk',
    'scr',
    'msi',
    'JAR',
    'exe.',
  ])('refuses a .%s part', (extension) => {
    const bytes = edited('word.docx', { [`word/media/setup.${extension}`]: 'MZ' });
    expect(refusal(bytes, 'a.docx')).toMatch(INSIDE);
    const picture = edited('word.docx', { 'word/media/setup.exe.png': 'x' });
    expect(checkOffice(picture, 'a.docx')).toEqual({ mimeType: DOCX });
  });

  it('refuses a part that opens to another size than it states, and a second end in a gap', () => {
    const parts = partsOf(sample('word.docx'));
    for (const wrong of [-1, 1]) {
      const lying = parts.map((part) =>
        part.name === 'word/_rels/document.xml.rels'
          ? { ...part, opened: part.data!.length + wrong }
          : part,
      );
      expect(refusal(zip(lying), 'a.docx')).toMatch(DAMAGED);
    }
    const bytes = zip(parts);
    const directory = bytes.readUInt32LE(bytes.length - 6);
    const gap = Buffer.alloc(22);
    const withGap = (fill: Buffer) => {
      const made = Buffer.concat([bytes.subarray(0, directory), fill, bytes.subarray(directory)]);
      made.writeUInt32LE(directory + 22, made.length - 6);
      return made;
    };
    expect(checkOffice(withGap(gap), 'a.docx')).toEqual({ mimeType: DOCX });
    gap.write('504b0506', 'hex');
    expect(refusal(withGap(gap), 'a.docx')).toMatch(DAMAGED);
  });

  it('refuses entries that share their data, as a bomb does', () => {
    const parts = excel([big]);
    const start = zip(parts.slice(0, 2)).readUInt32LE(zip(parts.slice(0, 2)).length - 6);
    const bomb = [...parts, ...Array.from({ length: 50 }, () => ({ ...big, offset: start }))];
    const named = bomb.map((part, i) => (i < 3 ? part : { ...part, name: `xl/a${i}.xml` }));
    expect(refusal(zip(named), 'a.xlsx')).toMatch(DAMAGED);
  });

  it('refuses hidden bytes between entries, and says encrypted ones have a password', () => {
    const bytes = zip(excel());
    const end = bytes.length - 22;
    const start = bytes.readUInt32LE(end + 16);
    const hidden = Buffer.concat([
      bytes.subarray(0, start),
      Buffer.alloc(40),
      bytes.subarray(start),
    ]);
    hidden.writeUInt32LE(start + 40, hidden.length - 6);
    expect(refusal(hidden, 'a.xlsx')).toMatch(DAMAGED);
    expect(refusal(zip(excel([{ name: 'xl/a.xml', flags: 1 }])), 'a.xlsx')).toMatch(/password/);
    expect(refusal(zip(excel([{ name: 'xl/a.xml', localFlags: 1 }])), 'a.xlsx')).toMatch(
      /password/,
    );
  });

  it('takes 2,000 parts and refuses 2,001, or more than 150 MB once opened', () => {
    const parts = (n: number) =>
      excel(Array.from({ length: n - 2 }, (_, i) => ({ name: `xl/${i}.xml` })));
    expect(checkOffice(zip(parts(2000)), 'a.xlsx')).toEqual({ mimeType: XLSX });
    expect(refusal(zip(parts(2001)), 'a.xlsx')).toMatch(/too large once it is opened/);
    expect(refusal(zip(excel(), { count: 0xffff }), 'a.xlsx')).toMatch(/too large/); // zip64
    const zeros = Buffer.alloc(80 * 1024 * 1024);
    const bomb = zip(excel([1, 2].map((i) => ({ name: `xl/${i}.xml`, data: zeros }))));
    expect(bomb.length).toBeLessThan(MAX_FILE_BYTES);
    expect(refusal(bomb, 'a.xlsx')).toMatch(/too large once it is opened/);
  });

  it('checks a 10 MB file in well under 50 ms', () => {
    const noise = Buffer.alloc(MAX_FILE_BYTES - 1000);
    for (let i = 0; i < noise.length; i += 4) noise.writeUInt32LE((i * 2654435761) >>> 0, i);
    const bytes = zip(excel([{ name: 'xl/media/a.png', data: noise, stored: true }]));
    expect(bytes.length).toBeLessThanOrEqual(MAX_FILE_BYTES);
    checkOffice(bytes, 'a.xlsx');
    const check = () => expect(checkOffice(bytes, 'a.xlsx')).toEqual({ mimeType: XLSX });
    expect(timeOf(50, check)).toBeLessThan(50);
  });
});

describe('fuzz: always an answer, never a throw or a hang', () => {
  /** Seeded, so a failure can be run again. */
  let seed = 20261229;
  const random = (below: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * below);
  };
  let slowest = 0;
  const answer = (bytes: Buffer, name: string) => {
    let found!: ReturnType<typeof checkFile>;
    slowest = Math.max(
      slowest,
      timeOf(250, () => (found = checkFile(bytes, undefined, name, true))),
    );
    expect(found.type === undefined).toBe(typeof found.refusal === 'string');
    return found;
  };
  const files = readdirSync(SAMPLES);

  it('random bytes behind a zip start', () => {
    for (let round = 0; round < 3000; round++) {
      const bytes = Buffer.from(Array.from({ length: 4 + random(400) }, () => random(256)));
      bytes.write('PK\x03\x04', 'latin1');
      if (bytes.length > 60 && round % 2) bytes.write('PK\x05\x06', bytes.length - 22, 'latin1');
      expect(answer(bytes, 'a.docx').refusal).toBeDefined();
    }
  });

  it('a real file cut anywhere is refused', () => {
    for (const file of files) {
      const bytes = sample(file);
      const step = Math.max(1, Math.floor(bytes.length / 1500));
      for (let end = 4; end < bytes.length; end += end > bytes.length - 700 ? 1 : step)
        expect(answer(bytes.subarray(0, end), file).refusal).toBeDefined();
    }
  });

  it('one changed byte in a real file never makes a refused file pass', () => {
    for (const file of files) {
      const bytes = sample(file);
      const directory = bytes.readUInt32LE(bytes.length - 6);
      const passes = checkOffice(bytes, file)?.mimeType !== undefined;
      for (let round = 0; round < 2500; round++) {
        // Half in the directory, where every byte steers the reader.
        const at = round % 2 ? random(bytes.length) : directory + random(bytes.length - directory);
        const before = bytes[at]!;
        bytes[at] = round % 3 ? before ^ (1 << random(8)) : random(256);
        const found = answer(bytes, file);
        if (!passes) expect(found.type, `${file} at ${at}`).toBeUndefined();
        bytes[at] = before;
      }
    }
    expect(slowest).toBeLessThan(250);
  }, 60_000);
});
