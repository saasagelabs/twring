import { describe, expect, it } from 'vitest';

import { createCartesiaStt } from './cartesia-stt';
import { createDeepgramStt } from './deepgram-stt';
import { createFailoverStt } from './failover-stt';
import { fakeSocketFactory } from './testing';
import type { SttEvent } from './types';

describe('hearing failover with the real adapters on fake sockets', () => {
  it('a 402 handshake on Deepgram opens Cartesia, and its turns flow', async () => {
    const deepgramSockets = fakeSocketFactory(false);
    const cartesiaSockets = fakeSocketFactory();
    const moves: string[] = [];
    const stt = createFailoverStt(
      [
        {
          id: 'deepgram',
          vendor: 'deepgram',
          provider: createDeepgramStt({
            apiKey: 'fake-dg',
            model: 'flux-general-en',
            socketFactory: deepgramSockets,
          }),
        },
        {
          id: 'cartesia',
          vendor: 'cartesia',
          provider: createCartesiaStt({ apiKey: 'fake-cart', socketFactory: cartesiaSockets }),
        },
      ],
      { onFailover: (from, to, reason) => moves.push(`${from}>${to}:${reason}`) },
    );
    const events: SttEvent[] = [];
    const opening = stt.open((e) => events.push(e), new AbortController().signal);
    deepgramSockets.sockets[0]!.refuseHandshake(402);
    const session = await opening;
    expect(moves).toEqual(['deepgram>cartesia:open_402']);
    expect(stt.name).toBe('deepgram-flux→cartesia-ink-whisper');
    const socket = cartesiaSockets.sockets[0]!;
    socket.receive({ type: 'transcript', is_final: true, text: 'hello' });
    socket.receive({ type: 'flush_done' });
    // flush_done before finalize is ignored: the turn ends on Twring's own endpointing.
    expect(events).toEqual([
      { type: 'speech_started', turnIndex: 0 },
      { type: 'partial', turnIndex: 0, text: 'hello' },
    ]);
    await session.close();
  });
});
