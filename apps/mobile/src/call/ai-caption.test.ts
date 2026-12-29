import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { AI_CALL_CAPTION, AI_RING_CAPTION } from './ai-caption';

const app = join(__dirname, '..', 'app');

describe('AI caption', () => {
  it('says AI in both places', () => {
    expect(AI_CALL_CAPTION).toBe('AI voice');
    expect(AI_RING_CAPTION).toBe('AI agent, computer voice');
  });
  it('is drawn under the name on the call screen, before and after it connects', () => {
    const source = readFileSync(join(app, 'call.tsx'), 'utf8');
    expect(source).toContain('<CallMeta connectedAt={view.connectedAt} />');
    expect(source).toContain(
      'time === undefined ? AI_CALL_CAPTION : `${AI_CALL_CAPTION}  ·  ${time}`',
    );
  });
  it('is drawn under the name on the incoming ring screen', () => {
    const source = readFileSync(join(app, 'incoming', '[inviteId].tsx'), 'utf8');
    expect(source).toContain('{AI_RING_CAPTION}');
  });
});
