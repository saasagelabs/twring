import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { aiCaption } from './ai-caption';

describe('call screen AI caption', () => {
  it('says an agent is AI with a computer voice', () => {
    expect(aiCaption(false)).toBe('AI agent, computer voice');
  });
  it('names the demo line', () => {
    expect(aiCaption(true)).toBe('Twring guide, computer voice');
  });
  it('is drawn under the name on the call screen', () => {
    const source = readFileSync(join(__dirname, '..', 'app', 'call.tsx'), 'utf8');
    expect(source).toContain('aiCaption(agentId === DEMO_AGENT_ID)');
  });
  it('is drawn under the name on the incoming ring screen', () => {
    const source = readFileSync(join(__dirname, '..', 'app', 'incoming', '[inviteId].tsx'), 'utf8');
    expect(source).toContain('{aiCaption(false)}');
  });
});
