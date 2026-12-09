import { describe, expect, it } from 'vitest';

import {
  MAX_LINK_DROPS,
  REPLAY_SAMPLES,
  classifySttFailure,
  createFailoverStt,
  type SttLink,
} from './failover-stt';
import { SttHealth, type SttLinkId } from './stt-health';
import { FakeSttProvider } from './testing';
import type { SttEvent, SttSession, VoiceError, VoiceProviderError } from './types';

/** A fake that records each chunk's length, to check replay. */
class RecordingStt extends FakeSttProvider {
  chunks: number[] = [];
  override open(onEvent: (event: SttEvent) => void): Promise<SttSession> {
    return super.open(onEvent).then((session) => ({
      ...session,
      sendAudio: (samples: Int16Array) => {
        this.chunks.push(samples.length);
        session.sendAudio(samples);
      },
    }));
  }
}

function chain(options: { backup?: boolean; own?: boolean; health?: SttHealth } = {}) {
  const deepgram = new RecordingStt('deepgram-flux');
  const backup = new RecordingStt('deepgram-flux');
  const cartesia = new RecordingStt('cartesia-ink-whisper');
  const links: SttLink[] = [
    { id: 'deepgram', vendor: 'deepgram', provider: deepgram },
    ...(options.backup === false
      ? []
      : [{ id: 'deepgram_backup' as const, vendor: 'deepgram' as const, provider: backup }]),
    { id: 'cartesia', vendor: 'cartesia', provider: cartesia },
  ];
  const moves: [SttLinkId, SttLinkId, string][] = [];
  const allFailed: (readonly SttLinkId[])[] = [];
  const stt = createFailoverStt(links, {
    onFailover: (from, to, reason) => moves.push([from, to, reason]),
    onAllFailed: (tried) => allFailed.push(tried),
    ...(options.own === true && { failsOver: (e: VoiceError) => e.code !== 'auth_failed' }),
    ...(options.health !== undefined && { health: options.health }),
  });
  return { stt, deepgram, backup, cartesia, moves, allFailed };
}

const signal = () => new AbortController().signal;
const refused = (status: number): VoiceError => ({
  code: status === 429 ? 'connection_lost' : 'auth_failed',
  recoverable: status === 429,
  providerStatus: status,
});

describe('classifySttFailure', () => {
  it('sorts key problems, outages and glitches', () => {
    expect(classifySttFailure(refused(401), 'open')).toBe('key');
    expect(classifySttFailure(refused(402), 'session')).toBe('key');
    expect(classifySttFailure(refused(429), 'open')).toBe('key');
    expect(classifySttFailure({ code: 'connection_lost', recoverable: true }, 'open')).toBe(
      'outage',
    );
    expect(
      classifySttFailure(
        { code: 'connection_lost', recoverable: true, providerStatus: 503 },
        'session',
      ),
    ).toBe('outage');
    expect(classifySttFailure({ code: 'connection_lost', recoverable: true }, 'session')).toBe(
      'stay',
    );
  });
});

