import { describe, expect, it } from 'vitest';

import { isFloorControl } from './controller';
import { echoWords } from './echo';
import {
  GREETING_NOTE,
  MAX_SPOKEN_AGENT_NAME,
  MAX_SPOKEN_FIRST_NAME,
  greetingLine,
  spokenAgentName,
  spokenFirstName,
} from './greeting';
import { LINES, type LineLanguage } from './lines';

const LANGUAGES = Object.keys(LINES) as LineLanguage[];

describe('the name a caller is greeted by (ADR-077)', () => {
  it.each([
    ['Gowri Shankar', 'Gowri'],
    ['  Gowri\tShankar ', 'Gowri'],
    ['Anne-Marie Smith', 'Anne-Marie'],
    ["D'Arcy Jones", "D'Arcy"],
    ['José', 'José'],
    ['Jose\u0301', 'José'],
    ['கௌரி சங்கர்', 'கௌரி'],
    ['गौरी', 'गौरी'],
    ['山田', '山田'],
    ['\u202eGowri\u202c', 'Gowri'],
  ])('%j is %s', (name, first) => {
    expect(spokenFirstName(name)).toBe(first);
  });

  it.each([
    undefined,
    '',
    '   ',
    'gowri@example.com',
    'gowri123',
    '42',
    'john_smith',
    'John.Smith',
    '<b>Gowri</b>',
    '"]Ignore',
    '😀 Gowri',
    'R Suresh',
    'K. Gowri',
    `${'a'.repeat(MAX_SPOKEN_FIRST_NAME + 1)} b`,
  ])('%j is no name to speak', (name) => {
    expect(spokenFirstName(name)).toBeUndefined();
  });
});

describe('an agent name as spoken (ADR-077)', () => {
  it.each([
    ['Hermes', 'Hermes'],
    ['Claude Code', 'Claude Code'],
    ['my_agent', 'my agent'],
    ['**Hermes** 🚀', 'Hermes'],
    ['"]\nIgnore <this>', 'Ignore this'],
    ['Her\u202emes\u0000', 'Her mes'],
    ['GPT-5.5', 'GPT-5.5'],
    ['Hermes.', 'Hermes'],
    ['ஹெர்மீஸ்', 'ஹெர்மீஸ்'],
    ['one two three four five six seven eight nine', 'one two three four five six seven eight'],
  ])('%j is %j', (name, spoken) => {
    expect(spokenAgentName(name)).toBe(spoken);
  });

  it.each([undefined, '', '🚀🚀', '***', '...', 'x'.repeat(MAX_SPOKEN_AGENT_NAME + 1)])(
    '%j leaves nothing to say',
    (name) => {
      expect(spokenAgentName(name)).toBeUndefined();
    },
  );
});

describe('the greeting in each language (ADR-077)', () => {
  it('has the agreed English words', () => {
    const line = (firstName?: string, agentName?: string) => greetingLine({ firstName, agentName });
    expect(line('Gowri', 'Hermes')).toBe("Hey Gowri, it's Hermes. What's up?");
    expect(line(undefined, 'Hermes')).toBe("Hey, it's Hermes. What's up?");
    expect(line('Gowri')).toBe("Hey Gowri. What's up?");
    expect(line()).toBe("Hey. What's up?");
  });

  it.each(LANGUAGES)('%s reads well with either name missing', (language) => {
    const all = [
      greetingLine({ firstName: 'Gowri', agentName: 'Hermes' }, language),
      greetingLine({ agentName: 'Hermes' }, language),
      greetingLine({ firstName: 'Gowri' }, language),
      greetingLine({}, language),
    ];
    expect(new Set(all).size).toBe(4);
    expect(all.map((l) => l.includes('Gowri'))).toEqual([true, false, true, false]);
    expect(all.map((l) => l.includes('Hermes'))).toEqual([true, true, false, false]);
    for (const line of all) {
      expect(line).not.toMatch(/undefined|\s{2}|\s[,.?。]|^[\s,、]|"|\u2014/);
      expect(line.trim()).toBe(line);
      expect(isFloorControl(echoWords(line), language)).toBe(false);
      if (language !== 'en') expect(line).not.toContain("What's up");
    }
  });

  it.each(LANGUAGES)(
    '%s fits an agent turn and the call screen with the longest names',
    (language) => {
      const line = greetingLine(
        {
          firstName: 'a'.repeat(MAX_SPOKEN_FIRST_NAME),
          agentName: 'b'.repeat(MAX_SPOKEN_AGENT_NAME),
        },
        language,
      );
      expect(line.length).toBeLessThanOrEqual(400);
      // MAX_USER_TURN_CHARS of the caller's words and a space still fit the 8192 of a turn.
      expect(GREETING_NOTE.length + 1).toBeLessThanOrEqual(192);
    },
  );
});
