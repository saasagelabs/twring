/**
 * Caller audio held while the hearing (STT) socket reconnects, so words spoken during the gap
 * reach the new session instead of being lost. A fixed ring: it allocates once (again only for
 * `reserve`), keeps the newest `capacity` samples, and counts what it had to drop.
 */
export class SttBacklog {
  private readonly usual: Int16Array;
  private ring: Int16Array;
  private start = 0;
  private length = 0;
  /** Samples pushed out by newer audio, over the backlog's life. */
  droppedSamples = 0;

  constructor(capacity: number) {
    this.usual = new Int16Array(capacity);
    this.ring = this.usual;
  }

  get size(): number {
    return this.length;
  }

  /** Room for `capacity` samples until it is next emptied (a replay, ADR-067). */
  reserve(capacity: number): void {
    if (capacity <= this.ring.length) return;
    const larger = new Int16Array(capacity);
    let write = 0;
    for (const piece of this.pieces()) {
      larger.set(piece, write);
      write += piece.length;
    }
    this.ring = larger;
    this.start = 0;
  }

  push(samples: Int16Array): void {
    const capacity = this.ring.length;
    let input = samples;
    if (input.length > capacity) {
      this.droppedSamples += input.length - capacity;
      input = input.subarray(input.length - capacity);
    }
    const overflow = this.length + input.length - capacity;
    if (overflow > 0) {
      this.droppedSamples += overflow;
      this.start = (this.start + overflow) % capacity;
      this.length -= overflow;
    }
    let write = (this.start + this.length) % capacity;
    let offset = 0;
    while (offset < input.length) {
      const take = Math.min(input.length - offset, capacity - write);
      this.ring.set(input.subarray(offset, offset + take), write);
      offset += take;
      write = (write + take) % capacity;
    }
    this.length += input.length;
  }

  /** Hands the held audio to `send` oldest first (as views into the ring), then empties. */
  drain(send: (samples: Int16Array) => void): void {
    for (const piece of this.pieces()) {
      // Never a longer message to STT than without `reserve`.
      for (let at = 0; at < piece.length; at += this.usual.length) {
        send(piece.subarray(at, at + this.usual.length));
      }
    }
    this.clear();
  }

  private pieces(): Int16Array[] {
    const first = Math.min(this.length, this.ring.length - this.start);
    return [
      this.ring.subarray(this.start, this.start + first),
      this.ring.subarray(0, this.length - first),
    ];
  }

  clear(): void {
    this.ring = this.usual;
    this.start = 0;
    this.length = 0;
  }
}
