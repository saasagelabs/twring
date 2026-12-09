import { describe, expect, it } from 'vitest';

import { mp4DurationS, voiceNoteBilledSeconds } from './voice-note-length';

function box(type: string, body: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + body.length, 0);
  header.write(type, 4, 'latin1');
  return Buffer.concat([header, body]);
}

/** A minimal MP4: ftyp, mdat, then moov/mvhd (the order Android writes). */
function mp4Of(seconds: number, version: 0 | 1 = 0, mdatBytes = 16): Buffer {
  const timescale = 1000;
  let mvhd: Buffer;
  if (version === 0) {
    mvhd = Buffer.alloc(100);
    mvhd.writeUInt32BE(0, 0);
    mvhd.writeUInt32BE(timescale, 12);
    mvhd.writeUInt32BE(Math.round(seconds * timescale), 16);
  } else {
    mvhd = Buffer.alloc(112);
    mvhd.writeUInt32BE(0x01000000, 0);
    mvhd.writeUInt32BE(timescale, 20);
    mvhd.writeBigUInt64BE(BigInt(Math.round(seconds * timescale)), 24);
  }
  return Buffer.concat([
    box('ftyp', Buffer.from('M4A \0\0\0\0isomM4A ', 'latin1')),
    box('mdat', Buffer.alloc(mdatBytes)),
    box('moov', box('mvhd', mvhd)),
  ]);
}

describe('mp4DurationS', () => {
  it('reads a version 0 movie header after the media data', () => {
    expect(mp4DurationS(mp4Of(42.5))).toBe(42.5);
  });

  it('reads a version 1 movie header', () => {
    expect(mp4DurationS(mp4Of(7, 1))).toBe(7);
  });

  it('is undefined for bytes that are not an MP4 or are cut short', () => {
    expect(mp4DurationS(Buffer.from([1, 2, 3]))).toBeUndefined();
    expect(mp4DurationS(mp4Of(10).subarray(0, 60))).toBeUndefined();
  });
});

describe('voiceNoteBilledSeconds', () => {
  it('charges the length the audio itself says, not what the phone declared', () => {
    expect(voiceNoteBilledSeconds(mp4Of(60), 2_000)).toBe(60);
    expect(voiceNoteBilledSeconds(mp4Of(1.2), 30_000)).toBe(2);
  });

  it('without a readable length, charges the larger of the phone value and a size estimate', () => {
    // 100 kB at 16 kbps is 50 s.
    expect(voiceNoteBilledSeconds(Buffer.alloc(100_000), 2_000)).toBe(50);
    expect(voiceNoteBilledSeconds(Buffer.from([1, 2, 3]), 30_000)).toBe(30);
  });

  it('the size estimate stops at the note cap', () => {
    expect(voiceNoteBilledSeconds(Buffer.alloc(2_000_000), 2_000)).toBe(120);
  });

  it("trusts the header for the app's own notes (32 kbps), short and long", () => {
    // 1 s and 120 s of 32 kbps AAC: 4 kB and 480 kB of media.
    expect(voiceNoteBilledSeconds(mp4Of(1, 0, 4_000), 1_000)).toBe(1);
    expect(voiceNoteBilledSeconds(mp4Of(120, 0, 480_000), 1_000)).toBe(120);
    // Even a phone that ignored the 32 kbps setting and wrote 128 kbps is still believed.
    expect(voiceNoteBilledSeconds(mp4Of(60, 0, 960_000), 1_000)).toBe(60);
  });

  it('does not trust a header far shorter than the audio size allows (a forged MP4)', () => {
    // 480 kB is two minutes of the app's audio; a header saying 1 s is a lie: the size rules.
    expect(voiceNoteBilledSeconds(mp4Of(1, 0, 480_000), 1_000)).toBe(120);
    expect(voiceNoteBilledSeconds(mp4Of(1, 1, 480_000), 1_000)).toBe(120);
  });
});
