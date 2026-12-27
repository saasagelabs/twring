import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ identity: vi.fn(), peek: vi.fn(), keep: vi.fn() }));

vi.mock('@/api', () => ({
  ApiError: class ApiError extends Error {
    status?: number;
    constructor(kind: string, status?: number) {
      super(kind);
      this.status = status;
    }
  },
  twringApi: () => ({ identity: mocks.identity }),
}));
vi.mock('@/demo/demo-line', () => ({ demoLine: { generation: 0, apply: vi.fn() } }));
vi.mock('@/hooks/foreground', () => ({ useFocusRefresh: () => undefined }));
vi.mock('@/agents/agent-cache', () => ({ savedAgents: {} }));
vi.mock('@/saved/screens', () => ({ savedScreens: { peek: mocks.peek, saver: () => mocks.keep } }));
vi.mock('@/language/store', () => ({ languageStore: { load: vi.fn() } }));

const { ApiError } = await import('@/api');
const { loadIdentity, voiceAccountsAfterFailure } = await import('./use-settings-data');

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

describe('the Twring ID and username rows', () => {
  const failed = (status: number) =>
    new (ApiError as never as new (k: string, s: number) => Error)('http', status);
  const mine = { twring_id: 'TW-7K4M-9XQ2', username: 'rish' };
  const show = vi.fn();
  beforeEach(() => vi.resetAllMocks());

  it('shows the saved copy at once, then keeps what the server says', async () => {
    mocks.peek.mockReturnValue(mine);
    mocks.identity.mockResolvedValue({ ...mine, username: 'asha' });
    await loadIdentity(new AbortController().signal, show);
    expect(show.mock.calls).toEqual([[mine], [{ ...mine, username: 'asha' }]]);
    expect(mocks.keep).toHaveBeenCalledExactlyOnceWith({ ...mine, username: 'asha' });
  });
  it('a 404 hides the rows, also at the next start', async () => {
    mocks.identity.mockRejectedValue(failed(404));
    await loadIdentity(new AbortController().signal, show);
    expect(show).toHaveBeenLastCalledWith(undefined);
    expect(mocks.keep).toHaveBeenCalledWith(null);
  });
  it.each([failed(503), new Error('network')])('%s keeps the rows', async (reason) => {
    mocks.peek.mockReturnValue(mine);
    mocks.identity.mockRejectedValue(reason);
    await loadIdentity(new AbortController().signal, show);
    expect(show.mock.calls).toEqual([[mine]]);
    expect(mocks.keep).not.toHaveBeenCalled();
  });
  it('an answer after the screen was left changes nothing', async () => {
    const left = new AbortController();
    mocks.identity.mockImplementation(() => {
      left.abort();
      return Promise.resolve(mine);
    });
    await loadIdentity(left.signal, show);
    expect(show).not.toHaveBeenCalled();
    expect(mocks.keep).not.toHaveBeenCalled();
  });
});
