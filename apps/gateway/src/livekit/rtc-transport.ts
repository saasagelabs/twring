import {
  GATEWAY_END_REASON_ATTRIBUTE,
  GATEWAY_STATE_ATTRIBUTE,
  STATUS_TOPIC,
  type GatewayEndReason,
  type GatewayState,
} from '@twring/contracts';
import {
  AudioFrame,
  AudioSource,
  AudioStream,
  DisconnectReason,
  LocalAudioTrack,
  Room,
  RoomEvent,
  TrackKind,
  TrackPublishOptions,
  TrackSource,
  type RemoteParticipant,
  type RemoteTrack,
} from '@livekit/rtc-node';

import { FRAME_MS, SAMPLE_RATE, SAMPLES_PER_FRAME } from '../audio/pcm';
import type {
  MediaTransport,
  TransportEvent,
  TransportHandlers,
  TransportParams,
} from '../calls/transport';
import { CallerDataReader } from './caller-data';
import type { IsolationLease, VoiceIsolationProvider } from './voice-isolation';

/** How much gateway audio LiveKit may buffer ahead of playout. Small keeps barge-in snappy later. */
const OUTPUT_QUEUE_MS = 200;
/** The isolated stream runs at the STT rate. */
const CLEAN_SAMPLE_RATE = 16_000;
/** No isolated frame after this many plain ones (2 s): it did not start. */
const CLEAN_START_FRAMES = 2_000 / FRAME_MS;
/** Plain frames after the isolated stream stopped that may still be the track's own end (250 ms). */
const CLEAN_OVER_FRAMES = Math.floor(250 / FRAME_MS);

type FrameReader = ReadableStreamDefaultReader<AudioFrame>;

/** The caller's audio with background voices removed (ADR-067), beside the plain stream. */
interface CleanStream {
  track: RemoteTrack;
  sid: string;
  reader: FrameReader;
  started: boolean;
  /** Plain frames read since it was opened. */
  plainFrames: number;
  /** It stopped by itself. Only a plain stream still going makes that a fault (see `checkClean`). */
  over?: 'error' | 'ended';
  /** Plain frames read since then. */
  framesOver: number;
}

/**
 * MediaTransport over a LiveKit room via the Rust-backed Node SDK. All `@livekit/rtc-node` types
 * stay inside this file.
 */
export class LiveKitRtcTransport implements MediaTransport {
  private readonly room = new Room();
  private readonly source = new AudioSource(SAMPLE_RATE, 1, OUTPUT_QUEUE_MS);
  private readonly encoder = new TextEncoder();
  private readonly callerData = new CallerDataReader();
  private handlers: TransportHandlers | undefined;
  private readingTrackSid: string | undefined;
  private closed = false;
  /** Every caller stream being read, to cancel before the room goes. */
  private readonly readers = new Set<FrameReader>();
  private lease: IsolationLease | undefined;
  private clean: CleanStream | undefined;
  /** Voice isolation is over for this call (refused, failed or stopped). */
  private isolationOff: boolean;

  constructor(
    private readonly params: TransportParams,
    private readonly isolation?: VoiceIsolationProvider,
  ) {
    this.isolationOff = isolation === undefined;
  }

  async connect(handlers: TransportHandlers, signal: AbortSignal): Promise<void> {
    this.handlers = handlers;
    this.subscribeRoomEvents();

    // The signal only bounds connecting. Its listener is removed once connected, so a later
    // abort (e.g. the connect timeout firing mid-call) cannot tear down a live call.
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => {
        reject(new Error('gateway connect aborted'));
        void this.close();
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      await Promise.race([
        this.room.connect(this.params.url, this.params.token, {
          // Subscribe explicitly to the caller's microphone only (see subscribeRoomEvents).
          autoSubscribe: false,
          dynacast: false,
        }),
        aborted,
      ]);
      const track = LocalAudioTrack.createAudioTrack('cord-gateway-audio', this.source);
      await Promise.race([
        this.room.localParticipant!.publishTrack(
          track,
          new TrackPublishOptions({ source: TrackSource.SOURCE_MICROPHONE }),
        ),
        aborted,
      ]);
    } finally {
      if (onAbort !== undefined) signal.removeEventListener('abort', onAbort);
    }

    // participantConnected does not fire for someone already in the room.
    for (const participant of this.room.remoteParticipants.values()) {
      if (participant.identity !== this.params.callerIdentity) {
        handlers.onEvent({ type: 'unexpected_participant', identity: participant.identity });
        continue;
      }
      handlers.onEvent({ type: 'caller_joined' });
      for (const publication of participant.trackPublications.values()) {
        if (publication.kind === TrackKind.KIND_AUDIO) publication.setSubscribed(true);
        if (publication.track !== undefined)
          this.maybeReadCallerAudio(publication.track, participant);
      }
    }
  }

