import { createHmac } from 'node:crypto';

const GMAIL = new Set(['gmail.com', 'googlemail.com']);

/** One person's address however they type it: Gmail dots and + aliases count as one (card approval 4). */
export function normalizeEmail(email: string): string {
  const trimmed = email.trim().toLowerCase();
  const at = trimmed.lastIndexOf('@');
  if (at < 1) return trimmed;
  const local = trimmed.slice(0, at);
  const domain = trimmed.slice(at + 1);
  if (!GMAIL.has(domain)) return trimmed;
  return `${local.split('+')[0]!.replaceAll('.', '')}@gmail.com`;
}

/** Keyed hash, so a leaked file cannot be matched against a list of addresses. */
export function identityHash(
  key: string,
  kind: 'email' | 'device' | 'username',
  value: string,
): string {
  return createHmac('sha256', key).update(`${kind}:${value}`).digest('hex');
}
