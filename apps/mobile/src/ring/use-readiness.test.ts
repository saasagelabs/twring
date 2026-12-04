import { beforeEach, expect, it, vi } from 'vitest';

// The hook is run as a plain function: React's hooks are replaced so no renderer is needed.
const h = vi.hoisted(() => ({
  setRing: vi.fn(),
  setMicrophone: vi.fn(),
  setRead: vi.fn(),
  states: [] as unknown[],
  calls: 0,
  cleanups: [] as (() => void)[],
  status: vi.fn(),
  request: vi.fn(),
  prompt: vi.fn(),
  hasPrompt: true,
  openSettings: vi.fn(),
  allow: vi.fn(),
  openNotificationSettings: vi.fn(),
  permissions: vi.fn(),
}));

vi.mock('react', () => ({
  useState: (initial: unknown) => {
    const slot = h.calls++;
    const setter = slot === 0 ? h.setRing : slot === 1 ? h.setMicrophone : h.setRead;
    return [typeof initial === 'function' ? (initial as () => unknown)() : initial, setter];
  },
  useRef: (value: unknown) => ({ current: value }),
  useCallback: (fn: unknown) => fn,
  useEffect: (fn: () => (() => void) | void) => {
    const cleanup = fn();
    if (cleanup) h.cleanups.push(cleanup);
  },
}));
vi.mock('react-native', () => ({
  AppState: { addEventListener: () => ({ remove: vi.fn() }) },
  Linking: { openSettings: h.openSettings },
  Platform: { OS: 'android', constants: {} },
}));
vi.mock('@/platform/microphone', () => ({
  microphonePermission: {
    status: h.status,
    request: h.request,
    // Absent on Android, present on iOS: the hook picks its path by this.
    get prompt() {
      return h.hasPrompt ? h.prompt : undefined;
    },
  },
}));
vi.mock('@/platform/ring', () => ({
  ringPlatform: {
    supported: true,
    permissions: h.permissions,
    openNotificationSettings: h.openNotificationSettings,
  },
}));
vi.mock('./service', () => ({ allowNotifications: h.allow }));

import { useReadiness } from './use-readiness';

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  h.calls = 0;
  h.cleanups.length = 0;
  h.setRing.mockReset();
  h.setMicrophone.mockReset();
  h.setRead.mockReset();
  h.status.mockReset().mockResolvedValue('granted');
  h.request.mockReset().mockResolvedValue('granted');
  h.prompt.mockReset().mockResolvedValue('granted');
  h.hasPrompt = true;
  h.openSettings.mockReset();
  h.allow.mockReset().mockResolvedValue(true);
  h.openNotificationSettings.mockReset();
  h.permissions.mockReset().mockReturnValue({ notifications: false });
});

it('keeps the previous microphone state when status() rejects, but re-reads ring permissions', async () => {
  h.status.mockRejectedValue(new Error('native'));
  useReadiness();
  await flush();
  expect(h.setMicrophone).not.toHaveBeenCalled();
  expect(h.setRing).toHaveBeenCalledTimes(1);
});

it('marks the first read done, even when the microphone could not be read', async () => {
  h.status.mockRejectedValue(new Error('native'));
  useReadiness();
  expect(h.setRead).not.toHaveBeenCalled();
  await flush();
  expect(h.setRead).toHaveBeenCalledWith(true);
});

it('sets both states when status() resolves', async () => {
  useReadiness();
  await flush();
  expect(h.setMicrophone).toHaveBeenCalledWith('granted');
});

it('does not set state after unmount', async () => {
  useReadiness();
  h.setRing.mockClear();
  h.cleanups.forEach((cleanup) => cleanup());
  await flush();
  expect(h.setMicrophone).not.toHaveBeenCalled();
  expect(h.setRing).not.toHaveBeenCalled();
});

it('fix() swallows a rejecting platform call and still refreshes', async () => {
  const readiness = useReadiness();
  await flush();
  h.setMicrophone.mockClear();
  h.status.mockClear();
  h.prompt.mockRejectedValue(new Error('denied'));
  await expect(readiness.fix('microphone')).resolves.toBeUndefined();
  await flush();
  // fix() reads status() once for the iOS path, then refresh() reads it again.
  expect(h.status).toHaveBeenCalledTimes(2);
  expect(h.setMicrophone).toHaveBeenCalledWith('granted');
});

it('uses the up-front prompt when the platform has one', async () => {
  const readiness = useReadiness();
  await flush();
  await readiness.fix('microphone');
  expect(h.prompt).toHaveBeenCalledTimes(1);
  expect(h.request).not.toHaveBeenCalled();
});

it('iOS first denial: shows the prompt and never opens Settings on that tap', async () => {
  const readiness = useReadiness();
  await flush();
  h.status.mockResolvedValue('undetermined');
  h.prompt.mockResolvedValue('blocked');
  await readiness.fix('microphone');
  expect(h.prompt).toHaveBeenCalledTimes(1);
  expect(h.openSettings).not.toHaveBeenCalled();
});

it('iOS already blocked: opens Settings and does not prompt again', async () => {
  const readiness = useReadiness();
  await flush();
  h.status.mockResolvedValue('blocked');
  await readiness.fix('microphone');
  expect(h.openSettings).toHaveBeenCalledTimes(1);
  expect(h.prompt).not.toHaveBeenCalled();
});

it('Android (no prompt): opens Settings when the request comes back blocked', async () => {
  h.hasPrompt = false;
  const readiness = useReadiness();
  await flush();
  h.request.mockResolvedValue('blocked');
  await readiness.fix('microphone');
  expect(h.openSettings).toHaveBeenCalledTimes(1);
});

it('Android (no prompt): does not open Settings on a plain denial', async () => {
  h.hasPrompt = false;
  const readiness = useReadiness();
  await flush();
  h.request.mockResolvedValue('denied');
  await readiness.fix('microphone');
  expect(h.openSettings).not.toHaveBeenCalled();
});
