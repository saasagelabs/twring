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

describe('isTwringHttpsUrl edge cases', () => {
  it('refuses look-alike hosts, user info, ports and http', () => {
    for (const url of [
      'https://twring.com@evil.example/',
      'https://twring.com.evil.example/',
      'https://twring.com:8443/',
      'https://evil.example/#.twring.com',
      'https://evil.example\\.twring.com/',
      'http://twring.com/pricing',
      'https://twring.com/ pricing',
      `https://twring.com/${'a'.repeat(2048)}`,
    ])
      expect(isTwringHttpsUrl(url), url).toBe(false);
    expect(isTwringHttpsUrl('https://twring.com')).toBe(true);
    expect(isTwringHttpsUrl('https://twring.com?x=1#y')).toBe(true);
  });

  it('refuses blank text, unknown keys and ids that would escape the store key', () => {
    for (const notice of [
      { id: 'a', text: '   ' },
      { id: 'a', text: 'x', extra: 1 },
      { id: '-a', text: 'x' },
      { id: 'A', text: 'x' },
      { id: 'a'.repeat(49), text: 'x' },
    ])
      expect(meNoticeSchema.safeParse({ notice }).success, JSON.stringify(notice)).toBe(false);
  });
});