  async publishFrame(samples: Int16Array): Promise<void> {
    if (this.closed) return;
    await this.source.captureFrame(new AudioFrame(samples, SAMPLE_RATE, 1, SAMPLES_PER_FRAME));
  }

  clearOutput(): void {
    this.source.clearQueue();
  }

  async setGatewayState(state: GatewayState, endReason?: GatewayEndReason): Promise<void> {
    if (this.closed || this.room.localParticipant === undefined) return;
    // One update, so the phone never sees `ending` without its reason.
    await this.room.localParticipant.setAttributes({
      [GATEWAY_STATE_ATTRIBUTE]: state,
      ...(endReason !== undefined && { [GATEWAY_END_REASON_ATTRIBUTE]: endReason }),
    });
  }

  async sendStatus(
    message: Parameters<MediaTransport['sendStatus']>[0],
    options: { reliable?: boolean } = {},
  ): Promise<void> {
    if (this.closed || this.room.localParticipant === undefined) return;
    await this.room.localParticipant.publishData(this.encoder.encode(JSON.stringify(message)), {
      reliable: options.reliable ?? false,
      topic: STATUS_TOPIC,
      destination_identities: [this.params.callerIdentity],
    });
  }

  stopIsolation(): void {
    this.isolationOff = true;
    this.cancelClean();
    this.lease?.release();
    this.lease = undefined;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.room.removeAllListeners();
    // Native streams go before the room they read from.
    this.stopIsolation();
    await Promise.all([...this.readers].map((reader) => reader.cancel().catch(() => undefined)));
    try {
      await this.room.disconnect();
    } finally {
      await this.source.close();
    }
  }

  private subscribeRoomEvents(): void {
    const { callerIdentity } = this.params;
    const emit: TransportHandlers['onEvent'] = (event) => {
      if (!this.closed) this.handlers?.onEvent(event);
    };

    this.room
      .on(RoomEvent.ParticipantConnected, (participant: RemoteParticipant) => {
        if (participant.identity === callerIdentity) emit({ type: 'caller_joined' });
        else emit({ type: 'unexpected_participant', identity: participant.identity });
      })
      .on(RoomEvent.TrackPublished, (publication, participant: RemoteParticipant) => {
        if (participant.identity === callerIdentity && publication.kind === TrackKind.KIND_AUDIO) {
          publication.setSubscribed(true);
        }
      })
      .on(RoomEvent.ParticipantDisconnected, (participant: RemoteParticipant) => {
        if (participant.identity !== callerIdentity) return;
        this.readingTrackSid = undefined;
        this.cancelClean();
        emit({ type: 'caller_left' });
      })
      .on(RoomEvent.TrackSubscribed, (track, _publication, participant) => {
        this.maybeReadCallerAudio(track, participant);
      })
      .on(RoomEvent.TrackMuted, (_publication, participant) => {
        if (participant.identity === callerIdentity) emit({ type: 'caller_muted' });
      })
      .on(RoomEvent.TrackUnmuted, (_publication, participant) => {
        if (participant.identity === callerIdentity) emit({ type: 'caller_unmuted' });
      })
      .on(RoomEvent.DataReceived, (payload, participant, _kind, topic) => {
        if (participant?.identity !== callerIdentity) return;
        const packet = this.callerData.read(payload, topic);
        if (packet.kind === 'device_info') emit({ type: 'device_info', info: packet.info });
        else if (packet.kind === 'flood') emit({ type: 'caller_data_flood' });
      })
      .on(RoomEvent.LocalTrackSubscribed, () => emit({ type: 'caller_listening' }))
      .on(RoomEvent.Reconnecting, () => emit({ type: 'reconnecting' }))
      .on(RoomEvent.Reconnected, () => emit({ type: 'reconnected' }))
      .on(RoomEvent.Disconnected, (reason) => {
        emit({ type: 'disconnected', reason: DisconnectReason[reason] ?? 'UNKNOWN' });
      });
  }

  private maybeReadCallerAudio(track: RemoteTrack, participant: RemoteParticipant): void {
    if (participant.identity !== this.params.callerIdentity) return;
    if (track.kind !== TrackKind.KIND_AUDIO || track.sid === undefined) return;
    if (this.readingTrackSid === track.sid) return;
    this.readingTrackSid = track.sid;
    void this.readCallerAudio(track, track.sid);
    this.isolate(track, track.sid);
  }

