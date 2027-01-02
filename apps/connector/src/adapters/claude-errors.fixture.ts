/**
 * Error lines Claude Code 2.1.332 really wrote to stdout (`--output-format stream-json`), captured
 * 2026-12-29 against a local server that answered with one fixed HTTP error (`no-internet`: nothing
 * listening). Ids, times and token counts are left out. Real failures in Claude Code's own session
 * files (2.1.275 to 2.1.335) have the same `error` values with the same statuses.
 */
const line = (text: string, fields: object) => ({
  type: 'assistant',
  message: {
    model: '<synthetic>',
    role: 'assistant',
    type: 'message',
    stop_reason: 'stop_sequence',
    content: [{ type: 'text', text }],
  },
  parent_tool_use_id: null,
  is_api_error_message: true,
  ...fields,
});

export const CLAUDE_ERROR_LINES = {
  bad_key: line('Invalid API key · Fix external API key', {
    error: 'authentication_failed',
    api_error_status: 401,
    api_error_type: 'authentication_error',
  }),
  forbidden: line('Failed to authenticate. API Error: 403 no', {
    error: 'authentication_failed',
    api_error_status: 403,
    api_error_type: 'permission_error',
  }),
  /** This one and `needs_credits`: text, `error` and status from real session files, not stdout. */
  signed_out: line('Failed to authenticate: OAuth session expired and could not be refreshed', {
    error: 'authentication_failed',
  }),
  needs_credits: line('Fable 5.2 requires usage credits. Switch to another model to continue.', {
    error: 'rate_limit',
    api_error_status: 429,
  }),
  rate_limit: line('API Error: Request rejected (429) · slow down', {
    error: 'rate_limit',
    api_error_status: 429,
    api_error_type: 'rate_limit_error',
  }),
  no_credit: line('Credit balance is too low', {
    error: 'billing_error',
    api_error_status: 400,
    api_error_type: 'invalid_request_error',
  }),
  server_500: line('API Error: 500 Internal server error. This is a server-side issue.', {
    error: 'server_error',
    api_error_status: 500,
    api_error_type: 'api_error',
  }),
  overloaded: line('API Error: 529 Overloaded. This is a server-side issue.', {
    error: 'server_error',
    api_error_status: 529,
    api_error_type: 'overloaded_error',
  }),
  no_internet: line('API Error: Connection refused (ECONNREFUSED)', {
    error: 'server_error',
    api_error: 'connection_failed',
  }),
  wrong_model: line("There's an issue with the selected model (claude-opus-5-5).", {
    error: 'model_not_found',
    api_error_status: 404,
    api_error_type: 'not_found_error',
  }),
  too_large: line('Request too large (max 32MB).', {
    error: 'invalid_request',
    api_error_status: 413,
    api_error_type: 'request_too_large',
  }),
} as const;

/** The line that ends the turn after any of them. */
export const CLAUDE_ERROR_RESULT = {
  type: 'result',
  subtype: 'success',
  is_error: true,
  terminal_reason: 'api_error',
};
