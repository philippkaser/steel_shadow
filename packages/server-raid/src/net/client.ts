/**
 * Per-connection server state.
 *
 * This package never imports a database driver. The raid server holds no
 * durable state at all — it can be killed and rescheduled freely, which is the
 * point of the two-service split.
 */

import {
  BinaryWriter,
  DEFAULT_LOADOUT,
  MAX_THROWABLE_SLOTS,
  THROWABLE_SLOTS,
  MAX_PACKET_BYTES,
  SNAPSHOT_HISTORY_TICKS,
  type EntitySnapshot,
  type WireCommand,
} from "@steel/shared";
import { EventQueue } from "./events.ts";

/** A command with the client tick it belongs to. */
export interface QueuedCommand extends WireCommand {
  tick: number;
}

/**
 * Hard ceiling on queued commands. Only a client flooding us should ever reach
 * it; ordinary bursts are absorbed by the catch-up below instead of dropped.
 *
 * Dropping a command is never free: the client predicted it, so a command the
 * server never runs puts the two out of step by exactly that much movement, and
 * the player is snapped when the next ack lands. That was still happening after
 * the first stutter fix, whenever a frame hitch made the client emit several
 * commands at once and the old cap of 5 threw the excess away.
 */
const MAX_INPUT_BACKLOG = 32;

/**
 * How many commands one tick may consume when the client has run ahead.
 *
 * Consuming two commands means running two simulation steps — which is exactly
 * what the client did, so alignment is preserved and nothing is lost. This is
 * the right way to absorb a burst; dropping is not. Bounded so a client cannot
 * buy itself unbounded server CPU by flooding.
 */
const MAX_STEPS_PER_TICK = 4;

