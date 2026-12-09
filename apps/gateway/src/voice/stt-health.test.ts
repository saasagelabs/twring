import { describe, expect, it } from 'vitest';

import { recordingLogger } from '../calls/testing';

import { KEY_COOLDOWN_MS, OUTAGE_COOLDOWN_MS, SttHealth } from './stt-health';

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('SttHealth', () => {
  it('keeps a key problem down for 10 minutes and an outage for 60 seconds', () => {
    let now = 0;
    const health = new SttHealth(() => now);
    health.markDown('deepgram', 'key', 'open_402');
    health.markDown('cartesia', 'outage', 'open_5xx');
    now = OUTAGE_COOLDOWN_MS - 1;
    expect(health.usable('cartesia')).toBe(false);
    now = KEY_COOLDOWN_MS - 1;
    expect(health.usable('deepgram')).toBe(false);
    expect(health.usable('deepgram_backup')).toBe(true);
  });

  it('runs one probe at a time and restores only after it succeeds', async () => {
    let now = 0;
    const logger = recordingLogger();
    const health = new SttHealth(() => now, logger);
    health.markDown('deepgram', 'outage', 'open_5xx');
    now = OUTAGE_COOLDOWN_MS;
    let probes = 0;
    let finish: (() => void) | undefined;
    const probe = () =>
      new Promise<void>((resolve) => {
        probes += 1;
        finish = resolve;
      });
    expect(health.usable('deepgram', probe)).toBe(false);
    expect(health.usable('deepgram', probe)).toBe(false);
    expect(probes).toBe(1);
    finish!();
    await flush();
    expect(health.usable('deepgram')).toBe(true);
    expect(logger.names()).toEqual(['stt_link_down', 'stt_link_restored']);
  });

  it('re-arms the cooldown when a probe fails', async () => {
    let now = 0;
    const health = new SttHealth(() => now);
    health.markDown('deepgram', 'key', 'open_401');
    now = KEY_COOLDOWN_MS;
    expect(health.usable('deepgram', () => Promise.reject(new Error('refused')))).toBe(false);
    await flush();
    now = KEY_COOLDOWN_MS * 2 - 1;
    expect(health.usable('deepgram', () => Promise.resolve())).toBe(false);
    expect(health.isDown('deepgram')).toBe(true);
  });

  it('logs stt_link_down once per transition', () => {
    const logger = recordingLogger();
    const health = new SttHealth(() => 0, logger);
    health.markDown('deepgram', 'key', 'open_402');
    health.markDown('deepgram', 'key', 'session_402');
    expect(logger.events).toEqual([
      {
        level: 'warn',
        fields: {
          event: 'stt_link_down',
          link: 'deepgram',
          reason_code: 'open_402',
          cooldown_s: 600,
        },
      },
    ]);
  });
});
