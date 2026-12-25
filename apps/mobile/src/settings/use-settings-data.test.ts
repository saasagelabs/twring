import { describe, expect, it, vi } from 'vitest';

vi.mock('@/api', () => ({
  ApiError: class ApiError extends Error {
    status?: number;
    constructor(kind: string, status?: number) {
      super(kind);
      this.status = status;
    }
  },
  twringApi: () => undefined,
}));
vi.mock('@/demo/demo-line', () => ({ demoLine: { generation: 0, apply: vi.fn() } }));
vi.mock('@/hooks/foreground', () => ({ useFocusRefresh: () => undefined }));
vi.mock('@/agents/agent-cache', () => ({ savedAgents: {} }));
vi.mock('@/saved/screens', () => ({ savedScreens: {} }));
vi.mock('@/language/store', () => ({ languageStore: { load: vi.fn() } }));

const { ApiError } = await import('@/api');
const { voiceAccountsAfterFailure } = await import('./use-settings-data');

describe('voiceAccountsAfterFailure', () => {
  it('hides the row on a 404: the server does not have the feature', () => {
    expect(
      voiceAccountsAfterFailure(
        'loading',
        new (ApiError as never as new (k: string, s: number) => Error)('http', 404),
      ),
    ).toBe('off');
  });
  it('keeps the row, as unavailable, on any other failure', () => {
    expect(voiceAccountsAfterFailure('loading', new Error('network'))).toBe('unavailable');
    expect(voiceAccountsAfterFailure('unavailable', new Error('network'))).toBe('unavailable');
  });
  it('keeps a row that already loaded', () => {
    expect(voiceAccountsAfterFailure('on', new Error('network'))).toBe('on');
  });
});
