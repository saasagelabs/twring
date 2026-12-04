const AGENT_ID = /^agt_[a-z0-9]{20}$/;

export interface CallBackLink {
  agentId: string;
  name?: string;
}

/**
 * The "Call back" action of a missed-call notification opens `/history?call_back=<agent>&name=…`.
 * Undefined unless `call_back` is a well-formed agent id.
 */
export function parseCallBack(params: {
  call_back?: string | string[];
  name?: string | string[];
}): CallBackLink | undefined {
  const agentId = params.call_back;
  if (typeof agentId !== 'string' || !AGENT_ID.test(agentId)) return undefined;
  const name = typeof params.name === 'string' ? params.name.trim().slice(0, 80) : '';
  return name === '' ? { agentId } : { agentId, name };
}
