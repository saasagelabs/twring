// The test server passes a one-use loopback address and token through stdin.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { RestSseAdapter } from '../../packages/agent-adapter/src/rest-sse-adapter.ts';

const { url, token } = JSON.parse(readFileSync(0, 'utf8'));
assert.equal(new URL(url).hostname, '127.0.0.1');
const adapter = new RestSseAdapter({ url, token });
const context = { callId: 'test-call', sessionId: 'session' };

async function turn(turnId, text, interrupt = false) {
  const now = new Date().toISOString();
  const input = { ...context, turnId, role: 'user', text, startedAt: now, committedAt: now };
  const stop = new AbortController();
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(60000)]);
  const events = [];
  for await (const event of adapter.sendTurn(input, signal)) {
    assert.equal(event.turn_id, turnId);
    events.push(event);
    if (interrupt && event.type === 'activity') stop.abort();
  }
  return events;
}

await adapter.connect(context, AbortSignal.timeout(5000));
try {
  const first = await turn('one', 'When is the next train?', true);
  assert.deepEqual(
    first.map((e) => e.type),
    ['run.started', 'activity'],
  );
  const second = await turn('two', 'When is the next train?');
  const third = await turn('three', 'Say that again');
  assert.ok(second.some((e) => e.type === 'activity'));
  assert.ok(!third.some((e) => e.type === 'activity'));
  for (const events of [second, third]) {
    const chunks = events.filter((e) => e.type === 'text.delta');
    assert.ok(chunks.length > 1);
    assert.equal(chunks.map((e) => e.delta).join(''), 'The next train leaves at 12:15.');
    assert.equal(events.at(-1).type, 'done');
    assert.equal(events.at(-1).status, 'completed');
  }
} finally {
  await adapter.close();
}
