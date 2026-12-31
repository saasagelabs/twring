import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readEmailStops } from './email-stops';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'email-stops-'));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe('email-stops.json', () => {
  it('no file: nobody', async () => {
    const onInvalid = vi.fn();
    expect(await readEmailStops(join(dir, 'none.json'), onInvalid)).toEqual(new Set());
    expect(onInvalid).not.toHaveBeenCalled();
  });

  it('reads the file again each time', async () => {
    const file = join(dir, 'email-stops.json');
    await writeFile(file, '["u1"]');
    expect(await readEmailStops(file, vi.fn())).toEqual(new Set(['u1']));
    await writeFile(file, '["u1", " u2 "]\n');
    expect(await readEmailStops(file, vi.fn())).toEqual(new Set(['u1', 'u2']));
  });

  it.each(['', '["u1"', '{"u1":true}', '[1]', '[""]', '"u1"'])(
    'says so when it is %j, and gives no list',
    async (text) => {
      const file = join(dir, 'email-stops.json');
      await writeFile(file, text);
      const onInvalid = vi.fn();
      expect(await readEmailStops(file, onInvalid)).toBeUndefined();
      expect(onInvalid).toHaveBeenCalledOnce();
    },
  );

  it('a file it cannot open is not "nobody"', async () => {
    const file = join(dir, 'email-stops.json');
    await mkdir(file);
    expect(await readEmailStops(file, vi.fn())).toBeUndefined();
  });
});
