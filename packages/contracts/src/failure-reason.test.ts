import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { agentEventSchema, agentFailureReason, agentFailureReasonSchema } from './agent';
import { noticeMessageSchema, parseStatusMessage } from './realtime';

describe('why an agent failed', () => {
  it.each([
    ['agent_signed_out', 'sign_in_expired'],
    ['agent_key_missing', 'sign_in_expired'],
    ['agent_unavailable', 'agent_not_running'],
    ['agent_not_on_computer', 'agent_not_running'],
    ['agent_offline', 'computer_offline'],
    ['connection_lost', 'computer_offline'],
    ['connection_failed', 'computer_offline'],
    ['not_connected', 'computer_offline'],
  ] as const)('%s is %s, only for an agent on a computer', (code, reason) => {
    expect(agentFailureReason(code, true)).toBe(reason);
    expect(agentFailureReason(code, false)).toBeUndefined();
  });

  it.each([
    ['agent_usage_limit', 'usage_limit'],
    ['agent_provider_error', 'provider_error'],
  ] as const)('%s is %s for any agent', (code, reason) => {
    expect(agentFailureReason(code, true)).toBe(reason);
    expect(agentFailureReason(code, false)).toBe(reason);
  });

  it.each([
    undefined,
    '',
    'agent_failed',
    'agent_error',
    'timeout',
    'protocol_violation',
    'constructor',
    '__proto__',
    'AGENT_USAGE_LIMIT',
    'usage_limit',
    'Your key sk-123 was refused',
  ])('claims nothing for %s', (code) => {
    expect(agentFailureReason(code, true)).toBeUndefined();
    expect(agentFailureReason(code, false)).toBeUndefined();
  });

  const notice = { v: 1, type: 'notice', call_id: 'c', code: 'agent_failed' };

  it('the notice carries a known reason, and an unknown one never breaks it', () => {
    for (const reason of agentFailureReasonSchema.options)
      expect(parseStatusMessage(JSON.stringify({ ...notice, reason }))).toEqual({
        ...notice,
        reason,
      });
    expect(parseStatusMessage(JSON.stringify(notice))).toEqual(notice);
    for (const reason of ['from_a_newer_server', 7, null, { text: 'x' }])
      expect(parseStatusMessage(JSON.stringify({ ...notice, reason }))).toEqual(notice);
  });

  it('an app built before the field drops it and shows the notice as before', () => {
    // The schema of the 1.1.1 app.
    const shipped = z.object({
      v: z.literal(1),
      type: z.literal('notice'),
      call_id: z.string(),
      code: z.enum(['agent_failed', 'agent_timeout', 'agent_not_streaming', 'agent_unreachable']),
    });
    expect(shipped.parse({ ...notice, reason: 'usage_limit' })).toEqual(notice);
    // The code itself is still one of those four.
    expect(noticeMessageSchema.shape.code.options).toEqual(shipped.shape.code.options);
  });

  it('a new computer code fits the error event every server version accepts', () => {
    const event = { type: 'error', event_id: 'e', turn_id: 't', code: 'agent_usage_limit' };
    expect(agentEventSchema.parse(event)).toEqual(event);
  });
});
