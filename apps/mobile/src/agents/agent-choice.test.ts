import { describe, expect, it } from 'vitest';

import {
  AGENT_CHOICES,
  agentChoice,
  agentLine,
  choiceForLocalAgent,
  FINISH_COPY,
  goAddress,
  LINE_COPY,
  PICKER_COPY,
  readAgentKey,
  shortAddress,
  splitAddress,
  spokenLine,
  WHERE_COPY,
} from './agent-choice';

const code = 'K7QM-2P9X';
const go = `https://twring.com/go/${code}`;
const offer = { code, go_url: go, go_agents: ['claude-code', 'hermes'] };

describe('the one line', () => {
  it('is the whole tested line, and shows without https', () => {
    const address = shortAddress(offer, agentChoice('claude-code'))!;
    expect(address).toBe('twring.com/go/K7QM-2P9X');
    expect(agentLine(address)).toBe('Set up Twring: read twring.com/go/K7QM-2P9X');
  });

  it('keeps a staging host, a port and a path', () => {
    for (const host of ['staging.twring.com', 'example.com:8443', 'example.com/twring'])
      expect(goAddress(`https://${host}/go/${code}`, code)).toBe(`${host}/go/${code}`);
  });

  it('is refused for a missing, unsafe or wrong address', () => {
    const bad = [
      undefined,
      '',
      `http://twring.com/go/${code}`,
      'https://twring.com/go/AAAA-BBBB',
      `https://twring.com/go/${code}/`,
      `https://twring.com/go/${code}?x=1`,
      `https://twring.com/go/${code}#x`,
      `https://user:pass@twring.com/go/${code}`,
      `https://twring.com/$(id)/go/${code}`,
      `https://twring.com/a b/go/${code}`,
      `https://twring.com\n/go/${code}`,
      `https://twr\u0456ng.com/go/${code}`,
      ` ${go}`,
      `${go}\n`,
      `https://${'a'.repeat(200)}.com/go/${code}`,
    ];
    for (const url of bad) expect(goAddress(url, code), String(url)).toBeUndefined();
  });

  it('is only for agents the server names', () => {
    expect(shortAddress(offer, agentChoice('codex'))).toBeUndefined();
    expect(shortAddress({ ...offer, go_agents: undefined }, agentChoice('hermes'))).toBeUndefined();
    expect(shortAddress({ ...offer, go_agents: ['other'] }, agentChoice('other'))).toBeUndefined();
    expect(shortAddress({ ...offer, go_agents: ['codex'] }, agentChoice('codex'))).toBeDefined();
    expect(shortAddress(undefined, agentChoice('hermes'))).toBeUndefined();
    expect(shortAddress(offer, undefined)).toBeUndefined();
  });

  it('breaks before the code and is read out letter by letter', () => {
    const address = `staging.twring.com/go/${code}`;
    expect(splitAddress(address)).toEqual(['staging.twring.com/go/', code]);
    expect(spokenLine(address)).toBe(
      'Set up Twring: read staging.twring.com/go/ K, 7, Q, M, dash, 2, P, 9, X',
    );
  });
});

it('reads only the known agents from a link or a file', () => {
  expect(readAgentKey('hermes')).toBe('hermes');
  for (const value of ['gemini', '', undefined, 4, ['codex']])
    expect(readAgentKey(value)).toBeUndefined();
});

it('finds the logo for what a computer reported', () => {
  expect(choiceForLocalAgent('codex')?.logo).toBeDefined();
  expect(choiceForLocalAgent('gemini')).toBeUndefined();
  expect(choiceForLocalAgent(undefined)).toBeUndefined();
});

it('keeps plumbing words out of the new screens', () => {
  const copies = [
    ...AGENT_CHOICES.flatMap((c) => [c.label, c.detail ?? '', c.finish, c.line?.where ?? '']),
    ...[PICKER_COPY, WHERE_COPY, LINE_COPY, FINISH_COPY].flatMap((copy) => Object.values(copy)),
  ];
  for (const copy of copies) expect(copy).not.toMatch(/connector|MCP|terminal|pairing|command/i);
});
