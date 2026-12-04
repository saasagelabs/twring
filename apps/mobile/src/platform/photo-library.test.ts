import { describe, expect, it } from 'vitest';

import { photosBlocked } from './photo-library';

describe('photosBlocked (Android and default)', () => {
  it('never blocks: the system picker needs no permission', async () => {
    await expect(photosBlocked()).resolves.toBe(false);
  });
});
