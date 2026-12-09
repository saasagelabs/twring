import { describe, expect, it } from 'vitest';

import {
  agentKeytermsSchema,
  agentProtocolSchema,
  agentSchema,
  callHistoryItemSchema,
  createAgentRequestSchema,
  meUsageResponseSchema,
  openAiChatEndpoint,
  updateAgentRequestSchema,
} from './agents';
import { errorCodeSchema } from './errors';

it('accepts a positive photo version only when present', () => {
  const agent = {
    id: `agt_${'a'.repeat(20)}`,
    name: 'Agent',
    protocol: 'cord-rest',
    endpoint_url: 'https://example.com/agent',
    voice_id: 'flux-haley-en',
    has_credential: false,
    status: 'ready',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  expect(agentSchema.safeParse(agent).success).toBe(true);
  expect(agentSchema.safeParse({ ...agent, avatar_version: 1 }).success).toBe(true);
  expect(agentSchema.safeParse({ ...agent, avatar_version: 0 }).success).toBe(false);
});

it('reads a missing shared flag as not shared', () => {
  const agent = {
    id: `agt_${'a'.repeat(20)}`,
    name: 'Agent',
    protocol: 'cord-rest',
    endpoint_url: 'https://example.com/agent',
    voice_id: 'flux-haley-en',
    has_credential: false,
    status: 'ready',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  expect(agentSchema.parse(agent).shared ?? false).toBe(false);
  expect(agentSchema.parse({ ...agent, shared: true }).shared).toBe(true);
  expect(agentSchema.safeParse({ ...agent, shared: 'yes' }).success).toBe(false);
});

describe('OpenAI-compatible agent contract', () => {
  it('accepts the protocol and normalizes base or full endpoints', () => {
    expect(agentProtocolSchema.parse('openai-chat')).toBe('openai-chat');
    expect(openAiChatEndpoint('https://agent.example.com/v1/')).toBe(
      'https://agent.example.com/v1/chat/completions',
    );
    expect(openAiChatEndpoint('https://agent.example.com/v1/chat/completions')).toBe(
      'https://agent.example.com/v1/chat/completions',
    );
    expect(openAiChatEndpoint('https://agent.example.com/v1?token=a?b')).toBe(
      'https://agent.example.com/v1/chat/completions?token=a?b',
    );
    expect(() => openAiChatEndpoint('wss://agent.example.com/v1')).toThrow();
    expect(() => openAiChatEndpoint('https://agent.example.com/v1#fragment')).toThrow();
  });

  it('bounds and trims the optional model on create and update', () => {
    const create = {
      name: 'Agent',
      protocol: 'openai-chat',
      endpoint_url: 'https://agent.example.com/v1',
      model: ' openclaw:main ',
    };
    expect(createAgentRequestSchema.parse(create).model).toBe('openclaw:main');
    expect(createAgentRequestSchema.safeParse({ ...create, model: ' '.repeat(2) }).success).toBe(
      false,
    );
    expect(createAgentRequestSchema.safeParse({ ...create, model: 'x'.repeat(201) }).success).toBe(
      false,
    );
    expect(createAgentRequestSchema.safeParse({ ...create, protocol: 'cord-rest' }).success).toBe(
      false,
    );
    expect(updateAgentRequestSchema.parse({ model: ' main ' }).model).toBe('main');
    expect(updateAgentRequestSchema.safeParse({ model: 'x'.repeat(201) }).success).toBe(false);
    expect(updateAgentRequestSchema.parse({ model: null }).model).toBeNull();
  });
});

describe('agent keyterms', () => {
  it('trims and de-duplicates case-insensitively, keeping the first spelling', () => {
    expect(agentKeytermsSchema.parse([' Chennai ', 'chennai', 'Priya', 'PRIYA'])).toEqual([
      'Chennai',
      'Priya',
    ]);
  });

  it('rejects blank, too-long, control, and bidi terms', () => {
    expect(agentKeytermsSchema.safeParse(['  ']).success).toBe(false);
    expect(agentKeytermsSchema.safeParse(['x'.repeat(51)]).success).toBe(false);
    expect(agentKeytermsSchema.safeParse([` ${'x'.repeat(50)} `]).success).toBe(true);
    expect(agentKeytermsSchema.safeParse(['a\nb']).success).toBe(false);
    expect(agentKeytermsSchema.safeParse(['a‮b']).success).toBe(false);
  });

  // Milestone 9 verifier. Invisible characters are built from code points so the source stays plain.
  const cp = (...points: number[]) => String.fromCodePoint(...points);

  it('de-duplicates canonically equivalent spellings (NFC and NFD) and stores NFC', () => {
    const composed = `Caf${cp(0xe9)}`;
    const decomposed = `Cafe${cp(0x301)}`;
    expect(agentKeytermsSchema.parse([decomposed, composed])).toEqual([composed]);
    expect(agentKeytermsSchema.parse([decomposed])).toEqual([composed]);
  });

  it('keeps Indic and other scripts, including the ZWJ/ZWNJ joiners they need', () => {
    const chillu = `${cp(0xd28, 0xd4d, 0x200d)}`; // Malayalam chillu via ZWJ
    const halfForm = `${cp(0x915, 0x94d, 0x200c, 0x937)}`; // Devanagari with ZWNJ
    for (const term of ['சென்னை', 'कोयंबटूर', chillu, halfForm, 'Zürich', '東京']) {
      expect(agentKeytermsSchema.safeParse([term]).success, term).toBe(true);
    }
  });

  it('rejects every bidi control, C1 control, and line/paragraph separator', () => {
    for (const point of [0x200e, 0x200f, 0x61c, 0x2028, 0x2029, 0x85, 0x9b, 0x202e, 0x2067]) {
      expect(agentKeytermsSchema.safeParse([`a${cp(point)}b`]).success, point.toString(16)).toBe(
        false,
      );
    }
  });

  it('allows at most 40 terms', () => {
    const terms = (n: number) => Array.from({ length: n }, (_, i) => `term${i}`);
    expect(agentKeytermsSchema.safeParse(terms(40)).success).toBe(true);
    expect(agentKeytermsSchema.safeParse(terms(41)).success).toBe(false);
  });

  it('is optional on create and accepted alone on update', () => {
    const base = { name: 'A', protocol: 'cord-rest', endpoint_url: 'https://a.example' };
    expect(createAgentRequestSchema.parse(base).keyterms).toBeUndefined();
    expect(createAgentRequestSchema.parse({ ...base, keyterms: ['Madurai'] }).keyterms).toEqual([
      'Madurai',
    ]);
    expect(updateAgentRequestSchema.parse({ keyterms: [] })).toEqual({ keyterms: [] });
  });
});

it('accepts a usage response with and without the demo block', () => {
  const usage = {
    day: '2026-12-01',
    resets_at: '2026-12-02T00:00:00.000Z',
    call_seconds_used: 0,
    call_seconds_allowed: null,
    calls_used: 0,
    calls_allowed: null,
  };
  const demo = { enabled: false, calls_used: 1, calls_allowed: 3, resets_at: usage.resets_at };
  expect(meUsageResponseSchema.parse(usage).demo).toBeUndefined();
  expect(meUsageResponseSchema.parse({ ...usage, demo }).demo).toEqual(demo);
  expect(meUsageResponseSchema.safeParse({ ...usage, demo: { enabled: true } }).success).toBe(
    false,
  );
});

describe('call history speech providers', () => {
  const item = {
    call_id: `call_${'a'.repeat(20)}`,
    agent_id: `agt_${'a'.repeat(20)}`,
    agent_name: 'Agent',
    started_at: new Date().toISOString(),
    duration_s: 60,
    outcome: 'completed',
  };

  it('still parses an old row without speech_providers', () => {
    expect(callHistoryItemSchema.parse(item).speech_providers).toBeUndefined();
  });

  it('carries which provider listened and spoke', () => {
    const parsed = callHistoryItemSchema.parse({
      ...item,
      speech_providers: { stt: 'xai', tts: 'cartesia', tts_failed_over: true },
    });
    expect(parsed.speech_providers).toEqual({ stt: 'xai', tts: 'cartesia', tts_failed_over: true });
    expect(
      callHistoryItemSchema.safeParse({ ...item, speech_providers: { tts: 'openai' } }).success,
    ).toBe(false);
  });
});

describe('usage plan block (ADR-057)', () => {
  const oldUsageFixture = {
    day: '2027-02-01',
    resets_at: '2027-02-02T00:00:00.000Z',
    call_seconds_used: 0,
    call_seconds_allowed: 3600,
    calls_used: 0,
    calls_allowed: 50,
  };
  const plan = {
    billing: 'on',
    id: 'free',
    period_seconds_allowed: 900,
    period_seconds_used: 0,
    period_resets_at: '2027-03-01T00:00:00.000Z',
    day_seconds_allowed: null,
    day_seconds_used: 0,
    topup_seconds: 0,
    seconds_left: 900,
    offering: 'default',
    can_buy_topup: false,
    paywall: true,
    storage_bytes_allowed: 104857600,
    trial_available: false,
  };

  it('old usage answers (no plan block) still parse', () => {
    expect(meUsageResponseSchema.safeParse(oldUsageFixture).success).toBe(true);
  });

  it('a plan block parses and an unknown plan id is refused', () => {
    expect(meUsageResponseSchema.parse({ ...oldUsageFixture, plan }).plan?.id).toBe('free');
    expect(
      meUsageResponseSchema.safeParse({ ...oldUsageFixture, plan: { ...plan, id: 'gold' } })
        .success,
    ).toBe(false);
  });

  it('takes the optional dates and store, and refuses negative counters', () => {
    const full = {
      ...plan,
      id: 'trial',
      seconds_left: null,
      trial_ends_at: '2027-02-08T00:00:00.000Z',
      tester_ends_at: '2027-02-28T00:00:00.000Z',
      store: 'play_store',
    };
    expect(meUsageResponseSchema.parse({ ...oldUsageFixture, plan: full }).plan).toEqual(full);
    expect(
      meUsageResponseSchema.safeParse({
        ...oldUsageFixture,
        plan: { ...plan, period_seconds_used: -1 },
      }).success,
    ).toBe(false);
    expect(
      meUsageResponseSchema.safeParse({ ...oldUsageFixture, plan: { ...plan, store: 'web' } })
        .success,
    ).toBe(false);
  });

  it('an old schema copy (no plan key) still reads an answer that carries a plan block', () => {
    const oldSchema = meUsageResponseSchema.omit({ plan: true });
    expect(oldSchema.parse({ ...oldUsageFixture, plan })).toEqual(oldUsageFixture);
  });

  it('refuses a plan block with a missing field, a fractional counter, or a bad date', () => {
    const missing: Record<string, unknown> = { ...plan };
    delete missing.trial_available;
    for (const bad of [
      missing,
      { ...plan, seconds_left: 1.5 },
      { ...plan, period_resets_at: '2027-03-01' },
      { ...plan, billing: 'maybe' },
      { ...plan, offering: 'gold' },
    ]) {
      expect(meUsageResponseSchema.safeParse({ ...oldUsageFixture, plan: bad }).success).toBe(
        false,
      );
    }
  });

  it('knows the two new error codes', () => {
    expect(errorCodeSchema.parse('minutes_used_up')).toBe('minutes_used_up');
    expect(errorCodeSchema.parse('no_minutes')).toBe('no_minutes');
  });
});
