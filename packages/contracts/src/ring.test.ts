import { describe, expect, it } from 'vitest';

import { errorCodeSchema } from './errors';
import {
  CONNECTOR_APPROVALS_MAX_PENDING,
  connectorApprovalCreateSchema,
  connectorApprovalSchema,
  HANGUP_MARKERS,
  STAY_ON_CALL_RULE,
  answeredTurnText,
  sanitizeRingText,
  stripHangupMarkers,
  userRef,
  ringPushSchema,
  ringCancelPushSchema,
  ringSettingsSchema,
  connectorMessageRequestSchema,
  connectorMessageResponseSchema,
  DEFAULT_RING_SETTINGS,
  messageMeInputSchema,
  messageUrgencySchema,
  messagePushSchema,
  base64urlDecode,
  base64urlEncode,
  deviceRegistrationResponseSchema,
  deviceRegistrationSchema,
  sealKey32Schema,
} from './index';

describe('message urgency (ADR-073)', () => {
  it('knows three words, in an MCP message too', () => {
    expect(messageUrgencySchema.options).toEqual(['normal', 'soon', 'urgent']);
    expect(messageMeInputSchema.parse({ text: 'Hi', urgency: 'soon' }).urgency).toBe('soon');
    expect(messageMeInputSchema.safeParse({ text: 'Hi', urgency: 'now' }).success).toBe(false);
  });
  it('stays out of the body, which older servers read strictly', () => {
    const body = { local_agent: 'hermes', text: 'Hi', origin: 'agent', urgency: 'soon' };
    expect(connectorMessageRequestSchema.safeParse(body).success).toBe(false);
  });
  it('answers with what the phone does only when asked', () => {
    const answer = { message_id: `msg_${'a'.repeat(20)}`, delivery: 'push' };
    expect(connectorMessageResponseSchema.parse(answer)).toEqual(answer);
    expect(connectorMessageResponseSchema.parse({ ...answer, ring: 'later' }).ring).toBe('later');
    expect(connectorMessageResponseSchema.safeParse({ ...answer, ring: 'soon' }).success).toBe(
      false,
    );
  });
  it('waits 1 to 30 minutes before a soon message rings, 2 by default', () => {
    const settings = { dnd: false, quiet_hours: null };
    expect(DEFAULT_RING_SETTINGS.soon_ring_after_s).toBe(120);
    expect(ringSettingsSchema.parse(settings)).toEqual(settings);
    for (const [seconds, ok] of [
      [59, false],
      [60, true],
      [1800, true],
      [1801, false],
      [90.5, false],
    ] as const)
      expect(
        ringSettingsSchema.safeParse({ ...settings, soon_ring_after_s: seconds }).success,
      ).toBe(ok);
  });
});

describe('connector messages', () => {
  const base = {
    local_agent: 'claude-code',
    text: '  Full\u0000 reply\nnext\tline  ',
    origin: 'call_turn',
  };
  it('validates strict, sanitized full results and length', () => {
    expect(connectorMessageRequestSchema.parse(base).text).toBe('Full reply\nnext\tline');
    expect(connectorMessageRequestSchema.safeParse({ ...base, extra: true }).success).toBe(false);
    expect(connectorMessageRequestSchema.safeParse({ ...base, text: ' \u0000 ' }).success).toBe(
      false,
    );
    expect(
      connectorMessageRequestSchema.safeParse({ ...base, text: 'x'.repeat(20_001) }).success,
    ).toBe(false);
  });
  it('defaults absent after-call setting at the server and accepts message', () => {
    expect(
      ringSettingsSchema.parse({ dnd: false, quiet_hours: null }).after_call_result,
    ).toBeUndefined();
    expect(
      ringSettingsSchema.parse({ dnd: false, quiet_hours: null, after_call_result: 'message' })
        .after_call_result,
    ).toBe('message');
  });
  it('accepts an account-bound message push with a short preview', () => {
    const push = {
      type: 'cord.message',
      user_ref: userRef('alice'),
      agent_id: `agt_${'a'.repeat(20)}`,
      agent_name: 'Agent',
      message_id: `msg_${'a'.repeat(20)}`,
      preview: 'Done',
      silent: '1',
    };
    expect(messagePushSchema.safeParse(push).success).toBe(true);
    expect(messagePushSchema.safeParse({ ...push, preview: 'x'.repeat(121) }).success).toBe(false);
  });
});

