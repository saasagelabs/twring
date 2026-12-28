import {
  isOfficeMime,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_FILE_BYTES,
  OFFICE_MIME_TYPES,
  type Attachment,
} from '@twring/contracts';

export interface PreparedFile {
  clientId: string;
  uri: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  width?: number;
  height?: number;
  uploaded?: Attachment;
  /** A private chat's file already uploaded sealed: its server id and the key it was sealed with. */
  sealedUpload?: { id: string; key: string };
}

export const DOCUMENT_TYPES = [
  'application/pdf',
  'text/plain',
  'text/markdown',
  'text/csv',
  'application/json',
  ...OFFICE_MIME_TYPES,
] as const;
/** What a private chat takes: the server cannot check a sealed Word or Excel file. */
export const PRIVATE_DOCUMENT_TYPES = DOCUMENT_TYPES.filter((type) => !isOfficeMime(type));

/** The type the phone gave, or the one the name stands for when it gave only a general one. */
export function pickedType(name: string, type: string | undefined): string {
  if (type && type !== 'application/octet-stream' && type !== 'application/zip') return type;
  const lower = name.toLowerCase();
  if (lower.endsWith('.docx')) return OFFICE_MIME_TYPES[0];
  if (lower.endsWith('.xlsx')) return OFFICE_MIME_TYPES[1];
  return type ?? '';
}

export function typeLabel(type: string): string {
  return (
    (
      {
        'image/jpeg': 'JPEG image',
        'image/png': 'PNG image',
        'image/webp': 'WebP image',
        'application/pdf': 'PDF',
        'text/plain': 'Text file',
        'text/markdown': 'Markdown file',
        'text/csv': 'CSV file',
        'application/json': 'JSON file',
        [OFFICE_MIME_TYPES[0]]: 'Word document',
        [OFFICE_MIME_TYPES[1]]: 'Excel workbook',
      } as Record<string, string>
    )[type] ?? 'File'
  );
}

export function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function fileCheck(
  file: { mimeType: string; sizeBytes: number },
  count: number,
  documents: readonly string[] = DOCUMENT_TYPES,
): 'file_too_large' | 'unsupported_file_type' | 'too_many_files' | undefined {
  if (count >= MAX_ATTACHMENTS_PER_MESSAGE) return 'too_many_files';
  if (file.sizeBytes < 1) return 'unsupported_file_type';
  if (file.sizeBytes > MAX_FILE_BYTES) return 'file_too_large';
  if (!documents.includes(file.mimeType) && file.mimeType !== 'image/jpeg')
    return 'unsupported_file_type';
  return undefined;
}

/** The words for a picked document `fileCheck` refused; undefined when the general ones fit. */
export function refusedFileNote(
  file: { mimeType: string; sizeBytes: number },
  privateChat: boolean,
): string | undefined {
  if (privateChat && isOfficeMime(file.mimeType))
    return "Word and Excel files can't be sent in a private chat yet.";
  return file.sizeBytes < 1 ? 'This file is empty.' : undefined;
}

export function filesPreview(files: readonly Attachment[]): string {
  if (files.length === 1)
    return files[0].mime_type.startsWith('image/') ? 'Photo' : `File: ${files[0].name}`;
  return files.every((file) => file.mime_type.startsWith('image/'))
    ? `${files.length} photos`
    : `${files.length} files`;
}
