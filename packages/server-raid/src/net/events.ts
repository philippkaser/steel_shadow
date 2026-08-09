/**
 * Per-client reliable, sequenced event delivery.
 *
 * Snapshots can be dropped because the next one supersedes them. Events cannot:
 * a missed `KILL` is a missed kill, and nothing later repairs it. So every event
 * gets a sequence number, is held until the client acks it, and is resent if the
 * ack does not arrive.
 *
 * Over WebSocket this is redundant — TCP already guarantees delivery and order.
 * It is here because `docs/architecture.md` §6 promises the WebRTC swap happens
 * without touching game code, and on an unreliable datagram channel this file is
 * the only thing between a player and a kill that never registered. Building it
 * later would mean discovering every "it always arrives" assumption at once.
 *
 * ── Why resend on a timer rather than every tick ─────────────────────────────
 *
 * Resending everything unacked each tick is the obvious implementation and it
 * is far too expensive. At 680 RPM a firing player produces ~11 SHOT_FIRED plus
 * their impacts per second; broadcast across 8 players with a 100 ms round trip,
 * "everything unacked" is 20-odd events in flight at all times. Resent at 30 Hz
 * that is roughly 16 KB/s of pure duplication against a 30 KB/s budget. So an
 * event is sent once and only resent after `RESEND_AFTER_TICKS` of silence,
 * which at 2% loss costs almost nothing.
 */

import {
  BinaryWriter,
  MAX_EVENT_PAYLOAD,
  MAX_PACKET_BYTES,
  seqNewerThan,
  writeEventBatchHeader,
} from "@steel/shared";

/** ~200 ms. Above any reasonable RTT, below the point a player notices. */
const RESEND_AFTER_TICKS = 6;

/**
 * Hard cap on unacked events held for one client.
 *
 * A client that stops acking is a client that has gone away or is trying to
 * make us buy memory on its behalf. Oldest-first drop: if it ever comes back it
 * has bigger problems than a missing hitmarker.
 */
const MAX_PENDING = 256;

/** Most events one batch will carry, so a batch can never approach the MTU. */
const MAX_PER_BATCH = 24;

class PendingEvent {
  seq = 0;
  type = 0;
  length = 0;
  lastSentTick = -1000;
  readonly bytes = new Uint8Array(MAX_EVENT_PAYLOAD);
}

export class EventQueue {
  private nextSeq = 0;
  private readonly pending: PendingEvent[] = [];
  private readonly pool: PendingEvent[] = [];
  /**
   * Deliberately larger than `MAX_EVENT_PAYLOAD`.
   *
   * An over-long payload must fail in `commit`, which names the event type,
   * rather than as a bare `RangeError` from the DataView halfway through
   * encoding. The check is the point; the headroom just makes it reachable.
   */
  private readonly scratch = new BinaryWriter(MAX_EVENT_PAYLOAD * 2);

  /** Highest contiguous sequence the client has confirmed. */
  private ackedSeq = -1;

  /** Diagnostics: how many events were dropped because the client stopped acking. */
  dropped = 0;

  /**
   * Start writing an event payload. Returns the writer to encode into; the
   * caller must follow it with `commit(type)`.
   *
   * Two calls rather than one taking a callback, because a callback allocates a
   * closure per event and events are the hot path when eight people are firing.
   */
  begin(): BinaryWriter {
    return this.scratch.reset();
  }

  commit(type: number): void {
    const length = this.scratch.length;
    if (length > MAX_EVENT_PAYLOAD) {
      throw new RangeError(`event type ${type} payload ${length} B exceeds ${MAX_EVENT_PAYLOAD}`);
    }
    const e = this.pool.pop() ?? new PendingEvent();
    e.seq = this.nextSeq & 0xffff;
    this.nextSeq = (this.nextSeq + 1) & 0xffff;
    e.type = type;
    e.length = length;
    e.lastSentTick = -1000;
    e.bytes.set(this.scratch.slice(), 0);
    this.pending.push(e);

    while (this.pending.length > MAX_PENDING) {
      this.pool.push(this.pending.shift()!);
      this.dropped++;
    }
  }

  /**
   * Retire everything up to and including `seq`.
   *
   * Sequence numbers are u16 and wrap, so this compares with `seqNewerThan`
   * rather than `<=`. Comparing them numerically breaks exactly once every
   * 65536 events, which on a busy raid is about every ten minutes — long enough
   * to ship, short enough to happen to a player.
   */
  ack(seq: number): void {
    if (this.ackedSeq >= 0 && !seqNewerThan(seq, this.ackedSeq)) return;
    this.ackedSeq = seq & 0xffff;
    while (this.pending.length > 0) {
      const head = this.pending[0]!;
      if (seqNewerThan(head.seq, this.ackedSeq)) break;
      this.pool.push(this.pending.shift()!);
    }
  }

  get pendingCount(): number {
    return this.pending.length;
  }

  /**
   * Write the batch due this tick into `w`, or return false if there is none.
   *
   * Events go out in sequence order and the batch header carries the sequence
   * of the FIRST one, so the client can number the rest by position. That means
   * a batch has to be contiguous: the moment an event is skipped (because it
   * was sent recently and is still waiting for its ack), the batch ends.
   */
  writeBatch(w: BinaryWriter, serverTick: number): boolean {
    let first = -1;
    let count = 0;
    let bytes = 0;

    for (let i = 0; i < this.pending.length && count < MAX_PER_BATCH; i++) {
      const e = this.pending[i]!;
      const due = e.lastSentTick < 0 || serverTick - e.lastSentTick >= RESEND_AFTER_TICKS;
      if (!due) {
        if (count > 0) break; // contiguity: stop rather than leave a hole
        continue;
      }
      if (first === -1) first = i;
      else if (i !== first + count) break; // a gap opened; send the rest later
      bytes += 2 + e.length;
      if (bytes > MAX_PACKET_BYTES - 64) break;
      count++;
    }

    if (count === 0) return false;

    writeEventBatchHeader(w, {
      serverTick,
      firstSeq: this.pending[first]!.seq,
      count,
    });
    for (let i = 0; i < count; i++) {
      const e = this.pending[first + i]!;
      w.u8(e.type).u8(e.length).raw(e.bytes.subarray(0, e.length));
      e.lastSentTick = serverTick;
    }
    return true;
  }

  reset(): void {
    while (this.pending.length > 0) this.pool.push(this.pending.pop()!);
    this.nextSeq = 0;
    this.ackedSeq = -1;
    this.dropped = 0;
  }
}
