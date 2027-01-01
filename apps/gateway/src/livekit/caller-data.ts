import {
  MAX_PHONE_MESSAGE_BYTES,
  PHONE_TOPIC,
  parsePhoneMessage,
  type DeviceInfoMessage,
  type WrongLanguageMessage,
} from '@twring/contracts';

/**
 * Data packets one caller may send in a call, whatever their topic, size or content. The app sends
 * one when the call goes live and one per audio route change, so a real call stays far below it,
 * even one whose Bluetooth keeps dropping.
 */
export const MAX_CALLER_PACKETS = 1000;

export type CallerPacket =
  | { kind: 'device_info'; info: DeviceInfoMessage }
  /** The caller says the language the call changed to is wrong (ADR-069). */
  | { kind: 'wrong_language'; language: WrongLanguageMessage['language'] }
  | { kind: 'ignored' }
  /** Reported once: the caller is sending far more than the app ever does. */
  | { kind: 'flood' };

/**
 * Reads the caller's data packets. Every live call shares one process with the media pump, so each
 * packet is counted before anything else is looked at.
 */
export class CallerDataReader {
  private packets = 0;
  private readonly decoder = new TextDecoder();

  read(payload: Uint8Array, topic: string | undefined): CallerPacket {
    this.packets += 1;
    if (this.packets > MAX_CALLER_PACKETS) {
      return this.packets === MAX_CALLER_PACKETS + 1 ? { kind: 'flood' } : { kind: 'ignored' };
    }
    if (topic !== PHONE_TOPIC || payload.byteLength > MAX_PHONE_MESSAGE_BYTES) {
      return { kind: 'ignored' };
    }
    const message = parsePhoneMessage(this.decoder.decode(payload));
    switch (message?.type) {
      case undefined:
        return { kind: 'ignored' };
      case 'device_info':
        return { kind: 'device_info', info: message };
      case 'wrong_language':
        return { kind: 'wrong_language', language: message.language };
    }
  }
}
