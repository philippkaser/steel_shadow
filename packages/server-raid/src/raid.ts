/**
 * The raid: the clock, the doors, the vaults, and what is left on the floor.
 *
 * Built the way `throwables.ts` is — a class with a narrow host interface —
 * because the alternative is another six hundred lines inside `Room`, and
 * because the interesting rules here (when the fourth door opens, what a
 * channel does when you step off the pad, what a body is worth) are worth
 * testing without a socket, a physics world or a twelve-minute wait.
 *
 * The rules themselves are in `shared/sim/raid.ts`, `extraction.ts` and
 * `interact.ts`, because the client needs them too: it draws the pad lit, the
 * prompt and the bar from exactly the functions authority runs.
 */

import {
  ARCHETYPE,
  CHANNEL,
  Corpse,
  ContainerTag,
  EventId,
  Health,
  LootTag,
  NetworkId,
  PICKUP,
  Position,
  RAID,
  RAID_END_REASON,
  RAID_PHASE,
  Replicated,
  Rotation,
  SLOT_COUNT,
  Team,
  channelTicksFor,
  configForSlot,
  createRaidState,
  openZoneMask,
  writeExtract,
  writeLoot,
  writeRaidEnd,
  writeZoneOpen,
  writeRaidState,
  zonesOf,
  EXTRACT_PHASE,
  BinaryWriter,
  MAX_PACKET_BYTES,
  type ContainerRef,
  type GameMap,
  type GameWorld,
  type LoadoutState,
  type RaidState,
} from "@steel/shared";
import { addComponent, addEntity, removeEntity } from "bitecs";

/**
 * A container: a vault the map placed, or the kit somebody dropped.
 *
 * One runtime type for both, because they differ only in where they came from
 * and what the prompt says. A vault holds cores; a body holds whatever its
 * owner had. Both are emptied by the same channel and both stop being
 * interesting the same way.
 */
export interface ContainerRuntime {
  eid: number;
  /** `ARCHETYPE.Container` (vault) or `ARCHETYPE.Loot` (a body). */
  archetype: number;
  name: string;
  cores: number;
  /** Rounds, added to the reserve and split across both weapons. */
  ammo: number;
  packs: number;
}

/** Anything a container still holds. An empty one is scenery. */
export function containerHasLoot(c: ContainerRuntime): boolean {
  return c.cores > 0 || c.ammo > 0 || c.packs > 0;
}

/**
 * The per-client raid state the room hands us.
 *
 * An interface rather than `ClientConn` so the tests can drive a raid with
 * plain objects — the same trick `ThrowableHost` plays, and for the same
 * reason: none of the logic below needs a socket.
 */
export interface RaidPlayer {
  readonly id: number;
  eid: number;
  name: string;
  /** Data cores carried. Lost on death, banked on extraction. */
  cores: number;
  kills: number;
  /** Out of the raid with what they were carrying. */
  extracted: boolean;
  /** Channel state — see `stepChannel`. */
  channelKind: number;
  channelTargetEid: number;
  channelZoneId: number;
  channelTicks: number;
}

/** What the room must be able to do for the raid to happen. */
export interface RaidHost {
  readonly world: GameWorld;
  readonly map: GameMap;
  readonly seed: number;
  /** Every authed client, extracted ones included. */
  players(): Iterable<RaidPlayer>;
  /** Queue an event for one client. */
  send(player: RaidPlayer, type: number, write: (w: BinaryWriter) => void): void;
  /** Queue an event for everyone. */
  broadcast(type: number, write: (w: BinaryWriter) => void): void;
  /** Send a whole packet (not an event) to one client. */
  sendPacket(player: RaidPlayer, bytes: Uint8Array): void;
  /** Track this entity in the lag-comp ring, or stop. */
  track(eid: number): void;
  release(eid: number): void;
}

/** What a channel did this tick. The room acts on it. */
export const CHANNEL_RESULT = {
  Idle: 0,
  /** Started this tick. */
  Begin: 1,
  /** Ticking along. */
  Advance: 2,
  /** Stopped without finishing. */
  Abort: 3,
  /** Finished. The room applies the effect. */
  Complete: 4,
} as const;
export type ChannelResult = (typeof CHANNEL_RESULT)[keyof typeof CHANNEL_RESULT];