/** Queue depth above which we start taking more than one command per tick. */
const CATCHUP_ABOVE = 3;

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
  /**
   * A second writer, because a snapshot and an event batch are two packets and
   * both are built in the same tick. Sharing one writer would have the batch
   * overwrite the snapshot between `slice()` and `send()`.
   */
  readonly eventWriter = new BinaryWriter(MAX_PACKET_BYTES);
  readonly events = new EventQueue();

  eid = 0;
  name = "";
  team = 0;
  authed = false;
  /** Per-raid cone seed, sent in S_WELCOME. See shared/sim/weapons.ts. */
  weaponSeed = 0;
  /**
   * The weapons this player is carrying, by config key, primary first.
   *
   * On the connection rather than in the ECS because it is the LOADOUT — the
   * choice — and not the weapon state. The ECS holds what the two guns are
   * currently doing; this holds which two guns they are, so a respawn can put
   * the same pair back rather than resetting everyone to the default. In M4 the
   * meta service fills this from the stash at insertion and nothing else about
   * the equip path changes.
   *
   * An empty string is an empty slot.
   */
  loadoutKeys: [string, string] = [DEFAULT_LOADOUT[0], DEFAULT_LOADOUT[1]];
  /** `DEV_STATE` bits. Always 0 unless the server was started with STEEL_DEV=1. */
  devFlags = 0;

  /**
   * Heal-channel state, carried between ticks.
   *
   * On the connection rather than in the ECS for the same reason `devFlags` is:
   * `readCharacter`/`writeCharacter` are the bridge for state the RENDERER and
   * the hitbox history need, and nothing outside this player's own step ever
   * asks how many health packs they are holding. Adding component arrays for it
   * would be storage of record for something with exactly one reader.
   *
   * It must be restored before the step and saved after, or the channel resets
   * every tick and the player heals instantly — or never.
   */
  healthPacks = 0;
  healTicks = 0;
  healLastUse = 0;

  /**
   * The throwable belt: counts per slot, which one is selected, and the cook.
   *
   * On the connection for the same reason the heal channel is — nothing outside
   * this player's own step asks how many grenades they hold — and SERVER-OWNED
   * for a stronger one: a thrown device is not predicted, so there is no client
   * copy of this to reconcile against. It is stated in the local block every
   * tick and the client displays it.
   */
  readonly throwCounts: number[] = [0, 0, 0, 0];
  throwSelected = 0;
  /**
   * Ticks left on a grenade being cooked, or 0.
   *
   * The fuse runs in the HAND on the authority. A client that ran its own cook
   * timer would be showing a number that is not the one deciding when the thing
   * goes off in its hand, which is the one number a cooking player is looking
   * at.
   */
  cookTicks = 0;
  /** Previous tick's throw/cycle bits, for the two edges. */
  lastThrowButtons = 0;

  /** Refill the belt from the configured loadout. Called on spawn and respawn. */
  resetThrowables(): void {
    for (let i = 0; i < MAX_THROWABLE_SLOTS; i++) {
      this.throwCounts[i] = THROWABLE_SLOTS[i]?.carried ?? 0;
    }
    this.throwSelected = 0;
    this.cookTicks = 0;
    this.lastThrowButtons = 0;
  }

  // --- the raid (M3) --------------------------------------------------------
  //
  // All of it server-owned, all of it on the connection for the reason the heal
  // channel and the belt are: nothing outside this player's own step asks how
  // many cores they are holding, and there is no predicted copy to reconcile
  // against because not one of these is a function of the command stream.

  /** Data cores carried. Lost on death, banked on extraction. */
  cores = 0;
  /** Players killed this raid. For the result screen. */
  kills = 0;
  /**
   * Out of the raid, alive, with what they were carrying.
   *
   * A flag rather than "remove the entity and zero the eid", because an eid of
   * zero already means "unassigned" in half a dozen places and recycling it for
   * "left successfully" would have a live connection treated as a joining one.
   * The room skips extracted players in the loops that matter and the snapshot
   * builder drops them from everyone's view, so they are out of the world
   * without being out of the process.
   */
  extracted = false;
  /** `CHANNEL` — extracting, cracking, looting, or none. See `raid.ts`. */
  channelKind = 0;
  channelTargetEid = 0;
  channelZoneId = 0;
  channelTicks = 0;

  /**
   * Previous tick's `Interact` bit, for the edge that takes a weapon.
   *
   * On the connection for the same reason the heal channel is: nothing outside
   * this player's own step ever asks whether they were holding F last tick.
   * Edge-triggered rather than level, or standing at a rack would re-equip
   * thirty times a second and reset the magazine every one of them.
   */
  lastInteract = false;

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

  /** Set by `advance()`; read by the room's tick. */
  stepKind: StepKind = StepKind.Neutral;
  /**
   * Commands to run this tick, in order. Usually exactly one. More than one
   * means the client ran ahead and we are catching up without losing input.
   */
  readonly stepCommands: QueuedCommand[] = [];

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
        subtick: c.subtick,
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
    this.stepCommands.length = 0;

    if (this.queue.length > 0) {
      // Catch up gently when the client has run ahead of us — one extra step
      // per tick is enough to drain a burst within a few ticks, and every one
      // of them is a command the client actually predicted.
      let take = 1;
      if (this.queue.length > CATCHUP_ABOVE) {
        take = Math.min(MAX_STEPS_PER_TICK, 1 + (this.queue.length - CATCHUP_ABOVE));
      }
      for (let i = 0; i < take && this.queue.length > 0; i++) {
        const c = this.queue.shift()!;
        this.stepCommands.push(c);
        this.lastCommand = c;
        this.lastProcessedClientTick = c.tick;
      }
      this.starvedTicks = 0;
      this.stepKind = StepKind.Apply;
      return;
    }

    this.starvedTicks++;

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
    this.stepCommands.push({ ...this.lastCommand, buttons: this.lastCommand.buttons & ~(1 << 0) });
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

  /**
   * Forget everything about this client's input stream, for a re-insertion.
   *
   * A map change re-welcomes every client, and a client restarts its tick
   * counter at 0 on S_WELCOME. Keeping `highestSeenTick` across that boundary
   * would make every command from the new map look like a duplicate of one
   * already seen, and the player would stand frozen in a room they cannot
   * leave, with the server insisting it had already processed their input.
   */
  resetForReinsert(): void {
    this.queue.length = 0;
    this.highestSeenTick = -1;
    this.lastProcessedClientTick = 0;
    this.lastAckedServerTick = 0;
    this.lastCommand = null;
    this.starvedTicks = 0;
    this.stepCommands.length = 0;
    this.stepKind = StepKind.Neutral;
    this.snapshotHistory.clear();
    this.events.reset();
    // A map change is a re-insertion, so the inventory goes with it — the
    // pickups on the new map are different pickups.
    this.healthPacks = 0;
    this.healTicks = 0;
    this.healLastUse = 0;
    this.lastInteract = false;
    this.resetThrowables();
    this.resetRaid();
  }

  /** Everything the raid gave you, taken back. Insertion and re-insertion. */
  resetRaid(): void {
    this.cores = 0;
    this.kills = 0;
    this.extracted = false;
    this.channelKind = 0;
    this.channelTargetEid = 0;
    this.channelZoneId = 0;
    this.channelTicks = 0;
  }

  recordSnapshot(tick: number, state: Map<number, EntitySnapshot>): void {
    this.snapshotHistory.set(tick, state);
    const cutoff = tick - SNAPSHOT_HISTORY_TICKS;
    for (const t of this.snapshotHistory.keys()) {
      if (t < cutoff) this.snapshotHistory.delete(t);
    }
  }

  /**
   * Fold in a delta-baseline ack. Monotonic: an out-of-order packet must never
   * walk the baseline backwards onto a snapshot the client has moved past.
   */
  ackServerTick(low16: number, serverTick: number): void {
    const high = serverTick & ~0xffff;
    let candidate = high | low16;
    if (candidate > serverTick) candidate -= 0x10000;
    if (candidate > this.lastAckedServerTick) this.lastAckedServerTick = candidate;
  }
}