describe('createFailoverStt', () => {
  it.each([401, 402, 403, 429])('moves a %i at open to the backup key', async (status) => {
    const c = chain();
    c.deepgram.failNextOpen = refused(status);
    await c.stt.open(() => undefined, signal());
    expect(c.backup.opens).toBe(1);
    expect(c.cartesia.opens).toBe(0);
    expect(c.moves).toEqual([['deepgram', 'deepgram_backup', `open_${status}`]]);
    expect(c.stt.name).toBe('deepgram-flux→deepgram-flux');
  });

  it('moves an outage past the backup key to Cartesia', async () => {
    const c = chain();
    c.deepgram.failNextOpen = { code: 'connection_lost', recoverable: true };
    await c.stt.open(() => undefined, signal());
    expect(c.backup.opens).toBe(0);
    expect(c.cartesia.opens).toBe(1);
    expect(c.moves).toEqual([['deepgram', 'cartesia', 'open_connection_lost']]);
  });

  it('throws a recoverable error when every link fails, and starts over next time', async () => {
    const c = chain();
    c.deepgram.failNextOpen = refused(401);
    c.backup.failNextOpen = refused(402);
    c.cartesia.failNextOpen = refused(401);
    const error: unknown = await c.stt.open(() => undefined, signal()).catch((e: unknown) => e);
    expect((error as VoiceProviderError).error).toEqual({
      code: 'connection_lost',
      recoverable: true,
    });
    expect(c.allFailed).toEqual([['deepgram', 'deepgram_backup', 'cartesia']]);
    await c.stt.open(() => undefined, signal());
    expect(c.deepgram.opens).toBe(2);
  });

  it('re-emits a mid-call refusal as recoverable and opens the next link', async () => {
    const c = chain();
    const events: SttEvent[] = [];
    await c.stt.open((e) => events.push(e), signal());
    c.deepgram.send({ type: 'error', error: refused(402) });
    expect(events).toEqual([
      { type: 'error', error: { code: 'connection_lost', recoverable: true, providerStatus: 402 } },
    ]);
    expect(c.moves).toEqual([['deepgram', 'deepgram_backup', 'session_402']]);
    await c.stt.open(() => undefined, signal());
    expect(c.backup.opens).toBe(1);
    expect(c.deepgram.opens).toBe(1);
  });

  it('stays on a link for one drop and moves after three with no finished turn', async () => {
    const c = chain();
    const drop = { type: 'error', error: { code: 'connection_lost', recoverable: true } } as const;
    await c.stt.open(() => undefined, signal());
    c.deepgram.send(drop);
    await c.stt.open(() => undefined, signal());
    c.deepgram.send({ type: 'turn_ended', turnIndex: 0, text: 'hi' });
    for (let i = 0; i < MAX_LINK_DROPS - 1; i += 1) {
      c.deepgram.send(drop);
      await c.stt.open(() => undefined, signal());
    }
    expect(c.moves).toEqual([]);
    c.deepgram.send(drop);
    expect(c.moves).toEqual([['deepgram', 'cartesia', 'session_drops']]);
  });

  it('never moves back to an earlier link', async () => {
    const c = chain();
    c.deepgram.failNextOpen = refused(401);
    await c.stt.open(() => undefined, signal());
    await c.stt.open(() => undefined, signal());
    expect(c.deepgram.opens).toBe(1);
    expect(c.backup.opens).toBe(2);
  });

  it('keeps an own-key refusal and never uses the backup Deepgram key', async () => {
    const c = chain({ own: true, backup: false });
    c.deepgram.failNextOpen = refused(401);
    const error: unknown = await c.stt.open(() => undefined, signal()).catch((e: unknown) => e);
    expect((error as VoiceProviderError).error.code).toBe('auth_failed');
    expect(c.cartesia.opens).toBe(0);
    const events: SttEvent[] = [];
    await c.stt.open((e) => events.push(e), signal());
    c.deepgram.send({ type: 'error', error: { code: 'auth_failed', recoverable: false } });
    expect(events).toEqual([{ type: 'error', error: { code: 'auth_failed', recoverable: false } }]);
    c.deepgram.failNextOpen = { code: 'connection_lost', recoverable: true };
    await c.stt.open(() => undefined, signal());
    expect(c.cartesia.opens).toBe(1);
  });

  it('replays an unfinished turn, capped, and nothing between turns', async () => {
    const c = chain();
    const session = await c.stt.open(() => undefined, signal());
    session.sendAudio(new Int16Array(16_000));
    c.deepgram.send({ type: 'turn_ended', turnIndex: 0, text: 'done' });
    c.deepgram.send({ type: 'error', error: refused(402) });
    await c.stt.open(() => undefined, signal());
    expect(c.backup.chunks).toEqual([]);

    const second = await c.stt.open(() => undefined, signal());
    c.backup.send({ type: 'speech_started', turnIndex: 0 });
    second.sendAudio(new Int16Array(16_000));
    second.sendAudio(new Int16Array(16_000));
    c.backup.send({ type: 'error', error: refused(429) });
    await c.stt.open(() => undefined, signal());
    expect(c.cartesia.chunks.reduce((a, b) => a + b, 0)).toBe(REPLAY_SAMPLES);
  });

  it('throws at once when already aborted, and closes a session opened after abort', async () => {
    const c = chain();
    const controller = new AbortController();
    controller.abort(new Error('gone'));
    await expect(c.stt.open(() => undefined, controller.signal)).rejects.toThrow('gone');
    expect(c.deepgram.opens).toBe(0);

    const late = new AbortController();
    const original = c.deepgram.open.bind(c.deepgram);
    c.deepgram.open = (onEvent) =>
      original(onEvent).then((s) => {
        late.abort(new Error('late'));
        return s;
      });
    await expect(c.stt.open(() => undefined, late.signal)).rejects.toThrow('late');
    expect(c.deepgram.closed).toBe(1);
  });

  it('skips a link the shared health marked down, for new calls too', async () => {
    let now = 0;
    const health = new SttHealth(() => now);
    const first = chain({ health });
    first.deepgram.failNextOpen = refused(402);
    await first.stt.open(() => undefined, signal());
    const second = chain({ health });
    await second.stt.open(() => undefined, signal());
    expect(second.deepgram.opens).toBe(0);
    expect(second.backup.opens).toBe(1);
    now += 11 * 60_000;
    const third = chain({ health });
    await third.stt.open(() => undefined, signal());
    // The expired link is probed in the background; this call still uses the next link.
    expect(third.deepgram.opens).toBe(1);
    expect(third.backup.opens).toBe(1);
  });

  it('logs only codes', async () => {
    const c = chain();
    c.deepgram.failNextOpen = refused(401);
    await c.stt.open(() => undefined, signal());
    expect(JSON.stringify(c.moves)).toMatch(/^[\w[\]",]+$/);
  });
});
