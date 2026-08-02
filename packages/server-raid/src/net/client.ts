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

/**
 * How many consecutive ticks we will freeze a player whose commands have not
 * arrived, before giving up on preserving their prediction and simulating them
 * anyway. 6 ticks is 200ms — long enough to ride out ordinary jitter and a
 * couple of lost packets, short enough that a genuinely dead connection does
 * not leave a body hovering in mid-air.
 */
const STARVE_GRACE_TICKS = 6;

/** What the sim should do for a client on a given tick. */
export const StepKind = {
  /** A real command from the client. The only case that advances alignment. */
  Apply: 0,
  /** No command available; freeze rather than invent one. */
  Hold: 1,
  /** Simulate without client input — joining, or silent past the grace window. */
  Neutral: 2,
} as const;
export type StepKind = (typeof StepKind)[keyof typeof StepKind];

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

  /** The last consumed command, reused when a starved client is written off. */
  private lastCommand: QueuedCommand | null = null;

  /** Consecutive ticks with no command available. Reset by every real command. */
  starvedTicks = 0;

  /** Previous tick's buttons, so presses can be edge-triggered. */
  lastButtons = 0;

  /** Set by `advance()`; read by the room's tick. */
  stepKind: StepKind = StepKind.Neutral;
  stepCommand: QueuedCommand | null = null;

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
   * Decide what the sim should do for this client this tick.
   *
   * The rule that matters: **one client command is one simulation step, always.**
   * If the server invents a step the client never predicted, the server ends up
   * one tick of travel ahead, the next ack disagrees, and the player is yanked
   * backwards ~20cm. Client and server both nominally run at 30Hz but from
   * unrelated clocks — rAF against a timer deadline — so the queue runs dry
   * constantly. "Just repeat the last command" turns ordinary phase drift into
   * several visible snaps per second.
   *
   * So when the queue is dry we HOLD: the player does not advance this tick.
   * Alignment is preserved exactly and a held tick is invisible at these
   * durations. Only if a client stays silent past the grace window do we
   * simulate them without input — at that point their connection is in trouble
   * and keeping the world consistent for everyone else matters more than
   * protecting a prediction they are no longer making.
   */
  advance(): void {
    const cmd = this.queue.shift();
    if (cmd !== undefined) {
      this.starvedTicks = 0;
      this.lastCommand = cmd;
      this.lastProcessedClientTick = cmd.tick;
      this.stepKind = StepKind.Apply;
      this.stepCommand = cmd;
      return;
    }

    this.starvedTicks++;
    this.stepCommand = null;

    if (this.lastCommand === null) {
      // Never heard from them: they just joined and prediction has not started,
      // so there is no alignment to protect. Let gravity settle them.
      this.stepKind = StepKind.Neutral;
      return;
    }
    if (this.starvedTicks <= STARVE_GRACE_TICKS) {
      this.stepKind = StepKind.Hold;
      return;
    }
    // Sustained silence. Simulate with their last intent, fire masked off so a
    // dead connection can never burn ammo.
    this.stepKind = StepKind.Neutral;
    this.stepCommand = { ...this.lastCommand, buttons: this.lastCommand.buttons & ~(1 << 0) };
  }

  /**
   * The steering signal the client gets in every snapshot header: commands
   * still queued after this tick consumed one, or −1 if we had nothing to run.
   */
  get inputBacklog(): number {
    return this.stepKind === StepKind.Apply ? Math.min(127, this.queue.length) : -1;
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