  /** Pumps the caller's microphone into the runtime until the track changes or the call closes. */
  private async readCallerAudio(track: RemoteTrack, sid: string): Promise<void> {
    const stream = new AudioStream(track, {
      sampleRate: SAMPLE_RATE,
      numChannels: 1,
      frameSizeMs: FRAME_MS,
    });
    // A reader, not `for await`: a locked stream can only be cancelled through its reader.
    const reader = stream.getReader();
    this.readers.add(reader);
    try {
      for (;;) {
        const { done, value: frame } = await reader.read();
        if (done || this.closed || this.readingTrackSid !== sid) break;
        this.handlers?.onCallerFrame(frame.data);
        this.checkClean(sid);
      }
    } catch {
      // The stream ends with an error when the track is unpublished; the room events report why.
    } finally {
      this.readers.delete(reader);
      await reader.cancel().catch(() => undefined);
    }
  }

  /** Opens the isolated stream of a track, when this call has (or gets) a place under the cap. */
  private isolate(track: RemoteTrack, sid: string): void {
    if (this.isolationOff || this.closed || this.isolation === undefined) return;
    this.cancelClean();
    const restarted = this.lease !== undefined;
    try {
      if (this.lease === undefined) {
        const lease = this.isolation.acquire();
        if ('refused' in lease) {
          this.isolationOff = true;
          this.handlers?.onEvent({ type: 'isolation_unavailable', reason: lease.refused });
          return;
        }
        this.lease = lease;
      }
      this.clean = this.openClean(track, sid, this.lease);
    } catch {
      this.isolationFailed({ type: 'isolation_unavailable', reason: 'start_failed' });
      return;
    }
    // Reading first: a handler that throws must not leave a native stream filling up. Its frames
    // come no sooner than the next microtask, after the event.
    void this.readClean(this.clean);
    this.handlers?.onEvent({ type: restarted ? 'caller_audio_restarted' : 'isolation_started' });
  }

  restartIsolation(): void {
    const { clean, lease } = this;
    if (this.closed || clean === undefined || lease === undefined) return;
    if (this.isolation?.canReopen() !== true) {
      // A busy server is what made it fall behind. Nobody's fault, so not counted as a failure.
      this.stopIsolation();
      this.handlers?.onEvent({ type: 'isolation_unavailable', reason: 'load' });
      return;
    }
    this.cancelClean();
    try {
      this.clean = this.openClean(clean.track, clean.sid, lease);
    } catch {
      this.isolationFailed({ type: 'isolation_unavailable', reason: 'start_failed' });
      return;
    }
    void this.readClean(this.clean);
  }

  private openClean(track: RemoteTrack, sid: string, lease: IsolationLease): CleanStream {
    const stream = new AudioStream(track, {
      sampleRate: CLEAN_SAMPLE_RATE,
      numChannels: 1,
      frameSizeMs: FRAME_MS,
      noiseCancellation: lease.filter,
    });
    return {
      track,
      sid,
      reader: stream.getReader(),
      started: false,
      plainFrames: 0,
      framesOver: 0,
    };
  }

  private async readClean(clean: CleanStream): Promise<void> {
    const { reader } = clean;
    this.readers.add(reader);
    try {
      for (;;) {
        const { done, value: frame } = await reader.read();
        if (this.closed || this.clean !== clean) break;
        if (done) {
          clean.over = 'ended';
          break;
        }
        clean.started = true;
        this.handlers?.onCallerCleanFrame?.(frame.data);
      }
    } catch {
      clean.over = 'error';
    } finally {
      this.readers.delete(reader);
      await reader.cancel().catch(() => undefined);
    }
  }

  /**
   * After each plain frame: an isolated stream that ended, or never began, while the caller's audio
   * goes on is a fault. (A track that is gone ends both, in either order, some frames apart, and is
   * none.)
   */
  private checkClean(sid: string): void {
    const { clean } = this;
    if (clean?.sid !== sid) return;
    clean.plainFrames += 1;
    if (clean.over !== undefined) {
      clean.framesOver += 1;
      if (clean.framesOver <= CLEAN_OVER_FRAMES) return;
      this.isolationFailed({ type: 'isolation_ended', reason: clean.over });
    } else if (!clean.started && clean.plainFrames >= CLEAN_START_FRAMES) {
      this.isolationFailed({ type: 'isolation_unavailable', reason: 'start_failed' });
    }
  }

  private isolationFailed(event: TransportEvent): void {
    this.stopIsolation();
    this.isolation?.streamFailed();
    this.handlers?.onEvent(event);
  }

  private cancelClean(): void {
    const { clean } = this;
    this.clean = undefined;
    void clean?.reader.cancel().catch(() => undefined);
  }
}
