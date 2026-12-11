import { describe, expect, it } from 'vitest';

import { isTwringHttpsUrl, meNoticeSchema } from './notices';

describe('meNoticeSchema', () => {
  it('accepts null and a twring.com notice', () => {
    expect(meNoticeSchema.parse({ notice: null }).notice).toBeNull();
    const notice = { id: 'plans-2027', text: 'Hello.', url: 'https://twring.com/pricing' };
    expect(meNoticeSchema.parse({ notice }).notice).toEqual(notice);
  });

  it('refuses links off twring.com, long text and odd ids', () => {
    const bad = [
      { id: 'a', text: 'x', url: 'https://evil.example/' },
      { id: 'a', text: 'x', url: 'javascript:alert(1)' },
      { id: 'a', text: 'x'.repeat(281) },
      { id: 'a/b', text: 'x' },
    ];
    for (const notice of bad) expect(meNoticeSchema.safeParse({ notice }).success).toBe(false);
    expect(isTwringHttpsUrl('https://www.twring.com/pricing')).toBe(true);
    expect(isTwringHttpsUrl('https://nottwring.com/')).toBe(false);
  });
});
