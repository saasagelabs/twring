import { describe, expect, it } from 'vitest';
import { OFFICE_MIME_TYPES } from '@twring/contracts';

import {
  fileCheck,
  filesPreview,
  humanSize,
  pickedType,
  PRIVATE_DOCUMENT_TYPES,
  refusedFileNote,
  typeLabel,
} from './files';

describe('file helpers', () => {
  it('labels types and human sizes', () => {
    expect(typeLabel('image/jpeg')).toBe('JPEG image');
    expect(typeLabel('application/pdf')).toBe('PDF');
    expect(humanSize(10)).toBe('10 B');
    expect(humanSize(1536)).toBe('2 KB');
    expect(humanSize(1258291)).toBe('1.2 MB');
  });
  it('checks size, type, and message count', () => {
    expect(
      fileCheck({ mimeType: 'application/pdf', sizeBytes: 10 * 1024 * 1024 }, 4),
    ).toBeUndefined();
    expect(fileCheck({ mimeType: 'application/pdf', sizeBytes: 10 * 1024 * 1024 + 1 }, 0)).toBe(
      'file_too_large',
    );
    expect(fileCheck({ mimeType: 'application/zip', sizeBytes: 10 }, 0)).toBe(
      'unsupported_file_type',
    );
    expect(fileCheck({ mimeType: 'application/pdf', sizeBytes: 10 }, 5)).toBe('too_many_files');
  });
  it('takes Word and Excel files, but not in a private chat', () => {
    for (const mimeType of OFFICE_MIME_TYPES) {
      expect(fileCheck({ mimeType, sizeBytes: 10 }, 0)).toBeUndefined();
      expect(fileCheck({ mimeType, sizeBytes: 10 }, 0, PRIVATE_DOCUMENT_TYPES)).toBe(
        'unsupported_file_type',
      );
    }
    expect(
      fileCheck({ mimeType: 'application/pdf', sizeBytes: 1 }, 0, PRIVATE_DOCUMENT_TYPES),
    ).toBe(undefined);
    expect(OFFICE_MIME_TYPES.map(typeLabel)).toEqual(['Word document', 'Excel workbook']);
  });
  it('says a private chat takes no Word file only in a private chat', () => {
    const [docx] = OFFICE_MIME_TYPES;
    const note = (mimeType: string, sizeBytes: number, privateChat: boolean) =>
      refusedFileNote({ mimeType, sizeBytes }, privateChat);
    expect(note(docx, 0, false)).toBe('This file is empty.');
    expect(note(docx, 10, true)).toMatch(/private chat/);
    expect(note('text/plain', 0, true)).toBe('This file is empty.');
    expect(note('application/zip', 10, true)).toBeUndefined();
    expect(note(docx, 11e6, false)).toBeUndefined();
  });
  it('goes by the name when the phone gives no real type', () => {
    expect(pickedType('Plan.DOCX', undefined)).toBe(OFFICE_MIME_TYPES[0]);
    expect(pickedType('a.xlsx', 'application/octet-stream')).toBe(OFFICE_MIME_TYPES[1]);
    expect(pickedType('a.xlsx', 'application/zip')).toBe(OFFICE_MIME_TYPES[1]);
    expect(pickedType('a.docx', 'application/pdf')).toBe('application/pdf');
    expect(pickedType('a.zip', 'application/zip')).toBe('application/zip');
    expect(pickedType('a', undefined)).toBe('');
  });
  it('summarizes photos and documents', () => {
    const photo = {
      id: 'fil_aaaaaaaaaaaaaaaaaaaa',
      name: 'p.jpg',
      mime_type: 'image/jpeg' as const,
      size_bytes: 10,
    };
    const doc = {
      id: 'fil_bbbbbbbbbbbbbbbbbbbb',
      name: 'a.pdf',
      mime_type: 'application/pdf' as const,
      size_bytes: 10,
    };
    expect(filesPreview([photo])).toBe('Photo');
    expect(filesPreview([photo, photo])).toBe('2 photos');
    expect(filesPreview([doc])).toBe('File: a.pdf');
    expect(filesPreview([photo, doc, doc])).toBe('3 files');
  });
});
