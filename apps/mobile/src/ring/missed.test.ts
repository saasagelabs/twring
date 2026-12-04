import { describe, expect, it } from 'vitest';

import { parseCallBack } from './missed';

const AGENT = 'agt_abcdefghij0123456789';

describe('parseCallBack', () => {
  it('accepts a well-formed agent id with a name', () => {
    expect(parseCallBack({ call_back: AGENT, name: ' Claude ' })).toEqual({
      agentId: AGENT,
      name: 'Claude',
    });
    expect(parseCallBack({ call_back: AGENT })).toEqual({ agentId: AGENT });
  });

  it('rejects malformed agent ids', () => {
    expect(parseCallBack({})).toBeUndefined();
    expect(parseCallBack({ call_back: 'agt_short' })).toBeUndefined();
    expect(parseCallBack({ call_back: `${AGENT}&x=1` })).toBeUndefined();
    expect(parseCallBack({ call_back: 'AGT_ABCDEFGHIJ0123456789' })).toBeUndefined();
    expect(parseCallBack({ call_back: [AGENT, AGENT] })).toBeUndefined();
  });
});
