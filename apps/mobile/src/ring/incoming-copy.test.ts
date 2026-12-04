import { describe, expect, it } from 'vitest';

import { answerLabel, endedAnnouncement, micOffLine, REPLY_DECLINES } from './incoming-copy';

describe('incoming ring copy', () => {
  it('an AI app ring says Open chat', () => {
    expect(answerLabel({ aiApp: true, answering: false })).toBe('Open chat');
    expect(answerLabel({ aiApp: false, answering: false })).toBe('Answer');
    expect(answerLabel({ aiApp: false, answering: true })).toBe('Connecting…');
  });
  it('says when the microphone is off', () => {
    expect(micOffLine('granted')).toBeUndefined();
    expect(micOffLine('undetermined')).toBeUndefined();
    expect(micOffLine('denied')).toBe('Your microphone is off. Answer asks for it first.');
    expect(micOffLine('blocked')).toBe(
      'Your microphone is off for Twring. Turn it on in Settings to talk.',
    );
  });
  it('announces the ended state in one sentence', () => {
    expect(endedAnnouncement('missed')).toBe(
      "Missed call. It's in your call history. You can call back.",
    );
    expect(endedAnnouncement('answered_elsewhere')).toBe(
      'Answered on another device. Nothing to do here.',
    );
  });
  it('the reply sheet says it declines', () => {
    expect(REPLY_DECLINES).toBe('This declines the call.');
  });
});
