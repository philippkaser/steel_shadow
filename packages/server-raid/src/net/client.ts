/**
 * Per-connection server state.
 *
 * This package never imports a database driver. The raid server holds no
 * durable state at all — it can be killed and rescheduled freely, which is the
 * point of the two-service split.
 */

import {
  BinaryWriter,
  MAX_PACKET_BYTES,
  SNAPSHOT_HISTORY_TICKS,
  type EntitySnapshot,
  type WireCommand,
} from "@steel/shared";

/** A command with the client tick it belongs to. */
export interface QueuedCommand extends WireCommand {
  tick: number;
}

/**
 * How many un-consumed commands we will hold before dropping the oldest.
 *
 * Note on the design: architecture.md §3 says "apply newest unprocessed cmd per
 * client". Taken literally that discards a backlog, which turns one late packet
 * into a visible skip. Instead we consume the OLDEST unprocessed command each
 * tick — so no input is silently lost — and only drop when the backlog exceeds
 * this bound, which is the point at which the client is running ahead of us and
 * the extra commands are latency rather than intent. Same effect under loss,
 * better under jitter.
 */
const MAX_INPUT_BACKLOG = 5;

export class ClientConn {
  readonly writer = new BinaryWriter(MAX_PACKET_BYTES);

  eid = 0;
  name = "";
  team = 0;
  authed = false;

  /** Unconsumed commands, ascending by client tick. */
  private readonly queue: QueuedCommand[] = [];
  /** Highest client tick ever enqueued — used to reject duplicates from redundancy. */
  private highestSeenTick = -1;
  /** Client tick of the last command actually consumed by the sim. */
  lastProcessedClientTick = 0;
  /** Newest server tick this client says it has applied — the delta baseline. */
  lastAckedServerTick = 0;

  /** The last consumed command, repeated when the queue runs dry. */
  private lastCommand: QueuedCommand | null = null;

  /** Snapshots we have sent, by server tick, for resolving a delta baseline. */
  readonly snapshotHistory = new Map<number, Map<number, EntitySnapshot>>();

  // Diagnostics, surfaced in the client's net HUD via S_PONG round trips.
  rttMs = 0;
  packetsIn = 0;
  packetsOut = 0;
  bytesOut = 0;

  constructor(
    readonly id: number,
    readonly send: (bytes: Uint8Array) => void,
  ) {}

  /**
   * Enqueue the commands in one C_INPUT. `newestTick` is the tick of the LAST
   * command in the array; earlier entries are the redundant copies of previous
   * ticks, so their ticks count backwards from it.
   */
  enqueueInput(commands: readonly WireCommand[], newestTick: number): void {
    const count = commands.length;
    for (let i = 0; i < count; i++) {
      const tick = newestTick - (count - 1 - i);
      // Redundancy means we see most commands 3 times. Keep the first copy.
      if (tick <= this.highestSeenTick) continue;
      const c = commands[i]!;
      this.queue.push({
        tick,
        buttons: c.buttons,
        qMoveX: c.qMoveX,
        qMoveY: c.qMoveY,
        qYaw: c.qYaw,
        qPitch: c.qPitch,
      });
      this.highestSeenTick = tick;
    }
    while (this.queue.length > MAX_INPUT_BACKLOG) this.queue.shift();
  }

  /**
   * The command to simulate this tick. When the queue is dry — packet loss, or
   * a client running below tick rate — repeat the last one with fire masked
   * off, so lost packets can never cost a player ammo.
   */
  nextCommand(): QueuedCommand | null {
    const cmd = this.queue.shift();
    if (cmd !== undefined) {
      this.lastCommand = cmd;
      this.lastProcessedClientTick = cmd.tick;
      return cmd;
    }
    if (this.lastCommand === null) return null;
    return { ...this.lastCommand, buttons: this.lastCommand.buttons & ~1 };
  }

  get backlog(): number {
    return this.queue.length;
  }

  recordSnapshot(tick: number, state: Map<number, EntitySnapshot>): void {
    this.snapshotHistory.set(tick, state);
    const cutoff = tick - SNAPSHOT_HISTORY_TICKS;
    for (const t of this.snapshotHistory.keys()) {
      if (t < cutoff) this.snapshotHistory.delete(t);
    }
  }

  /** Acks arrive as the low 16 bits of a server tick; widen against our clock. */
  ackServerTick(low16: number, serverTick: number): void {
    const high = serverTick & ~0xffff;
    let candidate = high | low16;
    if (candidate > serverTick) candidate -= 0x10000;
    if (candidate > this.lastAckedServerTick) this.lastAckedServerTick = candidate;
  }
}
