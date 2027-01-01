import { MAX_PHONE_MESSAGE_BYTES, PHONE_TOPIC } from '@twring/contracts';
import { describe, expect, it } from 'vitest';

import { CallerDataReader, MAX_CALLER_PACKETS } from './caller-data';

const bytes = (value: unknown) =>
  new TextEncoder().encode(typeof value === 'string' ? value : JSON.stringify(value));
const report = {
  v: 1,
  type: 'device_info',
  route: 'speaker',
  platform: 'android',
  os: '36',
  model: 'moto g86 5G',
  app_build: '86',
};

describe('CallerDataReader', () => {
  it("reads the phone's device report", () => {
    expect(new CallerDataReader().read(bytes(report), PHONE_TOPIC)).toEqual({
      kind: 'device_info',
      info: report,
    });
  });

  it('reads that the language shown is wrong', () => {
    const wrong = { v: 1, type: 'wrong_language', language: 'ta' };
    const reader = new CallerDataReader();
    expect(reader.read(bytes(wrong), PHONE_TOPIC)).toEqual({
      kind: 'wrong_language',
      language: 'ta',
    });
    expect(reader.read(bytes({ ...wrong, language: 'xx' }), PHONE_TOPIC)).toEqual({
      kind: 'ignored',
    });
  });

  it('ignores other topics, large packets and anything malformed', () => {
    const reader = new CallerDataReader();
    const ignored = { kind: 'ignored' };
    expect(reader.read(bytes(report), 'cord.status')).toEqual(ignored);
    expect(reader.read(bytes(report), undefined)).toEqual(ignored);
    expect(reader.read(new Uint8Array(MAX_PHONE_MESSAGE_BYTES + 1), PHONE_TOPIC)).toEqual(ignored);
    expect(reader.read(bytes('{'), PHONE_TOPIC)).toEqual(ignored);
    expect(reader.read(new Uint8Array([0xff, 0xfe, 0x00]), PHONE_TOPIC)).toEqual(ignored);
  });

  it('reports a flood once, counting packets it would never read', () => {
    const reader = new CallerDataReader();
    for (let i = 0; i < MAX_CALLER_PACKETS; i += 1) {
      expect(reader.read(bytes('x'), 'anything')).toEqual({ kind: 'ignored' });
    }
    expect(reader.read(bytes(report), PHONE_TOPIC)).toEqual({ kind: 'flood' });
    expect(reader.read(bytes(report), PHONE_TOPIC)).toEqual({ kind: 'ignored' });
  });
});
