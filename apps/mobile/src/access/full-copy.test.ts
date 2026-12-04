import { expect, it } from 'vitest';

import { fullCopy } from './full-copy';

it('never says full when the check failed', () => {
  expect(fullCopy({ failed: true, opensTime: '' })).toEqual({
    title: "Can't reach Twring",
    body: "Couldn't check your access. Check your connection and try again.",
  });
});

it('says when places open', () => {
  expect(fullCopy({ failed: false, opensTime: '9:00 AM' }).title).toBe('Twring is full for today');
  expect(fullCopy({ failed: false, opensTime: '9:00 AM' }).body).toContain('at 9:00 AM your time');
  expect(fullCopy({ failed: false, opensTime: '' }).body).toContain('open tomorrow');
});
