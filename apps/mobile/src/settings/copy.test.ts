import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { signInMoreOptions } from '../auth/sign-in-options';
import { PRIVACY_POLICY_URL, PRIVACY_SUMMARY, TERMS_URL } from '../privacy/policy-sections';

const SRC = join(__dirname, '..');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : sourceFiles(path);
    return /\.(ts|tsx)$/.test(entry.name) && !/\.test\./.test(entry.name) ? [path] : [];
  });
}

describe('Settings copy and links', () => {
  it('PRIVACY_SUMMARY is the spec sentence', () => {
    expect(PRIVACY_SUMMARY).toBe(
      'Twring never records call audio. Call transcripts are saved in a chat only if you turn that on.',
    );
  });

  it('the old keep-call-transcripts wording is gone from src', () => {
    const old = ['keep', 'call', 'transcripts'].join(' ');
    const hits = sourceFiles(SRC).filter((file) => readFileSync(file, 'utf8').includes(old));
    expect(hits).toEqual([]);
  });

  it('the legal links are https on twring.com', () => {
    for (const url of [TERMS_URL, PRIVACY_POLICY_URL]) {
      const parsed = new URL(url);
      expect(parsed.protocol).toBe('https:');
      expect(parsed.hostname).toBe('twring.com');
    }
    expect(new URL(TERMS_URL).pathname).toBe('/terms/');
  });

  it('the reviewer sign-in is labelled Sign in with a password', () => {
    expect(signInMoreOptions(true).map((option) => option.label)).toContain(
      'Sign in with a password',
    );
  });
});