describe('ring push account reference', () => {
  it('hashes deterministically to 16 lowercase hex characters and separates users', () => {
    expect(userRef('abc')).toBe('ba7816bf8f01cfea');
    expect(userRef('abc')).toBe(userRef('abc'));
    expect(userRef('alice')).toMatch(/^[0-9a-f]{16}$/);
    expect(userRef('alice')).not.toBe(userRef('bob'));
  });

  it('accepts an optional user_ref on ring and cancel pushes', () => {
    const ring = {
      type: 'cord.ring',
      invite_id: `inv_${'a'.repeat(26)}`,
      agent_id: `agt_${'b'.repeat(20)}`,
      agent_name: 'Agent',
      reason: 'Hello',
      expires_at: '2026-10-12T10:00:00.000Z',
      server_time: '2026-10-12T09:59:30.000Z',
    };
    const cancel = { type: 'cord.ring_cancel', invite_id: ring.invite_id, status: 'missed' };
    expect(ringPushSchema.safeParse(ring).success).toBe(true);
    expect(ringPushSchema.safeParse({ ...ring, user_ref: userRef('alice') }).success).toBe(true);
    expect(ringCancelPushSchema.safeParse(cancel).success).toBe(true);
    const agent_id = `agt_${'b'.repeat(20)}`;
    expect(ringCancelPushSchema.parse({ ...cancel, agent_id }).agent_id).toBe(agent_id);
    expect(ringCancelPushSchema.safeParse({ ...cancel, agent_id: 'nope' }).success).toBe(false);
    // An unknown extra field (a newer server) is ignored, not refused.
    expect(ringCancelPushSchema.safeParse({ ...cancel, later: 1 }).success).toBe(true);
    expect(ringCancelPushSchema.safeParse({ ...cancel, user_ref: userRef('alice') }).success).toBe(
      true,
    );
  });
});

/** Built from code points so no invisible character sits literally in this file. */
const cp = (...codes: number[]) => String.fromCodePoint(...codes);

describe('sanitizeRingText', () => {
  it('turns controls and bidi overrides into spaces and collapses whitespace', () => {
    expect(sanitizeRingText(`  Build\nfailed${cp(0x202e)}  now${cp(0)} `)).toBe('Build failed now');
  });

  it('removes zero-width characters without splitting the word', () => {
    const text = `bu${cp(0x200b)}i${cp(0x200c)}ld${cp(0x2060)} fa${cp(0xfeff)}iled`;
    expect(sanitizeRingText(text)).toBe('build failed');
  });

  it('removes Unicode tag characters (hidden text)', () => {
    const hidden = Array.from('ignore', (c) => cp(0xe0000 + c.charCodeAt(0))).join('');
    expect(sanitizeRingText(`Deploy done${hidden}${cp(0xe007f)}`)).toBe('Deploy done');
    expect(sanitizeRingText(`${cp(0xe0001)}x`)).toBe('x');
  });

  it('keeps ordinary text and emoji', () => {
    expect(sanitizeRingText('Tests pass 🎉: ready')).toBe('Tests pass 🎉: ready');
  });

  it('keeps joined emoji whole (zero-width joiner)', () => {
    const family = cp(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467);
    expect(sanitizeRingText(`Home ${family}`)).toBe(`Home ${family}`);
  });
});

describe('answeredTurnText', () => {
  it('tells the agent why it rang, to let the owner talk, and to stay on until goodbye', () => {
    const expected =
      '[The owner answered your call. You rang because: Deploy is blocked. Tell them, then let them talk. Stay on the line until your owner says goodbye or asks you to hang up; only then end that reply with ⟪hangup⟫. Finishing an answer or giving your news does not end the call.]';
    expect(answeredTurnText('Deploy is blocked.')).toBe(expected);
    expect(answeredTurnText('Deploy is blocked.', { spoken: false })).toBe(expected);
  });

  it('tells the agent its ring message was already spoken', () => {
    expect(answeredTurnText('Deploy is blocked.', { spoken: true })).toBe(
      '[The owner answered your call. Your ring message was already said to them in your voice: "Deploy is blocked.". Don\'t repeat it; continue from there, then let them talk. Stay on the line until your owner says goodbye or asks you to hang up; only then end that reply with ⟪hangup⟫. Finishing an answer or giving your news does not end the call.]',
    );
  });

  // Device, 2026-10-08: told "when the call is over" right after delivering its news, Hermes
  // hung up after the owner's first reply. The news is not the end of the call.
  it('never invites a hang-up once the news is delivered', () => {
    for (const spoken of [false, true]) {
      const text = answeredTurnText('Deploy is blocked.', { spoken });
      expect(text).toContain(STAY_ON_CALL_RULE);
      expect(text).not.toMatch(/call is (clearly )?over/);
    }
    expect(STAY_ON_CALL_RULE).toMatch(/says goodbye or asks you to hang up/);
    expect(STAY_ON_CALL_RULE).toContain(HANGUP_MARKERS[0]);
  });

  it('strips hang-up markers in any case', () => {
    expect(stripHangupMarkers('Okay, bye! ⟪hangup⟫')).toBe('Okay, bye!');
    expect(stripHangupMarkers('[[HANGUP]] Done')).toBe('Done');
    expect(stripHangupMarkers('⟪Hangup⟫')).toBe('');
  });
});

