import { beforeEach, expect, it, vi } from 'vitest';

const perm = vi.hoisted(() => ({ check: vi.fn(), request: vi.fn() }));
vi.mock('react-native', () => ({
  PermissionsAndroid: {
    PERMISSIONS: { RECORD_AUDIO: 'android.permission.RECORD_AUDIO' },
    RESULTS: { GRANTED: 'granted', DENIED: 'denied', NEVER_ASK_AGAIN: 'never_ask_again' },
    check: perm.check,
    request: perm.request,
  },
}));

import { microphonePermission } from './microphone.android';

beforeEach(() => {
  perm.check.mockReset();
  perm.request.mockReset();
});

it('status checks without prompting', async () => {
  perm.check.mockResolvedValueOnce(true);
  await expect(microphonePermission.status()).resolves.toBe('granted');
  perm.check.mockResolvedValueOnce(false);
  await expect(microphonePermission.status()).resolves.toBe('undetermined');
  perm.check.mockRejectedValueOnce(new Error('x'));
  await expect(microphonePermission.status()).resolves.toBe('undetermined');
  expect(perm.request).not.toHaveBeenCalled();
});
