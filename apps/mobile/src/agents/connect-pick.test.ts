import { expect, it, vi } from 'vitest';

vi.mock('@/auth', () => ({ addBeforeSignOut: () => undefined }));
vi.mock('../threads/chats', () => ({ currentScope: () => undefined }));

import { memoryStore, type JsonStore } from '../threads/outbox-storage';
import { createConnectPick } from './connect-pick';

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function setup() {
  const files = new Map<string, ReturnType<typeof memoryStore>>();
  const store = (scope: string): JsonStore => {
    if (!files.has(scope)) files.set(scope, memoryStore());
    return files.get(scope)!;
  };
  const account = { scope: 'hosted_u1' as string | undefined };
  const make = () => createConnectPick(() => account.scope, store);
  return { files, store, account, make };
}

it('is there after the next start, and not ready before the file is read', async () => {
  const { make } = setup();
  await make().save('hermes');
  const next = make();
  const heard = vi.fn();
  next.subscribe(heard);
  expect(next.snapshot()).toEqual({ ready: false });
  await settle();
  expect(next.snapshot()).toEqual({ ready: true, agent: 'hermes' });
  expect(next.snapshot()).toBe(next.snapshot());
  expect(heard).toHaveBeenCalledTimes(1);
});

it('is never shown to another account, and comes back for its own', async () => {
  const { make, account } = setup();
  const pick = make();
  await pick.save('codex');
  account.scope = 'hosted_u2';
  pick.snapshot();
  await settle();
  expect(pick.snapshot()).toEqual({ ready: true });
  account.scope = 'hosted_u1';
  pick.snapshot();
  await settle();
  expect(pick.snapshot().agent).toBe('codex');
  account.scope = undefined;
  expect(pick.snapshot()).toEqual({ ready: true });
  await pick.save('hermes');
});

it('is gone for good once cleared, also while the file is still being read', async () => {
  const { make, files } = setup();
  await make().save('codex');
  const next = make();
  next.snapshot();
  await next.forget();
  await settle();
  expect(next.snapshot()).toEqual({ ready: true });
  expect(files.get('hosted_u1')?.value).toBeUndefined();
});

it('a pick made while the file is read wins over the saved one', async () => {
  const { make } = setup();
  await make().save('codex');
  const next = make();
  next.snapshot();
  void next.save('hermes');
  await settle();
  expect(next.snapshot().agent).toBe('hermes');
});

it('reads an odd or unreadable file as no pick, so Home never waits for it', async () => {
  const { make, store, account } = setup();
  await store('hosted_u1').save({ agent: 'gemini' });
  const odd = make();
  odd.snapshot();
  const broken = createConnectPick(
    () => account.scope,
    () => ({ ...memoryStore(), load: () => Promise.reject(new Error('unreadable')) }),
  );
  broken.snapshot();
  await settle();
  expect(odd.snapshot()).toEqual({ ready: true });
  expect(broken.snapshot()).toEqual({ ready: true });
});

it('remembers that the one line was shown, for the picked agent only', async () => {
  const { make } = setup();
  const pick = make();
  await pick.save('hermes');
  pick.lineShown('codex');
  expect(pick.snapshot()).toEqual({ ready: true, agent: 'hermes' });
  pick.lineShown('hermes');
  expect(pick.snapshot()).toEqual({ ready: true, agent: 'hermes', line: true });
  await pick.save('codex');
  expect(pick.snapshot()).toEqual({ ready: true, agent: 'codex' });
  pick.lineShown('codex');
  const next = make();
  next.snapshot();
  await vi.waitFor(() =>
    expect(next.snapshot()).toEqual({ ready: true, agent: 'codex', line: true }),
  );
});