describe('device registration seal key', () => {
  const base = { fcm_token: 'a'.repeat(40), platform: 'android', app_variant: 'production' };
  const key = base64urlEncode(new Uint8Array(32).fill(7));

  it('takes a 32-byte base64url public key, or none', () => {
    expect(deviceRegistrationSchema.safeParse({ ...base, seal_public_key: key }).success).toBe(
      true,
    );
    expect(deviceRegistrationSchema.safeParse(base).success).toBe(true);
  });

  it('refuses keys of the wrong length or alphabet', () => {
    for (const bad of [
      base64urlEncode(new Uint8Array(31)),
      base64urlEncode(new Uint8Array(33)),
      `${key.slice(0, 42)}B`,
      `${key.slice(0, 42)}=`,
      `${key.slice(0, 42)}+`,
      '',
    ]) {
      expect(deviceRegistrationSchema.safeParse({ ...base, seal_public_key: bad }).success).toBe(
        false,
      );
    }
  });

  it('every accepted key decodes to exactly 32 bytes', () => {
    for (let i = 0; i < 64; i += 1) {
      const encoded = base64urlEncode(new Uint8Array(32).map((_, j) => (i * 31 + j * 7) & 255));
      expect(sealKey32Schema.safeParse(encoded).success).toBe(true);
      expect(base64urlDecode(encoded)).toHaveLength(32);
    }
  });

  it('the response key is optional and checked', () => {
    expect(deviceRegistrationResponseSchema.parse({})).toEqual({});
    expect(
      deviceRegistrationResponseSchema.safeParse({ seal_server_public_key: 'x' }).success,
    ).toBe(false);
  });
});

describe('connector approvals', () => {
  const ok = {
    local_agent: 'hermes',
    request_id: 'req-1',
    title: 'Run a command',
    description: 'rm -rf build',
    origin_label: 'from Telegram',
    expires_in_s: 300,
  };

  it('accepts a full request and one without an origin label', () => {
    expect(connectorApprovalCreateSchema.parse(ok)).toEqual(ok);
    const bare: Partial<typeof ok> = { ...ok };
    delete bare.origin_label;
    expect(connectorApprovalCreateSchema.safeParse(bare).success).toBe(true);
    expect(connectorApprovalCreateSchema.safeParse({ ...ok, description: '' }).success).toBe(true);
  });

  it('refuses out-of-range fields and unknown keys', () => {
    for (const bad of [
      { ...ok, request_id: '' },
      { ...ok, request_id: 'x'.repeat(129) },
      { ...ok, request_id: 'tab\there' },
      { ...ok, title: '' },
      { ...ok, title: 't'.repeat(81) },
      { ...ok, description: 'd'.repeat(501) },
      { ...ok, origin_label: 'o'.repeat(41) },
      { ...ok, expires_in_s: 9 },
      { ...ok, expires_in_s: 601 },
      { ...ok, expires_in_s: 30.5 },
      { ...ok, session_scope: 'abc' },
    ])
      expect(connectorApprovalCreateSchema.safeParse(bad).success).toBe(false);
  });

  it('describes an approval and caps pending ones at 3', () => {
    const view = {
      approval_id: 'msg_aaaaaaaaaaaaaaaaaaaa',
      status: 'pending',
      expires_at: '2026-11-28T10:00:00.000Z',
    };
    expect(connectorApprovalSchema.parse(view)).toEqual(view);
    expect(connectorApprovalSchema.safeParse({ ...view, status: 'approved' }).success).toBe(false);
    expect(CONNECTOR_APPROVALS_MAX_PENDING).toBe(3);
  });

  it('knows the new refusal codes', () => {
    for (const code of ['approval_private_chat', 'approvals_full', 'session_scoped'])
      expect(errorCodeSchema.safeParse(code).success).toBe(true);
  });
});
