import { describe, expect, it } from 'vitest';
import { accessResponseSchema, accessViaSchema, signupStatusResponseSchema } from './access';
import { errorCodeSchema } from './errors';

describe('access contracts', () => {
  it('accepts a full answer with the time places open again', () => {
    expect(
      accessResponseSchema.parse({
        member: false,
        full: true,
        opens_at: '2026-11-30T00:00:00.000Z',
      }),
    ).toEqual({ member: false, full: true, opens_at: '2026-11-30T00:00:00.000Z' });
  });
  it('still accepts the old member answer (apps 42 and 43)', () => {
    expect(accessResponseSchema.parse({ member: true, email: 'a@b.co' }).member).toBe(true);
  });
  it('status never carries counts', () => {
    expect(() => signupStatusResponseSchema.parse({ full: false, left: 3 })).toThrow();
  });
  it('knows where someone joined', () => {
    expect(accessViaSchema.parse('site')).toBe('site');
    expect(() => accessViaSchema.parse('mail')).toThrow();
  });
  it('has the invites_ended code', () => {
    expect(errorCodeSchema.options).toContain('invites_ended');
  });
});