/**
 * Advance one player's channel by a tick.
 *
 * Pure, and given everything it needs rather than working it out — so the test
 * for "stepping off the pad resets the bar" is three calls and no world.
 *
 * ── What interrupts, and what deliberately does not ──────────────────────────
 *
 * Leaving interrupts. Dying interrupts. TAKING DAMAGE DOES NOT, and that is a
 * decision rather than an omission: the brief says extraction must be
 * "uninterrupted", and the obvious reading — any hit resets it — makes a single
 * drone plink a permanent denial of a door, which turns the fourth zone from a
 * decision into a lottery. What extraction costs is already the right cost: you
 * stand still for eight seconds, in one of four places everybody knows, with a
 * flag on your entity that every other client can see. Adding "and any bullet
 * cancels it" does not make that tenser, it makes it decided by whoever is
 * furthest away.
 */
export function stepChannel(
  p: RaidPlayer,
  wantKind: number,
  wantTargetEid: number,
  wantZoneId: number,
  alive: boolean,
): ChannelResult {
  const had = p.channelKind !== CHANNEL.None;

  if (!alive || wantKind === CHANNEL.None) {
    if (!had) return CHANNEL_RESULT.Idle;
    resetChannel(p);
    return CHANNEL_RESULT.Abort;
  }

  // A different thing, or the same kind against a different target, is a fresh
  // channel. Carrying progress across would let a player crack half of one
  // vault, walk to another and finish it.
  //
  // The ZONE has to be part of that identity and not just the entity id, which
  // it was not until a dev teleport from one pad to another kept the first
  // pad's progress AND its name — five seconds of DOCK finishing as five
  // seconds of ROOF. A zone has no entity, so `wantTargetEid` is 0 for every
  // extraction and the check above could not tell two of them apart.
  if (
    !had ||
    p.channelKind !== wantKind ||
    p.channelTargetEid !== wantTargetEid ||
    p.channelZoneId !== wantZoneId
  ) {
    p.channelKind = wantKind;
    p.channelTargetEid = wantTargetEid;
    p.channelZoneId = wantZoneId;
    p.channelTicks = 1;
    return CHANNEL_RESULT.Begin;
  }

  p.channelTicks++;
  if (p.channelTicks >= channelTicksFor(p.channelKind)) return CHANNEL_RESULT.Complete;
  return CHANNEL_RESULT.Advance;
}

export function resetChannel(p: RaidPlayer): void {
  p.channelKind = CHANNEL.None;
  p.channelTargetEid = 0;
  p.channelZoneId = 0;
  p.channelTicks = 0;
}

export class Raid {
  /** Tick the current raid began on. A room outlives a raid; see `RAID`. */
  startTick = 0;
  phase: number = RAID_PHASE.Live;
  /** Bit N is zone N. Recomputed each tick; changes twice a raid. */
  openZones = 0;
  /** Tick the results screen gives way to a fresh raid. 0 while live. */
  restartTick = 0;

  readonly containers: ContainerRuntime[] = [];
  /** Live container ids, for the snapshot loop. Rebuilt when one is added. */
  readonly containerEids: number[] = [];

  private readonly refs: ContainerRef[] = [];
  private readonly stateScratch: RaidState = createRaidState();
  private readonly packetWriter = new BinaryWriter(MAX_PACKET_BYTES);
  /** Last mask broadcast, so `ZONE_OPEN` fires on the edge and not every tick. */
  private lastAnnouncedMask = 0;
  /** Server tick the 1 Hz raid state last went out on. */
  private lastStateTick = -1000;

  constructor(private readonly host: RaidHost) {}

  /** Is this map running the brief's rules at all? */
  get active(): boolean {
    return (this.host.map.mode ?? 0) === 1;
  }

  /**
   * Start a raid: clear the wreckage of the last one, put the vaults back.
   *
   * Also the re-insertion path, so a second raid in the same room is the same
   * code as the first. `Room.setMap` calls it for the same reason it re-welcomes
   * everyone: a map change IS a re-insertion.
   */
  begin(tick: number): void {
    this.clear();
    this.startTick = tick;
    this.phase = RAID_PHASE.Live;
    this.restartTick = 0;
    this.lastAnnouncedMask = 0;
    this.lastStateTick = -1000;
    if (!this.active) return;

    for (const v of this.host.map.vaults ?? []) {
      const eid = this.spawnContainer(ARCHETYPE.Container, v.name, v.x, v.y, v.z, {
        cores: v.cores,
        // A vault is worth ammunition as well as cores, and that is a level
        // design decision rather than generosity: it is what makes cracking one
        // a reasonable thing to do on the way to a door rather than only on the
        // way in.
        ammo: PICKUP.ammoRounds,
        packs: 1,
      });
      Rotation.yaw[eid] = v.yaw;
    }
    this.openZones = openZoneMask(this.host.map, this.host.seed, tick, this.startTick);
    this.lastAnnouncedMask = this.openZones;
  }

