import { describe, expect, it } from 'vitest';

import { callTitle, DEV_LINE_TITLE, lostCall, RECONNECTING_DETAIL } from './live-copy';

describe('live call copy', () => {
  it('the title is the agent name, never the test line for a real agent', () => {
    expect(callTitle({ agentId: 'agt_x', paramName: 'Claude', agentName: undefined })).toBe(
      'Claude',
    );
    expect(callTitle({ agentId: 'agt_x', paramName: undefined, agentName: 'Codex' })).toBe('Codex');
    expect(callTitle({ agentId: 'agt_x', paramName: ' ', agentName: undefined })).toBe(
      'Your agent',
    );
    expect(callTitle({ agentId: undefined, paramName: undefined, agentName: undefined })).toBe(
      DEV_LINE_TITLE,
    );
  });

  it('says the call is still active while reconnecting', () => {
    expect(RECONNECTING_DETAIL).toBe('Your call is still active');
  });

  it('a call that connected and then failed is lost', () => {
    const failed = {
      status: 'FAILED',
      error: { code: 'NETWORK_LOST', message: 'x', retryable: true },
    };
    expect(lostCall(failed as never, 1000)).toBe(true);
    expect(lostCall(failed as never, undefined)).toBe(false);
    expect(lostCall({ status: 'ENDED' } as never, 1000)).toBe(false);
  });

  it('a call that ended because the calling time ran out is not lost', () => {
    for (const code of ['DAILY_LIMIT_REACHED', 'MINUTES_USED_UP']) {
      const failed = { status: 'FAILED', error: { code, message: 'x', retryable: false } };
      expect(lostCall(failed as never, 1000)).toBe(false);
    }
  });
});
