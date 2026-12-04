import { describe, expect, it, vi } from 'vitest';

const audio = vi.hoisted(() => ({
  response: { granted: false, canAskAgain: true, status: 'undetermined' },
  fail: false,
  requestRecordingPermissionsAsync: vi.fn(),
}));
vi.mock('expo-audio', () => ({
  AudioModule: {
    getRecordingPermissionsAsync: () =>
      audio.fail ? Promise.reject(new Error('boom')) : Promise.resolve(audio.response),
    requestRecordingPermissionsAsync: audio.requestRecordingPermissionsAsync,
  },
}));

import { microphonePermission } from './microphone';

it('reads the status without prompting', async () => {
  audio.response = { granted: true, canAskAgain: true, status: 'granted' };
  await expect(microphonePermission.status()).resolves.toBe('granted');
  audio.response = { granted: false, canAskAgain: false, status: 'denied' };
  await expect(microphonePermission.status()).resolves.toBe('blocked');
  audio.response = { granted: false, canAskAgain: true, status: 'denied' };
  await expect(microphonePermission.status()).resolves.toBe('denied');
  audio.response = { granted: false, canAskAgain: true, status: 'undetermined' };
  await expect(microphonePermission.status()).resolves.toBe('undetermined');
  audio.fail = true;
  await expect(microphonePermission.status()).resolves.toBe('undetermined');
});

describe('microphone prompt (iOS)', () => {
  it('shows the system prompt and maps the answer', async () => {
    audio.requestRecordingPermissionsAsync.mockResolvedValueOnce({
      granted: true,
      status: 'granted',
      canAskAgain: true,
    });
    await expect(microphonePermission.prompt?.()).resolves.toBe('granted');
    audio.requestRecordingPermissionsAsync.mockResolvedValueOnce({
      granted: false,
      status: 'denied',
      canAskAgain: false,
    });
    await expect(microphonePermission.prompt?.()).resolves.toBe('blocked');
  });

  it('treats a failed prompt as not decided', async () => {
    audio.requestRecordingPermissionsAsync.mockRejectedValueOnce(new Error('no module'));
    await expect(microphonePermission.prompt?.()).resolves.toBe('undetermined');
  });

  it('leaves the call path as it was: request never prompts', async () => {
    audio.requestRecordingPermissionsAsync.mockClear();
    await expect(microphonePermission.request()).resolves.toBe('undetermined');
    expect(audio.requestRecordingPermissionsAsync).not.toHaveBeenCalled();
  });
});