  /** Tear down every container. A raid's wreckage does not outlive it. */
  clear(): void {
    for (const c of this.containers) {
      this.host.release(c.eid);
      removeEntity(this.host.world, c.eid);
    }
    this.containers.length = 0;
    this.containerEids.length = 0;
  }

  private spawnContainer(
    archetype: number,
    name: string,
    x: number,
    y: number,
    z: number,
    loot: { cores: number; ammo: number; packs: number },
  ): number {
    const eid = addEntity(this.host.world);
    addComponent(this.host.world, Position, eid);
    addComponent(this.host.world, Rotation, eid);
    addComponent(this.host.world, Health, eid);
    addComponent(this.host.world, Team, eid);
    addComponent(this.host.world, NetworkId, eid);
    addComponent(this.host.world, Replicated, eid);
    addComponent(this.host.world, ContainerTag, eid);
    if (archetype === ARCHETYPE.Loot) {
      addComponent(this.host.world, LootTag, eid);
      addComponent(this.host.world, Corpse, eid);
    }

    Position.x[eid] = x;
    Position.y[eid] = y;
    Position.z[eid] = z;
    Rotation.yaw[eid] = 0;
    Rotation.pitch[eid] = 0;
    // `Health` is "has anything left in it", exactly as it is for a pickup —
    // the count itself is server-side, because how much is in a vault is not
    // something a client three floors away is entitled to know.
    Health.current[eid] = 1;
    Health.max[eid] = 1;
    Team.id[eid] = 255;
    NetworkId.id[eid] = eid;
    Replicated.mask[eid] = 0xff;
    // Below players and drones: a container never moves, so it does not need to
    // win a place in a full snapshot against something that does.
    Replicated.priority[eid] = 1;

    this.containers.push({ eid, archetype, name, ...loot });
    this.containerEids.push(eid);
    return eid;
  }

  /**
   * Drop what a player was carrying where they fell.
   *
   * The brief: "Die and you lose everything you carried. Your body stays
   * lootable until the raid ends." Both halves are here — the cores leave the
   * player on the tick they die, and the container has no expiry.
   *
   * What it does NOT drop is their weapons. Taking a gun off a body needs
   * somewhere to put the one you are holding, and that is an inventory screen
   * rather than a keypress; M4 has the screen. Until then a body is worth its
   * cores, its ammunition and its packs, which is most of what it was worth
   * anyway and is honest about what it is.
   */
  dropKit(p: RaidPlayer, x: number, y: number, z: number, reserveAmmo: number, packs: number): void {
    if (!this.active) return;
    const cores = p.cores;
    p.cores = 0;
    if (cores === 0 && reserveAmmo === 0 && packs === 0) return;
    this.spawnContainer(ARCHETYPE.Loot, p.name, x, y + 0.15, z, {
      cores,
      ammo: reserveAmmo,
      packs,
    });
  }

  containerOf(eid: number): ContainerRuntime | undefined {
    return this.containers.find((c) => c.eid === eid);
  }

  /** Every container still worth walking to, in the shape `interactionAt` wants. */
  refsForInteract(): readonly ContainerRef[] {
    this.refs.length = 0;
    for (const c of this.containers) {
      this.refs.push({
        eid: c.eid,
        archetype: c.archetype,
        x: Position.x[c.eid]!,
        y: Position.y[c.eid]!,
        z: Position.z[c.eid]!,
        available: containerHasLoot(c),
        name: c.name,
      });
    }
    return this.refs;
  }

  /**
   * Empty a container into a player. Returns what moved, for the event.
   *
   * Ammunition is split evenly across both weapons and clamped per weapon, for
   * the reason `Room.grantPickups` splits a crate: a resupply that only fed
   * whatever you were holding would make swapping before you loot a real
   * optimisation, which is the kind of rule nobody should have to know.
   */
  take(
    p: RaidPlayer,
    eid: number,
    loadout: LoadoutState,
    packsHeld: number,
  ): { cores: number; ammo: number; packs: number } | null {
    const c = this.containerOf(eid);
    if (c === undefined || !containerHasLoot(c)) return null;

    const cores = c.cores;
    p.cores = Math.min(255, p.cores + cores);
    c.cores = 0;

    let ammoTaken = 0;
    if (c.ammo > 0) {
      const share = Math.ceil(c.ammo / SLOT_COUNT);
      for (let i = 0; i < SLOT_COUNT; i++) {
        const cfg = configForSlot(loadout, i);
        if (cfg === undefined) continue;
        const w = loadout.slots[i]!;
        const before = w.ammoReserve;
        w.ammoReserve = Math.min(cfg.reserve, w.ammoReserve + share);
        ammoTaken += w.ammoReserve - before;
      }
      c.ammo = 0;
    }

    const packs = Math.min(c.packs, PICKUP.maxPacks - packsHeld);
    c.packs -= packs;

    // An emptied container stops being solid to the interact resolver AND stops
    // being drawn as full: one flag, replicated, so nobody walks across the map
    // to a vault somebody else opened four minutes ago.
    if (!containerHasLoot(c)) Health.current[c.eid] = 0;

    this.host.send(p, EventId.LOOT, (w) =>
      writeLoot(w, { containerEid: eid, cores, ammo: ammoTaken, packs }),
    );
    return { cores, ammo: ammoTaken, packs };
  }

