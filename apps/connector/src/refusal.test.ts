import { RELAY_REFUSAL } from '@twring/contracts';
import { describe, expect, it } from 'vitest';

import { refusalLines } from './refusal';

describe('refusalLines', () => {
  it('says what is wrong and what to do for every reason, without protocol words', () => {
    for (const reason of [...Object.values(RELAY_REFUSAL), 'unknown'] as const) {
      const [wrong, todo] = refusalLines(reason, 'https://api.example.com/');
      expect(wrong).toMatch(/^Twring refused this computer: /);
      expect(todo).toMatch(/twring-connect\.mjs/);
      expect(`${wrong} ${todo}`).not.toMatch(/hello|protocol|frame|npx|_|\/\/downloads/);
    }
  });

  it('points at the newest connector on the server this computer is linked to', () => {
    expect(refusalLines('duplicate_agent_ids', 'https://api.example.com/')[1]).toContain(
      'https://api.example.com/downloads/twring-connect.mjs',
    );
  });
});
