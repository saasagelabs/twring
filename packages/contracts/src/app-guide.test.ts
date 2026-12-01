import { describe, expect, it } from 'vitest';

import { APP_GUIDE_SECTIONS, renderAppGuide } from './app-guide';

/** About 400 tokens at roughly four characters a token. */
const SECTION_MAX_CHARS = 1_600;
/** About 6,000 tokens for the whole map. */
const GUIDE_MAX_CHARS = 24_000;

describe('app guide', () => {
  it('has unique ids and keywords on every section', () => {
    const ids = APP_GUIDE_SECTIONS.map((section) => section.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const section of APP_GUIDE_SECTIONS) {
      expect(section.id).toMatch(/^[a-z0-9-]+$/);
      expect(section.title.trim()).not.toBe('');
      expect(section.keywords.length).toBeGreaterThan(0);
      expect(section.keywords.every((keyword) => keyword.trim() !== '')).toBe(true);
    }
  });

  it('keeps each section and the whole map small', () => {
    for (const section of APP_GUIDE_SECTIONS)
      expect(section.text.length, section.id).toBeLessThan(SECTION_MAX_CHARS);
    expect(renderAppGuide().length).toBeLessThan(GUIDE_MAX_CHARS);
  });

  it('has no em dash and no npm install of the connector', () => {
    for (const section of APP_GUIDE_SECTIONS) {
      const all = [section.title, section.text, ...section.keywords].join(' ');
      expect(all, section.id).not.toContain(String.fromCharCode(0x2014));
      expect(all, section.id).not.toMatch(/npx\s+(twring|cord)-connect/);
    }
  });

  it('renders every section in order', () => {
    const text = renderAppGuide();
    let at = 0;
    for (const section of APP_GUIDE_SECTIONS) {
      const next = text.indexOf(`## ${section.title}\n`, at);
      expect(next, section.id).toBeGreaterThan(at - 1);
      at = next;
    }
  });
});