  /**
   * A player finished the extraction channel. They are out.
   *
   * "Out" is `extracted`, a flag the room checks in the handful of loops that
   * iterate players — it is NOT removing the entity. An eid of zero is a
   * sentinel meaning "unassigned" in half a dozen places, and recycling that
   * meaning for "left successfully" is how a live connection ends up being
   * treated as a joining one.
   */
  extract(p: RaidPlayer, zoneId: number): void {
    p.extracted = true;
    resetChannel(p);
    this.host.broadcast(EventId.EXTRACT, (w) =>
      writeExtract(w, { zoneId, phase: EXTRACT_PHASE.Complete, progress: 255 }),
    );
    this.host.send(p, EventId.RAID_END, (w) =>
      writeRaidEnd(w, {
        reason: RAID_END_REASON.Cleared,
        survived: 1,
        cores: Math.min(255, p.cores),
        kills: Math.min(255, p.kills),
      }),
    );
  }

  /**
   * One tick of raid state: the clock, the doors, and the 1 Hz broadcast.
   *
   * Returns true on the tick the raid should be restarted, which the room does
   * rather than the raid, because re-inserting everyone is the room's job and
   * it is the same path a map change already takes.
   */
  step(tick: number): boolean {
    if (!this.active) return false;

    const mask = openZoneMask(this.host.map, this.host.seed, tick, this.startTick);
    if (mask !== this.openZones) {
      const opened = mask & ~this.lastAnnouncedMask;
      this.openZones = mask;
      // Announce every zone that just opened, by event. The 1 Hz state carries
      // the same fact a second later; a missed announcement is a player who
      // never found out the map changed, and the brief promises they are told.
      for (const zone of zonesOf(this.host.map)) {
        if ((opened & (1 << zone.id)) === 0) continue;
        this.host.broadcast(EventId.ZONE_OPEN, (w) =>
          writeZoneOpen(w, { zoneId: zone.id, x: zone.x, y: zone.y, z: zone.z }),
        );
      }
      this.lastAnnouncedMask |= mask;
    }

    const wasLive = this.phase === RAID_PHASE.Live;
    const remaining = this.startTick + RAID.durationTicks - tick;
    if (wasLive && remaining <= 0) {
      this.phase = RAID_PHASE.Ended;
      this.restartTick = tick + RAID.resultTicks;
      this.endRaid(RAID_END_REASON.Timer);
    }

    this.maybeSendState(tick, remaining);

    return this.phase === RAID_PHASE.Ended && this.restartTick !== 0 && tick >= this.restartTick;
  }

  /** Tell everyone still inside how it went. Whoever extracted already knows. */
  private endRaid(reason: number): void {
    for (const p of this.host.players()) {
      if (p.extracted) continue;
      this.host.send(p, EventId.RAID_END, (w) =>
        writeRaidEnd(w, {
          reason,
          survived: 0,
          // Nothing banked. Being inside when the clock runs out is the same
          // outcome as dying inside — that is what the deadline is for.
          cores: 0,
          kills: Math.min(255, p.kills),
        }),
      );
      p.cores = 0;
      resetChannel(p);
    }
  }

  private maybeSendState(tick: number, remaining: number): void {
    // 1 Hz, and one tick early on the first call so a joining client is not
    // looking at a blank clock for a second.
    if (tick - this.lastStateTick < 30) return;
    this.lastStateTick = tick;

    const s = this.stateScratch;
    s.phase = this.phase;
    s.ticksRemaining = remaining > 0 ? remaining : 0;
    s.openZones = this.openZones;
    s.alive = 0;
    s.extracted = 0;
    for (const p of this.host.players()) {
      if (p.extracted) s.extracted++;
      else if (Health.current[p.eid]! > 0) s.alive++;
    }
    s.coresRemaining = 0;
    for (const c of this.containers) {
      if (c.archetype === ARCHETYPE.Container) s.coresRemaining += c.cores;
    }

    const w = this.packetWriter.reset();
    writeRaidState(w, s);
    const bytes = w.slice();
    for (const p of this.host.players()) this.host.sendPacket(p, bytes);
  }
}
