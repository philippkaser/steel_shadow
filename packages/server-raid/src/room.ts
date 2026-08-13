/**
 * Match lifecycle and the authoritative world.
 *
 * One Room is one raid. It holds no durable state and never touches a database:
 * it receives a match config, runs, and reports a result. That is what makes the
 * raid server disposable.
 */

import {
  ARCHETYPE,
  PICKUP,
  type MapPickup,
  AIState,
  BinaryWriter,
  DEV_STATE,
  DevCmd,
  DroneTag,
  EventId,
  MAX_PACKET_BYTES,
  PROTO_VERSION,
  PickupTag,
  ContainerTag,
  LootTag,
  TargetTag,
  WELCOME_FLAG,
  HIT_FLAG,
  HITZONE,
  Health,
  BARREL_HEALTH,
  EXPLOSION_KIND,
  IMPACT_FLAG,
  IMPACT_MATERIAL,
  MAX_THROWABLE_SLOTS,
  PROP_KIND,
  PropKind,
  THROWABLE_SLOTS,
  Throwable,
  ThrowableKind,
  ThrowableTag,
  aimDirection,
  createDir3,
  throwableById,
  makeExplosionSpec,
  writeExplosion,
  M1_DRONE,
  M1_WEAPON,
  enemyByKey,
  MAX_PLAYERS,
  MOVE,
  MoveState,
  NetworkId,
  Orientation,
  Owner,
  PLAYER_HEALTH,
  Perception,
  PlayerTag,
  Position,
  PropTag,
  RESPAWN_TICKS,
  Replicated,
  Rotation,
  STATE,
  TICK_HZ,
  RAID,
  Team,
  Velocity,
  WeaponSlot,
  WeaponSlotB,
  Loadout,
  BUTTON,
  PROP,
  Rng,
  CompositeWorld,
  DynamicBoxWorld,
  applyLoadoutFlags,
  activeConfig,
  configForSlot,
  createCharacterState,
  mapById,
  mapWorldById,
  writeWelcome,
  createFiredShot,
  createGameWorld,
  createLoadoutState,
  createLoadoutStepResult,
  equipLoadout,
  FireMode,
  HUMANOID_STD,
  SLOT_COUNT,
  dequantizeMoveAxis,
  dequantizePitch,
  dequantizeYaw,
  eyeHeight,
  hash32,
  hullFor,
  orientedCubeExtents,
  playerHeightScale,
  rackAt,
  readCharacter,
  readLoadout,
  stepCharacter,
  stepLoadout,
  weaponByKey,
  weaponById,
  writeCharacter,
  writeImpact,
  writeKill,
  writeReload,
  writeShotFired,
  writeLoadout,
  writeExtract,
  CHANNEL,
  EXTRACT_PHASE,
  INTERACT_KIND,
  MAP_MODE,
  channelForInteract,
  channelTicksFor,
  createInteractTarget,
  interactionAt,
  zoneAt,
  type CharacterState,
  type Command,
  type CollisionWorld,
  type EnemyConfig,
  type FiredShot,
  type GameMap,
  type GameWorld,
  type MapTarget,
  type LoadoutState,
  type MoveResult,
  type WeaponConfig,
} from "@steel/shared";
import { addComponent, addEntity, hasComponent, removeEntity } from "bitecs";
import {
  DroneBehaviour,
  droneSpawnPoint,
  removeDroneRuntime,
  spawnDroneRuntime,
  spawnDroneRuntimeInArea,
  staggerDrone,
  stepDrone,
  type DroneTargetInfo,
} from "./ai/drone.ts";
import { applyDamage, sendDamageTaken, sendHitConfirm } from "./combat/damage.ts";
import { HitboxHistory } from "./combat/history.ts";
import {
  createShotResolution,
  resolveShot,
  rewindMsFor,
  type CombatTarget,
} from "./combat/resolve.ts";
import { Throwables, type BlastTarget, type ThrowableHost } from "./throwables.ts";
import {
  CHANNEL_RESULT,
  Raid,
  resetChannel,
  stepChannel,
  type RaidHost,
  type RaidPlayer,
} from "./raid.ts";
import { ClientConn, StepKind } from "./net/client.ts";
import type { PhysicsWorld } from "./physics.ts";
import { buildAndSendSnapshots } from "./net/snapshot.ts";
import {
  TARGET_HEALTH,
  TARGET_HITBOX,
  TARGET_RESPAWN_TICKS,
  placeTarget,
  reviveTarget,
  type TargetRuntime,
} from "./dev/targets.ts";
import {
  type PickupGrant,
  type PickupRuntime,
  pickupArchetype,
  pickupsOf,
  stepPickups,
  takePickups,
} from "./pickups.ts";

/** Reused every tick — the tick allocates nothing. */
const pickupGrant: PickupGrant = { ammoRounds: 0, packs: 0 };

/**
 * Brief: 12-minute raid timer.
 *
 * An ALIAS as of M3, not a second definition. It was declared here in M0 with
 * the note "not enforced until M3; the clock runs from M0", and M3 needed the
 * same number on the client — so it moved to `shared/sim/raid.ts` and this is
 * what is left. Two constants both meaning "how long a raid is" is the failure
 * mode `shared/` exists to prevent, and it is worse here than most: the two
 * would disagree by exactly the amount somebody edited one of them, and the
 * symptom would be a clock that hits zero before the server thinks it has.
 */
export const RAID_DURATION_TICKS = RAID.durationTicks;

/** Half-extent of a sandbox crate. Shared, because the client collides too. */
const PROP_HALF = PROP.half;
/**
 * Ticks before a dead drone is replaced.
 *
 * M1 is a shooting range with netcode attached: you need something to shoot at,
 * repeatedly, while tuning a gun. M3 deletes this — a raid's drones are placed
 * by the level, they die once, and the loot they drop is the point.
 */
const DRONE_RESPAWN_TICKS = 150;

/** Most shots one entity can fire in one tick. Matches sim/weapons.ts. */
const MAX_SHOTS_PER_ENTITY_TICK = 4;

/**
 * How often a beam sample produces a broadcast impact, in samples.
 *
 * Mirrors `BEAM_IMPACT_EVERY` in `client/src/game/loop.ts`, which throttles the
 * shooter's own predicted impacts for exactly the same reason. The two numbers
 * are deliberately equal so a beam looks the same to the person firing it as to
 * everyone else; they are not shared because the client's copy is a render
 * decision and this one is also a bandwidth decision, and the day they need to
 * differ neither should have to move the other.
 */
const BEAM_IMPACT_EVERY = 3;

const propExtents = { x: 0, y: 0, z: 0 };
const scratchChar = createCharacterState();
const scratchLoadout = createLoadoutState();
const scratchCmd: Command = {
  tick: 0,
  buttons: 0,
  moveX: 0,
  moveY: 0,
  yaw: 0,
  pitch: 0,
  subtick: 0,
};
const weaponResult = createLoadoutStepResult();
const scratchEquip = createLoadoutState();
const shotBuffer: FiredShot[] = Array.from({ length: MAX_SHOTS_PER_ENTITY_TICK }, createFiredShot);
const droneShotBuffer: FiredShot[] = [createFiredShot()];
const resolution = createShotResolution();
/**
 * Bodies a single piercing sample has already gone through.
 *
 * Reused rather than allocated per shot: the ARC-90 resolves one of these every
 * tick it is firing, and a `Set` per tick per beaming player is exactly the
 * kind of allocation that turns into a GC pause during the fight it was
 * allocated for.
 */
const piercedScratch = new Set<number>();

/** Reused aim vector for a throw. Nothing in the tick path allocates. */
const throwDir = createDir3();

/**
 * What a barrel does when it runs out of health.
 *
 * An `ExplosionSpec` rather than a throwable config, and that is the whole
 * point of `ExplosionSpec` being a shared type: a barrel is not something you
 * throw, it explodes exactly like something you do, and the code that decides
 * who it hurts must not be able to tell the difference. Roughly a frag with a
 * wider reach and less punch at the centre — a barrel is a hazard you push
 * people towards, not a kill you land.
 */
const BARREL_EXPLOSION = makeExplosionSpec(95, 2.6, 7.5, 220, 1);

/** A shot waiting to be resolved once every entity has finished moving. */
interface PendingShot {
  shooterEid: number;
  /** Client id, or 0 for a drone. */
  shooterClientId: number;
  cfg: WeaponConfig;
  shot: FiredShot;
  rewindMs: number;
  /** Damage a drone deals; ignored for player weapons, which use their config. */
  flatDamage: number;
  /**
   * Whether this sample's impacts are worth telling anyone about.
   *
   * True for every ordinary round. Throttled for a BEAM, which resolves thirty
   * times a second: at 1:1 a single ARC-90 costs every other client thirty
   * impact events per second — 420 B/s of wire each, and, worse, thirty bursts,
   * three hundred and sixty pieces of debris and thirty dust clouds, which
   * recycles every particle pool in the game several times over and buries the
   * rounds everyone ELSE is landing. Every third sample still reads as a
   * continuous shower at the point of contact.
   *
   * `HIT_CONFIRM` and `DAMAGE_TAKEN` are NOT throttled with it. Those are
   * information, not decoration — a victim who stops being told they are being
   * hit two thirds of the time is a victim who cannot tell what is happening.
   */
  impactsVisible: boolean;
}

export class Room {
  readonly world: GameWorld;
  /**
   * The current map. MUTABLE, because the dev room can be swapped for the
   * greybox mid-session — see `setMap`.
   */
  map: GameMap;
  /** Static map geometry. Swapped with the map. */
  staticCollision: CollisionWorld;
  /**
   * Bounds of the crates that are currently RESTING — the only ones the player
   * collides against. See `PROP_STATE` in shared/sim/constants.ts for why a
   * moving crate is deliberately not solid.
   */
  readonly propCollision = new DynamicBoxWorld();
  /**
   * Bounds of EVERY crate, moving or not — what rounds are resolved against.
   *
   * Deliberately a different set from `propCollision`, and the difference is
   * the point. Movement may only collide against crates both sides agree on,
   * which means asleep ones (see `PROP_STATE.Solid`). Hit registration has no
   * such constraint: the server alone decides what a round hit, so a crate
   * tumbling through the air is a perfectly good thing to shoot. Using the
   * movement set for both would make rounds pass clean through any crate that
   * was already moving — including the one you just shot.
   */
  readonly propCollisionAll = new DynamicBoxWorld();
  /**
   * What the player's movement step actually collides against: the map plus the
   * crates. The client builds the same composite from replicated prop state, so
   * prediction and authority resolve against the same shapes.
   */
  readonly collision: CompositeWorld;
  /** What rounds are resolved against: the map plus every crate. */
  readonly shotCollision: CompositeWorld;
  readonly clients = new Map<number, ClientConn>();
  readonly raidEndTick: number;

  /** Rolling tick-cost measurement against the ≤5ms budget at 8 players. */
  lastTickMs = 0;
  peakTickMs = 0;

  private nextSpawnIndex = 0;

  /** Physics props, by entity id. Empty when the room runs without physics. */
  readonly propEids: number[] = [];

  /** Drones, by entity id. */
  readonly droneEids: number[] = [];
  /**
   * Which enemy each drone IS.
   *
   * A map rather than a component for the reason `pickupArchetypeByEid` is one:
   * it is decided at spawn and never changes. It exists at all because M3 is
   * the first milestone with two enemy types in the same room — until now
   * `M1_DRONE` was read directly wherever a drone's health, hitbox or damage
   * was needed, which is correct for exactly as long as there is one of them.
   */
  private readonly droneConfigs = new Map<number, EnemyConfig>();
  /** Dev-room shooting dummies. Empty on a real map. */
  readonly targets_: TargetRuntime[] = [];
  readonly pickups_: PickupRuntime[] = [];
  /**
   * Which kind each pickup entity is.
   *
   * A map rather than a second ECS component: the kind never changes after
   * spawn and it is only ever asked for when building a spawn record, so
   * storing it as replicated component data would be paying per tick for
   * something that is decided once.
   */
  private readonly pickupArchetypeByEid = new Map<number, number>();
  private droneRespawnAt = 0;
  private droneTarget = 0;
  /** Crates asked for, so a map change can put the same number in the new room. */
  private propTarget = 0;

  // --- combat ---------------------------------------------------------------
  readonly history = new HitboxHistory();
  /** Rebuilt every tick, in a stable order, so a tie resolves the same way twice. */
  private readonly targets: CombatTarget[] = [];
  private readonly droneTargets: DroneTargetInfo[] = [];
  private readonly pendingShots: PendingShot[] = [];
  /** Server tick a dead player returns at, by entity id. */
  private readonly respawnAt = new Map<number, number>();
  /** Diagnostics for /health: how many shots the server resolved. */
  shotsResolved = 0;
  hitsRegistered = 0;

  /**
   * Thrown devices. See `throwables.ts` — the room is its host, and the
   * interface between them is deliberately narrow enough that the whole of the
   * grenade logic is testable without a `Room` at all.
   */
  readonly throwables = new Throwables(this.throwableHost());

  /**
   * The raid: the clock, the doors, the vaults and the bodies.
   *
   * Inert on a sandbox map — `Raid.active` follows `GameMap.mode`, so the dev
   * room and the greybox keep M1's rules (respawn, no timer, no extraction) and
   * SPIRE gets the brief's. The console can switch between them mid-session and
   * the rules follow the geometry, which is the whole reason `mode` is map data
   * rather than a server flag.
   */
  readonly raid = new Raid(this.raidHost());
  /** Reused: what pressing F would do. The tick allocates nothing. */
  private readonly interactScratch = createInteractTarget();
  /** Rebuilt each tick, in a stable order. Scratch for the blast queries. */
  private readonly blastScratch: BlastTarget[] = [];
  /** Live device ids, for the snapshot loop. */
  readonly throwableEids: number[] = [];

  /** Ticks the sim will still run while frozen. See `DevCmd.Step`. */
  private stepBudget = 0;
  /**
   * Whether the world (drones, targets) is paused.
   *
   * Distinct from a player's own `DEV_STATE.Frozen` bit because they are read
   * in different places: the player's bit goes through the SHARED movement step
   * so the client predicts standing still, and this one just stops the
   * server-only entities. Freezing the world without freezing the player would
   * be the more useful half, and freezing the player without telling them is
   * the desync the death bug already taught.
   */
  private worldFrozen = false;
  /** Dev commands are refused unless the process was started with STEEL_DEV=1. */
  devEnabled = false;

  private readonly welcomeWriter = new BinaryWriter(MAX_PACKET_BYTES);

  constructor(
    readonly seed: number,
    readonly physics: PhysicsWorld | null = null,
    mapId = 1,
  ) {
    this.world = createGameWorld(seed);
    this.map = mapById(mapId);
    this.staticCollision = mapWorldById(mapId);
    this.collision = new CompositeWorld(this.staticCollision, this.propCollision);
    this.shotCollision = new CompositeWorld(this.staticCollision, this.propCollisionAll);
    this.raidEndTick = RAID_DURATION_TICKS;
    // Reserve entity 0. `Owner.clientId === 0` means server-owned and
    // `conn.eid === 0` means unassigned, so id 0 has to be a sentinel and not
    // also a real player — bitECS would otherwise hand it to the first joiner.
    addEntity(this.world);

    if (this.physics !== null) {
      this.physics.addStaticGeometry(this.map.boxes);
    }
    this.raid.begin(this.world.tick);
    this.spawnRouteDrones();
  }

  /**
   * The narrow face the raid sees.
   *
   * Same shape as `throwableHost()` and for the same reason: `raid.ts` knows
   * about this interface and nothing about `Room`, which is what lets a test
   * run a twelve-minute raid with a couple of plain objects.
   */
  private raidHost(): RaidHost {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const room = this;
    return {
      get world() {
        return room.world;
      },
      get map() {
        return room.map;
      },
      get seed() {
        return room.seed;
      },
      *players(): Iterable<RaidPlayer> {
        for (const c of room.clients.values()) {
          if (c.authed && c.eid !== 0) yield c;
        }
      },
      send(player: RaidPlayer, type: number, write: (w: BinaryWriter) => void): void {
        const conn = room.clients.get(player.id);
        if (conn === undefined || !conn.authed) return;
        write(conn.events.begin());
        conn.events.commit(type);
      },
      broadcast(type: number, write: (w: BinaryWriter) => void): void {
        for (const c of room.clients.values()) {
          if (!c.authed) continue;
          write(c.events.begin());
          c.events.commit(type);
        }
      },
      sendPacket(player: RaidPlayer, bytes: Uint8Array): void {
        const conn = room.clients.get(player.id);
        if (conn === undefined || !conn.authed) return;
        conn.send(bytes);
        conn.packetsOut++;
        conn.bytesOut += bytes.length;
      },
      track(eid: number): void {
        room.history.track(eid);
      },
      release(eid: number): void {
        room.history.release(eid);
      },
    };
  }

  /** Is this map running the brief's raid rules? See `MAP_MODE`. */
  get isRaid(): boolean {
    return (this.map.mode ?? MAP_MODE.Sandbox) === MAP_MODE.Raid;
  }

  /**
   * Drop a grid of crates into the room so the physics can actually be poked at.
   * Seeded, because nothing in a raid may depend on `Math.random`.
   */
  spawnProps(count: number): void {
    this.propTarget = count;
    if (this.physics === null || count <= 0) return;
    const rng = new Rng(this.seed ^ 0x9e3779b9);
    for (let i = 0; i < count; i++) {
      const eid = addEntity(this.world);
      addComponent(this.world, Position, eid);
      addComponent(this.world, Orientation, eid);
      addComponent(this.world, Velocity, eid);
      addComponent(this.world, NetworkId, eid);
      addComponent(this.world, Replicated, eid);
      addComponent(this.world, PropTag, eid);
      addComponent(this.world, PropKind, eid);
      addComponent(this.world, Health, eid);
      // Every fourth crate is a barrel. A ratio rather than a map-authored
      // placement because the greybox has no art to distinguish them yet and
      // the point right now is that the CHAIN works; a real map places them.
      const barrel = i % 4 === 3;
      PropKind.kind[eid] = barrel ? PROP_KIND.ExplosiveBarrel : PROP_KIND.Crate;
      Health.current[eid] = barrel ? BARREL_HEALTH : 0;
      Health.max[eid] = Health.current[eid]!;

      // Stacked in loose columns near the middle, so they start settling on
      // each other rather than in a flat carpet.
      // A map may say where its crates belong; without that they land on
      // whatever M0 chose, which on another map is "on top of the spawn point".
      const origin = this.map.propOrigin ?? { x: 0, y: 0, z: 0 };
      const column = i % 8;
      const layer = Math.floor(i / 8);
      const x = origin.x - 6 + (column % 4) * 3 + rng.range(-0.25, 0.25);
      const z = origin.z - 3 + Math.floor(column / 4) * 6 + rng.range(-0.25, 0.25);
      const y = origin.y + PROP_HALF + 0.05 + layer * (PROP_HALF * 2 + 0.06);

      Position.x[eid] = x;
      Position.y[eid] = y;
      Position.z[eid] = z;
      Orientation.x[eid] = 0;
      Orientation.y[eid] = 0;
      Orientation.z[eid] = 0;
      Orientation.w[eid] = 1;
      NetworkId.id[eid] = eid;
      Replicated.mask[eid] = 0xff;
      Replicated.priority[eid] = 0;

      this.physics.addProp(eid, x, y, z, PROP_HALF);
      this.propEids.push(eid);
    }
  }


  // --- throwables -----------------------------------------------------------

  /**
   * The narrow face the throwable system sees.
   *
   * Built once, in a method rather than inline, so the dependency runs one way:
   * `throwables.ts` knows about this interface and nothing about `Room`, which
   * is what lets a test drive four grenade kinds with a handful of plain
   * objects instead of a Rapier world.
   */
  private throwableHost(): ThrowableHost {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const room = this;
    return {
      get world() {
        return room.world;
      },
      get collision() {
        return room.shotCollision;
      },
      get propEids() {
        return room.propEids;
      },
      blastTargets(out: BlastTarget[]): void {
        room.collectBlastTargets(out);
      },
      damage(eid: number, amount: number, attackerEid: number): void {
        room.applyBlastDamage(eid, amount, attackerEid);
      },
      impulse(
        eid: number,
        ix: number,
        iy: number,
        iz: number,
        px: number,
        py: number,
        pz: number,
      ): void {
        room.physics?.applyImpulseAtPoint(eid, ix, iy, iz, px, py, pz);
      },
      broadcastExplosion(
        x: number,
        y: number,
        z: number,
        radiusM: number,
        kind: number,
      ): void {
        room.broadcastExplosion(x, y, z, radiusM, kind);
      },
    };
  }

  /**
   * Everything a blast can reach, at the CENTRE of its body.
   *
   * Centre rather than the entity origin, which is at the feet: a grenade at
   * head height two metres away is two metres away, and measuring to the soles
   * of someone's boots is how a blast that lands on a balcony rail decides it
   * missed the man leaning on it.
   */
  private collectBlastTargets(out: BlastTarget[]): void {
    out.length = 0;
    for (const client of this.clients.values()) {
      // An extracted player is not in the world. They are still connected,
      // watching the result — a blast cannot reach them and neither can a
      // drone, a bullet, or anyone else's snapshot.
      if (!client.authed || client.eid === 0 || client.extracted) continue;
      out.push({
        eid: client.eid,
        x: Position.x[client.eid]!,
        y: Position.y[client.eid]! + MOVE.hullHeight * 0.5,
        z: Position.z[client.eid]!,
        halfHeight: MOVE.hullHeight * 0.5,
        alive: Health.current[client.eid]! > 0 && !this.isInvulnerable(client.eid),
      });
    }
    for (let i = 0; i < this.droneEids.length; i++) {
      const eid = this.droneEids[i]!;
      out.push({
        eid,
        x: Position.x[eid]!,
        y: Position.y[eid]!,
        z: Position.z[eid]!,
        // A drone's `Position` IS its centre; it hovers. `M1_DRONE`'s hitbox
        // reference height is the whole machine, so half of it is the axis.
        halfHeight: M1_DRONE.hitbox.referenceHeight * 0.5,
        alive: Health.current[eid]! > 0,
      });
    }
    for (let i = 0; i < this.targets_.length; i++) {
      const eid = this.targets_[i]!.eid;
      out.push({
        eid,
        x: Position.x[eid]!,
        y: Position.y[eid]! + MOVE.hullHeight * 0.5,
        z: Position.z[eid]!,
        halfHeight: MOVE.hullHeight * 0.5,
        alive: Health.current[eid]! > 0,
      });
    }
  }

  /**
   * Blast damage, routed through the same death and feedback path a bullet is.
   *
   * A blast that killed without a `KILL` event and without telling the victim
   * they were hit would be a death with no cause, which is the worst kind. The
   * one thing it deliberately does NOT send is `HIT_CONFIRM` per target: a
   * grenade that hitmarkered six times would be a wallhack with a delay.
   */
  private applyBlastDamage(eid: number, amount: number, attackerEid: number): void {
    if (this.isInvulnerable(eid)) return;
    const outcome = applyDamage(eid, amount, this.world.tick);
    if (outcome.applied === 0) return;
    this.hitsRegistered++;

    if (hasComponent(this.world, DroneTag, eid)) {
      staggerDrone(eid, 0, 1, 0, outcome.applied);
    }
    // A barrel that has just run out of health is the next explosion. Recursion
    // is bounded by the health going to zero: a dead barrel is skipped by
    // `applyBlast`, so a pair of barrels cannot set each other off forever.
    if (
      hasComponent(this.world, PropKind, eid) &&
      PropKind.kind[eid] === PROP_KIND.ExplosiveBarrel &&
      Health.current[eid] === 0
    ) {
      this.throwables.applyBlast(
        BARREL_EXPLOSION,
        Position.x[eid]!,
        Position.y[eid]!,
        Position.z[eid]!,
        attackerEid,
      );
      this.broadcastExplosion(
        Position.x[eid]!,
        Position.y[eid]!,
        Position.z[eid]!,
        BARREL_EXPLOSION.radiusM,
        EXPLOSION_KIND.Blast,
      );
      return;
    }

    const victimConn = this.connOf(eid);
    if (victimConn !== null) {
      sendDamageTaken(
        victimConn,
        attackerEid,
        outcome.applied,
        Position.x[attackerEid] ?? Position.x[eid]!,
        Position.z[attackerEid] ?? Position.z[eid]!,
        Position.x[eid]!,
        Position.z[eid]!,
      );
    }
    this.syncDeathState(eid, this.world.tick);
  }

  private broadcastExplosion(
    x: number,
    y: number,
    z: number,
    radiusM: number,
    kind: number,
  ): void {
    for (const c of this.clients.values()) {
      if (!c.authed) continue;
      const w = c.events.begin();
      writeExplosion(w, { x, y, z, radiusM, kind });
      c.events.commit(EventId.EXPLOSION);
    }
  }

  /**
   * The belt, once per tick per player: the cook, the cycle, and the throw.
   *
   * Both buttons are EDGES, latched against the previous tick's bits, for the
   * reason `Slot1`/`Slot2` are: a level sampled once per tick cycles the whole
   * belt in four ticks while the key is held, and throws the entire inventory
   * in as long again.
   */
  private stepThrowables(client: ClientConn, buttons: number, tick: number): void {
    const prev = client.lastThrowButtons;
    client.lastThrowButtons = buttons;
    const cycleEdge = (buttons & (1 << BUTTON.ThrowCycle)) !== 0 &&
      (prev & (1 << BUTTON.ThrowCycle)) === 0;
    const throwDown = (buttons & (1 << BUTTON.Throw)) !== 0;
    const throwWasDown = (prev & (1 << BUTTON.Throw)) !== 0;

    if (cycleEdge && client.cookTicks === 0) {
      // Skips empty slots. A cycle that stopped on a slot you have none of is a
      // cycle you have to press again for no reason.
      for (let i = 1; i <= MAX_THROWABLE_SLOTS; i++) {
        const next = (client.throwSelected + i) % MAX_THROWABLE_SLOTS;
        if ((client.throwCounts[next] ?? 0) > 0) {
          client.throwSelected = next;
          break;
        }
      }
    }

    const cfg = THROWABLE_SLOTS[client.throwSelected];
    if (cfg === undefined) return;
    const dead = Health.current[client.eid]! === 0;

    // Cooking. Holding the button runs the fuse down IN THE HAND, and it goes
    // off there if you hold it too long — which is the entire risk half of the
    // risk/reward. Only the frag cooks; see `ThrowableConfig.cookable`.
    if (cfg.cookable && throwDown && !dead && (client.throwCounts[client.throwSelected] ?? 0) > 0) {
      if (client.cookTicks === 0) client.cookTicks = cfg.fuseTicks;
      else client.cookTicks--;
      if (client.cookTicks === 0) {
        // Cooked to zero in the hand. It goes off on the player, at their own
        // chest, and it is not a special case — it is the same blast with an
        // origin they will not enjoy.
        this.consumeThrowable(client);
        const ex = Position.x[client.eid]!;
        const ey = Position.y[client.eid]! + MOVE.hullHeight * 0.5;
        const ez = Position.z[client.eid]!;
        this.throwables.applyBlast(cfg.explosion, ex, ey, ez, client.eid);
        this.broadcastExplosion(ex, ey, ez, cfg.explosion.radiusM, EXPLOSION_KIND.Blast);
      }
      return;
    }

    // The throw is on the RELEASE for a cookable grenade and on the press for
    // everything else. That is not a nicety: cooking is holding, so the release
    // is the only edge left to throw on, and a mine that needed a release would
    // be a mine you could not place while moving.
    const release = cfg.cookable ? throwWasDown && !throwDown : throwDown && !throwWasDown;
    if (!release || dead) return;
    if ((client.throwCounts[client.throwSelected] ?? 0) <= 0) return;

    const fuseLeft = cfg.cookable && client.cookTicks > 0 ? client.cookTicks : cfg.fuseTicks;
    client.cookTicks = 0;
    this.consumeThrowable(client);

    aimDirection(Rotation.yaw[client.eid]!, Rotation.pitch[client.eid]!, throwDir);
    const eye = eyeHeight(MoveState.flags[client.eid]!);
    // Released half a metre in front of the eye, or the thing spawns inside the
    // thrower's own hull and the first thing it does is bounce off them.
    this.throwables.spawn(
      cfg,
      client.eid,
      Position.x[client.eid]! + throwDir.x * 0.5,
      Position.y[client.eid]! + eye + throwDir.y * 0.5,
      Position.z[client.eid]! + throwDir.z * 0.5,
      throwDir.x,
      throwDir.y,
      throwDir.z,
      tick,
      fuseLeft,
    );
  }

  private consumeThrowable(client: ClientConn): void {
    const slot = client.throwSelected;
    client.throwCounts[slot] = Math.max(0, (client.throwCounts[slot] ?? 0) - 1);
    // Move off an empty slot, so the next press throws something rather than
    // nothing. Falls back to staying put when the belt is empty.
    if (client.throwCounts[slot] === 0) {
      for (let i = 1; i <= MAX_THROWABLE_SLOTS; i++) {
        const next = (slot + i) % MAX_THROWABLE_SLOTS;
        if ((client.throwCounts[next] ?? 0) > 0) {
          client.throwSelected = next;
          break;
        }
      }
    }
  }

  /**
   * Keep `count` drones alive in the room. M1's target practice.
   *
   * On a map with AUTHORED ROUTES this is ignored: the map decides how many
   * enemies there are and where they belong, because which corridors are
   * dangerous is level design and not a server flag. `STEEL_DRONES` still
   * governs the sandbox maps, which is where it was always for.
   */
  spawnDrones(count: number): void {
    if (this.hasRoutes) return;
    this.droneTarget = count;
    while (this.droneEids.length < count) this.spawnOneDrone();
  }

  private get hasRoutes(): boolean {
    return (this.map.routes?.length ?? 0) > 0;
  }

  /** Put one drone on each route the map declares. */
  private spawnRouteDrones(): void {
    for (const route of this.map.routes ?? []) {
      const cfg = enemyByKey(route.enemy);
      const first = route.nodes[0];
      if (first === undefined) continue;
      this.spawnOneDrone(cfg, first, route.nodes, route.leashMetres ?? 0);
    }
  }

  private spawnOneDrone(
    cfg: EnemyConfig = M1_DRONE,
    at?: { x: number; y: number; z: number },
    route?: readonly { x: number; y: number; z: number }[],
    leashMetres = 0,
  ): void {
    const eid = addEntity(this.world);
    addComponent(this.world, Position, eid);
    addComponent(this.world, Rotation, eid);
    addComponent(this.world, Velocity, eid);
    addComponent(this.world, Health, eid);
    addComponent(this.world, Team, eid);
    addComponent(this.world, NetworkId, eid);
    addComponent(this.world, Replicated, eid);
    addComponent(this.world, AIState, eid);
    addComponent(this.world, Perception, eid);
    addComponent(this.world, DroneTag, eid);

    const seed = hash32(this.seed, eid, 0xd0e5);
    // The map says where drones belong. This used to be a hardcoded box the
    // size of the greybox's interior, which on any other map is a spawn point
    // and a patrol route inside the walls. A map with authored routes says it
    // exactly; one with only a `patrol` rectangle still gets random points in
    // it, which is what the sandbox maps want.
    const area = this.map.patrol ?? { minX: 0, maxX: 0, minZ: 0, maxZ: 0 };
    const spawn = at ?? {
      ...droneSpawnPoint(seed, area, cfg.hoverHeight, this.staticCollision),
      y: cfg.hoverHeight,
    };
    Position.x[eid] = spawn.x;
    Position.y[eid] = spawn.y;
    Position.z[eid] = spawn.z;
    Rotation.yaw[eid] = 0;
    Rotation.pitch[eid] = 0;
    Velocity.x[eid] = 0;
    Velocity.y[eid] = 0;
    Velocity.z[eid] = 0;
    Health.current[eid] = cfg.health;
    Health.max[eid] = cfg.health;
    // Team 255: hostile to everyone. Players are 0/1.
    Team.id[eid] = 255;
    NetworkId.id[eid] = eid;
    Replicated.mask[eid] = 0xff;
    Replicated.priority[eid] = 2;
    AIState.behaviour[eid] = DroneBehaviour.Patrol;
    AIState.targetEid[eid] = 0;
    Perception.fovCos[eid] = cfg.fovCos;
    Perception.rangeSq[eid] = cfg.rangeM * cfg.rangeM;

    if (route !== undefined) spawnDroneRuntime(eid, cfg, seed, route, leashMetres);
    else spawnDroneRuntimeInArea(eid, cfg, seed, area, this.staticCollision);
    this.droneConfigs.set(eid, cfg);
    this.history.track(eid);
    this.droneEids.push(eid);
  }

  /**
   * Put out the map's shooting dummies. No-op on a map that defines none.
   */
  spawnTargets(): void {
    for (const def of this.map.targets ?? []) this.spawnOneTarget(def);
  }

  private spawnOneTarget(def: MapTarget): void {
    const eid = addEntity(this.world);
    addComponent(this.world, Position, eid);
    addComponent(this.world, Rotation, eid);
    addComponent(this.world, Velocity, eid);
    addComponent(this.world, Health, eid);
    addComponent(this.world, Team, eid);
    addComponent(this.world, NetworkId, eid);
    addComponent(this.world, Replicated, eid);
    addComponent(this.world, TargetTag, eid);

    Health.current[eid] = TARGET_HEALTH;
    Health.max[eid] = TARGET_HEALTH;
    Team.id[eid] = 255;
    NetworkId.id[eid] = eid;
    Replicated.mask[eid] = 0xff;
    Replicated.priority[eid] = 2;

    const rt: TargetRuntime = { eid, def, respawnAt: 0 };
    placeTarget(rt, this.world.tick);
    this.history.track(eid);
    this.targets_.push(rt);
  }

  /** Put out the map's pickups. No-op on a map that defines none. */
  spawnPickups(): void {
    for (const def of pickupsOf(this.map)) this.spawnOnePickup(def);
  }

  private spawnOnePickup(def: MapPickup): void {
    const eid = addEntity(this.world);
    addComponent(this.world, Position, eid);
    addComponent(this.world, Health, eid);
    addComponent(this.world, Team, eid);
    addComponent(this.world, NetworkId, eid);
    addComponent(this.world, Replicated, eid);
    addComponent(this.world, PickupTag, eid);

    Position.x[eid] = def.x;
    Position.y[eid] = def.y;
    Position.z[eid] = def.z;
    // `Health` is availability: 1 on the floor, 0 taken. See pickups.ts.
    Health.current[eid] = 1;
    Health.max[eid] = 1;
    Team.id[eid] = 255;
    NetworkId.id[eid] = eid;
    Replicated.mask[eid] = 0xff;
    // Below players and drones. A pickup that never moves does not need to win
    // a place in a full snapshot against something that does.
    Replicated.priority[eid] = 1;

    this.pickupArchetypeByEid.set(eid, pickupArchetype(def));
    this.pickups_.push({ eid, def, respawnAt: 0 });
  }

  /** Reflect each pickup's availability into the replicated Health byte. */
  private stepPickupsRoom(tick: number): void {
    stepPickups(this.pickups_, tick);
    for (const p of this.pickups_) {
      const available = p.respawnAt === 0 ? 1 : 0;
      if (Health.current[p.eid] !== available) Health.current[p.eid] = available;
    }
  }

  /**
   * Credit anything the player is standing on, and cash in a finished heal.
   *
   * Both are server-only. The client predicts the heal CHANNEL — the animation
   * and the pack leaving the inventory — but not the health it produces, and
   * not the pickup at all: it cannot know whether the other player got there
   * first. Same split as a hitscan round, where the tracer is immediate and the
   * hitmarker waits for `HIT_CONFIRM`.
   */
  private grantPickups(
    client: ClientConn,
    char: CharacterState,
    loadout: LoadoutState,
    tick: number,
  ): void {
    // A finished channel is worth health even if the player is standing
    // nowhere near a pickup, so this comes first and unconditionally.
    if (char.healCompleted) {
      const max = Health.max[client.eid] ?? 100;
      const before = Health.current[client.eid] ?? 0;
      if (before > 0) {
        Health.current[client.eid] = Math.min(max, before + PICKUP.healAmount);
      }
    }

    if (this.pickups_.length === 0) return;
    if ((char.flags & STATE.Downed) !== 0) return;

    // The weapon's starting reserve IS the cap. A pickup that could push you
    // past what you spawned with would make resupplying strictly better than
    // never having fired, and the reserve number in the weapon config would
    // stop meaning anything.
    //
    // A crate resupplies BOTH weapons, and "do I need ammunition" is answered
    // across the pair: a player standing on a crate with a full rifle and an
    // empty sidearm should pick it up. Refusing because the gun in their hands
    // happens to be full would be a rule nobody could see.
    let needBefore = 0;
    let needMax = 0;
    for (let i = 0; i < SLOT_COUNT; i++) {
      const cfg = configForSlot(loadout, i);
      if (cfg === undefined) continue;
      needBefore += loadout.slots[i]!.ammoReserve;
      needMax += cfg.reserve;
    }
    takePickups(this.pickups_, char, needBefore, needMax, tick, pickupGrant);

    if (pickupGrant.ammoRounds > 0) {
      // Split evenly and clamped per weapon, rather than all of it into the
      // active gun: a resupply that only fed whatever you were holding would
      // make swapping before you stepped on a crate a real optimisation, which
      // is exactly the kind of thing nobody should have to know.
      const share = Math.ceil(pickupGrant.ammoRounds / SLOT_COUNT);
      for (let i = 0; i < SLOT_COUNT; i++) {
        const cfg = configForSlot(loadout, i);
        if (cfg === undefined) continue;
        const w = loadout.slots[i]!;
        w.ammoReserve = Math.min(cfg.reserve, w.ammoReserve + share);
      }
    }
    if (pickupGrant.packs > 0) {
      char.healthPacks = Math.min(PICKUP.maxPacks, char.healthPacks + pickupGrant.packs);
    }
  }

  /**
   * Take a weapon off a rack, if the player pressed F at one.
   *
   * ── Server-side, unpredicted, and that is deliberate ────────────────────────
   *
   * Equipping is not a movement rule, so there is nothing for the client to
   * predict: the loadout changes, the local block carries it, and
   * `Prediction.syncLoadout` re-equips on the next ack — the same path a
   * respawn and the console's `give` already take. Predicting it would mean the
   * client inventing a magazine the server had not issued, and the correction
   * would land on the tick the player is looking at the ammo counter.
   *
   * The RANGE CHECK is shared (`rackAt`), which is the part that matters: the
   * client draws its prompt from the same function, so a prompt that appears
   * and a key that does nothing is not a state this can reach.
   */
  private serveWeaponRack(
    client: ClientConn,
    char: CharacterState,
    loadout: LoadoutState,
    buttons: number,
  ): void {
    const pressed = (buttons & (1 << BUTTON.Interact)) !== 0;
    const edge = pressed && !client.lastInteract;
    client.lastInteract = pressed;
    if (!edge) return;
    if ((char.flags & STATE.Downed) !== 0) return;

    // Through the SHARED resolver rather than `rackAt` directly, so a rack
    // cannot be taken while standing on a body: the client's prompt says
    // "strip", and a key that equipped a rifle instead would be the
    // prompt-disagrees-with-key bug that `sim/racks.ts` was written to prevent,
    // just with more things to disagree about.
    const target = interactionAt(
      this.map,
      char.x,
      char.y,
      char.z,
      this.raid.refsForInteract(),
      this.interactScratch,
    );
    if (target.kind !== INTERACT_KIND.Rack) return;
    const cfg = weaponByKey(target.label);

    // Already holding it: do nothing rather than re-issue. Re-equipping would
    // silently refill the magazine, which turns every rack into an ammo crate
    // you can lean on — and makes the reload optional in the one room where
    // reload timing is measured.
    const slot = cfg.slotKind;
    if (loadout.slots[slot]!.configId === cfg.id) return;

    client.loadoutKeys[slot as 0 | 1] = cfg.key;
    this.equipLoadoutFor(client);
    // Re-read, because `equipLoadoutFor` wrote through the ECS and the caller
    // is holding a scratch copy it is about to write back over the top.
    readLoadout(client.eid, loadout);
  }

  /**
   * One tick of this player's channel: extracting, cracking, or stripping.
   *
   * ── Once per TICK, and not once per command ─────────────────────────────────
   *
   * The rack edge and the throw edge live inside the command loop, because both
   * are edges on a COMMAND and a client draining a backlog of three has three
   * chances to have pressed the button. A channel is the opposite: it is a
   * duration, and running it inside the loop would let a client that hitched
   * and sent four commands at once extract in six seconds instead of eight.
   * The same family as `beamHoldSeconds` being spent in render seconds (§29.8)
   * — a duration consumed at anything other than its own rate stops being the
   * duration it says it is.
   */
  private stepPlayerChannel(
    client: ClientConn,
    char: CharacterState,
    loadout: LoadoutState,
    buttons: number,
  ): void {
    const alive = Health.current[client.eid]! > 0 && !client.extracted;
    const held = (buttons & (1 << BUTTON.Interact)) !== 0;

    let wantKind: number = CHANNEL.None;
    let wantTarget = 0;
    let wantZone = 0;
    if (alive) {
      // Holding F beats standing on the pad. A body dropped inside an
      // extraction zone is a thing you want to strip before you leave, and the
      // player pressing a key is the clearer statement of intent than the
      // player standing somewhere.
      const target = interactionAt(
        this.map,
        char.x,
        char.y,
        char.z,
        this.raid.refsForInteract(),
        this.interactScratch,
      );
      const pressed = held ? channelForInteract(target.kind) : CHANNEL.None;
      if (pressed !== CHANNEL.None) {
        wantKind = pressed;
        wantTarget = target.eid;
      } else if (this.raid.active) {
        const zone = zoneAt(this.map, this.raid.openZones, char.x, char.y, char.z);
        if (zone !== null) {
          wantKind = CHANNEL.Extract;
          wantZone = zone.id;
        }
      }
    }

    // Captured before the step, because a reset clears them and an abort has to
    // name the zone it was aborting at.
    const prevKind = client.channelKind;
    const prevZone = client.channelZoneId;
    const result = stepChannel(client, wantKind, wantTarget, wantZone, alive);

    switch (result) {
      case CHANNEL_RESULT.Begin:
        if (wantKind === CHANNEL.Extract) this.broadcastExtract(wantZone, EXTRACT_PHASE.Begin, 0);
        break;
      case CHANNEL_RESULT.Abort:
        if (prevKind === CHANNEL.Extract) this.broadcastExtract(prevZone, EXTRACT_PHASE.Abort, 0);
        break;
      case CHANNEL_RESULT.Complete: {
        if (client.channelKind === CHANNEL.Extract) {
          this.raid.extract(client, client.channelZoneId);
        } else {
          const got = this.raid.take(client, client.channelTargetEid, loadout, client.healthPacks);
          if (got !== null) {
            char.healthPacks = Math.min(PICKUP.maxPacks, char.healthPacks + got.packs);
            client.healthPacks = char.healthPacks;
          }
          resetChannel(client);
        }
        break;
      }
      default:
        break;
    }

    // Replicated, so everybody can see who is leaving. The brief: extracting
    // "is the loudest thing you will ever do".
    if (client.channelKind === CHANNEL.Extract) char.flags |= STATE.Extracting;
    else char.flags &= ~STATE.Extracting;
  }

  private broadcastExtract(zoneId: number, phase: number, progress: number): void {
    for (const c of this.clients.values()) {
      if (!c.authed) continue;
      const w = c.events.begin();
      writeExtract(w, { zoneId, phase, progress });
      c.events.commit(EventId.EXTRACT);
    }
  }

  private stepTargets(tick: number): void {
    for (let i = 0; i < this.targets_.length; i++) {
      const rt = this.targets_[i]!;
      if (Health.current[rt.eid]! === 0) {
        if (rt.respawnAt === 0) rt.respawnAt = tick + TARGET_RESPAWN_TICKS;
        else if (tick >= rt.respawnAt) reviveTarget(rt);
        continue;
      }
      placeTarget(rt, tick);
    }
  }

  /**
   * Change map, in place, mid-session.
   *
   * A map change is a RE-INSERTION, not a mutation: every entity that belonged
   * to the old map is destroyed, the collision world is swapped, and every
   * client is welcomed again as if it had just connected. Trying to keep state
   * across the boundary means players standing where a wall now is, hitbox
   * history rows describing a room that no longer exists, and a client
   * colliding against geometry the server has forgotten.
   *
   * The per-client input state MUST be reset with it. The client restarts its
   * tick counter at 0 on S_WELCOME, so a server still holding `highestSeenTick`
   * from the old map would reject every command as a duplicate and the player
   * would be frozen in a room they cannot leave.
   */
  setMap(mapId: number): void {
    const next = mapById(mapId);
    if (next.id === this.map.id) return;

    for (const rt of this.targets_) removeEntity(this.world, rt.eid);
    this.targets_.length = 0;
    for (const p of this.pickups_) removeEntity(this.world, p.eid);
    this.pickups_.length = 0;
    this.pickupArchetypeByEid.clear();
    for (const eid of this.droneEids) {
      this.history.release(eid);
      removeDroneRuntime(eid);
      removeEntity(this.world, eid);
    }
    this.droneEids.length = 0;
    this.droneConfigs.clear();
    for (const eid of this.propEids) {
      this.physics?.removeProp(eid);
      removeEntity(this.world, eid);
    }
    this.propEids.length = 0;
    this.propCollision.clear();
    this.propCollisionAll.clear();
    this.respawnAt.clear();

    this.map = next;
    this.staticCollision = mapWorldById(mapId);
    this.collision.setStatic(this.staticCollision);
    this.shotCollision.setStatic(this.staticCollision);
    this.physics?.replaceStaticGeometry(next.boxes);

    this.nextSpawnIndex = 0;
    this.spawnTargets();
    this.spawnPickups();
    this.spawnRouteDrones();
    if (this.droneTarget > 0) this.spawnDrones(this.droneTarget);
    // Crates come back too, at the new map's `propOrigin` — otherwise switching
    // to the dev room to poke at the physics arrives at an empty crate bay.
    if (this.propTarget > 0) this.spawnProps(this.propTarget);
    // Nothing in flight survives a map change. A grenade whose fuse ran out in
    // a room that no longer exists would explode at coordinates in the new one.
    this.throwables.clear();
    this.throwableEids.length = 0;
    // A map change is a re-insertion, so it is also a fresh raid: new vaults,
    // a new clock, a new fourth door — and none of the old map's bodies, which
    // would otherwise be lootable containers at coordinates in a room that no
    // longer exists. `Raid.begin` is inert on a sandbox map.
    this.raid.begin(this.world.tick);

    for (const client of this.clients.values()) {
      if (!client.authed) continue;
      this.respawnClient(client.eid);
      client.resetForReinsert();
      this.sendWelcome(client);
    }
  }

  /**
   * Welcome a client into the current map.
   *
   * Used both by the join path and by `setMap`, because they are the same
   * event: "you are now in this room, at this entity, with this cone seed".
   */
  sendWelcome(conn: ClientConn): void {
    const w = this.welcomeWriter.reset();
    writeWelcome(w, {
      protoVersion: PROTO_VERSION,
      yourEntityId: conn.eid,
      serverTick: this.world.tick,
      mapId: this.map.id,
      raidEndTick: this.raidEndTick,
      weaponSeed: conn.weaponSeed,
      // What this server will actually honour. The client used to guess from a
      // query parameter, which is how `?dev=1` against a production server
      // produced a panel whose every button was silently dropped.
      flags: this.devEnabled ? WELCOME_FLAG.Dev : 0,
    });
    conn.send(w.slice());
  }

  /** Put a player back at a spawn with full health and a full magazine. */
  private respawnClient(eid: number): void {
    const spawn = this.map.spawns[this.nextSpawnIndex % this.map.spawns.length]!;
    this.nextSpawnIndex++;
    this.teleportClient(eid, spawn.x, spawn.y, spawn.z, spawn.yaw);
    Health.current[eid] = Health.max[eid]!;
    const conn = this.connOf(eid);
    if (conn !== null) {
      this.equipLoadoutFor(conn);
      // The belt comes back with the loadout. M3 deletes both — an extraction
      // shooter takes your kit — but while M1's respawn exists, a player who
      // came back with no grenades would have to die to get them and then not
      // get them either.
      conn.resetThrowables();
    }
    this.syncDeathState(eid, this.world.tick);
  }

  private teleportClient(eid: number, x: number, y: number, z: number, yaw: number): void {
    Position.x[eid] = x;
    Position.y[eid] = y;
    Position.z[eid] = z;
    Rotation.yaw[eid] = yaw;
    Rotation.pitch[eid] = 0;
    Velocity.x[eid] = 0;
    Velocity.y[eid] = 0;
    Velocity.z[eid] = 0;
    MoveState.flags[eid] = 0;
    this.physics?.setPlayerPosition(eid, x, y, z, false);
  }

  /**
   * Run a dev command. Refused wholesale unless STEEL_DEV=1.
   *
   * Returns a short line for the server log — these are rare, deliberate, and
   * worth being able to see afterwards when something surprising happened.
   */
  runDevCommand(conn: ClientConn, cmd: number, arg: number): string | null {
    if (!this.devEnabled) return null;
    switch (cmd) {
      case DevCmd.SetMap: {
        const target = mapById(arg);
        this.setMap(arg);
        return `map → ${target.name}`;
      }
      case DevCmd.Teleport: {
        const station = this.map.stations?.[arg];
        if (station === undefined) return `no station ${arg}`;
        this.teleportClient(conn.eid, station.x, station.y, station.z, station.yaw);
        return `${conn.name} → ${station.name}`;
      }
      case DevCmd.ToggleDev: {
        conn.devFlags ^= arg;
        if ((arg & DEV_STATE.Frozen) !== 0) {
          this.worldFrozen = (conn.devFlags & DEV_STATE.Frozen) !== 0;
        }
        // Coming out of noclip inside geometry would leave the solver
        // depenetrating for several ticks; put them on the floor instead.
        if ((arg & DEV_STATE.Noclip) !== 0 && (conn.devFlags & DEV_STATE.Noclip) === 0) {
          Velocity.y[conn.eid] = 0;
        }
        return `${conn.name} dev flags ${conn.devFlags}`;
      }
      case DevCmd.SetDrones: {
        this.setDroneCount(Math.max(0, Math.min(32, arg)));
        return `drones → ${this.droneEids.length}`;
      }
      case DevCmd.Step: {
        this.stepBudget = Math.max(0, Math.min(600, arg));
        return `stepping ${this.stepBudget}`;
      }
      case DevCmd.Reset: {
        for (const rt of this.targets_) reviveTarget(rt);
        this.setDroneCount(this.droneTarget);
        this.resetProps();
        return "reset";
      }
      case DevCmd.SetHealth: {
        Health.current[conn.eid] = Math.max(0, Math.min(Health.max[conn.eid]!, arg));
        return `${conn.name} health ${Health.current[conn.eid]}`;
      }
      case DevCmd.SetLoadout: {
        // `arg` is `primaryId | secondaryId << 8`, one byte each, with two
        // reserved values: 0 empties that hand and 0xFF leaves it alone.
        //
        // "Leave it alone" is what makes `give` a single-weapon command. Without
        // it every `give kr7` would also have to name a sidearm, and forgetting
        // to would silently disarm the other hand — which is the kind of rule
        // nobody discovers until they reach for a pistol that is not there.
        // 0xFF is safe as a sentinel because it is not a legal id: the lock
        // assigns from 1 upward and this byte would have to be a real weapon.
        const KEEP = 0xff;
        const wanted = [arg & 0xff, (arg >> 8) & 0xff];
        const keys: [string, string] = [conn.loadoutKeys[0], conn.loadoutKeys[1]];
        for (let slot = 0; slot < SLOT_COUNT; slot++) {
          const id = wanted[slot]!;
          if (id === KEEP) continue;
          if (id === 0) {
            keys[slot as 0 | 1] = "";
            continue;
          }
          const cfg = weaponById(id);
          if (cfg === undefined) return `no weapon id ${id}`;
          // An id that names a weapon for the OTHER hand is refused rather than
          // quietly accepted: "two railguns" is a balance question and not
          // something a dev command should answer by accident.
          if (cfg.slotKind !== slot) return `${cfg.name} is not a slot-${slot} weapon`;
          keys[slot as 0 | 1] = cfg.key;
        }
        conn.loadoutKeys = keys;
        this.equipLoadoutFor(conn);
        return `${conn.name} loadout → ${keys.filter((k) => k !== "").join(" + ") || "(empty)"}`;
      }
      case DevCmd.SetRaidClock: {
        if (!this.raid.active) return "not a raid map";
        // Moving the START tick rather than a "remaining" field, because the
        // remaining time is DERIVED from it everywhere — the zone mask, the
        // phase, the 1 Hz packet. A second source of truth for the clock would
        // be a clock that disagrees with the doors.
        const seconds = Math.max(0, Math.min(12 * 60, arg));
        this.raid.startTick = this.world.tick - (RAID.durationTicks - seconds * TICK_HZ);
        return `raid clock → ${seconds}s`;
      }
      case DevCmd.SetCores: {
        conn.cores = Math.max(0, Math.min(255, arg));
        return `${conn.name} cores ${conn.cores}`;
      }
      default:
        return null;
    }
  }

  /** Put the crate pile back the way it started. Half of what "reset" means. */
  private resetProps(): void {
    if (this.physics === null || this.propTarget === 0) return;
    for (const eid of this.propEids) {
      this.physics.removeProp(eid);
      removeEntity(this.world, eid);
    }
    this.propEids.length = 0;
    this.propCollision.clear();
    this.spawnProps(this.propTarget);
  }

  private setDroneCount(n: number): void {
    this.droneTarget = n;
    while (this.droneEids.length > n) {
      const eid = this.droneEids.pop()!;
      this.history.release(eid);
      removeDroneRuntime(eid);
      this.droneConfigs.delete(eid);
      removeEntity(this.world, eid);
    }
    while (this.droneEids.length < n) this.spawnOneDrone();
  }

  get playerCount(): number {
    let n = 0;
    for (const c of this.clients.values()) if (c.authed) n++;
    return n;
  }

  isFull(): boolean {
    return this.playerCount >= MAX_PLAYERS;
  }

  addClient(conn: ClientConn, name: string): void {
    const eid = addEntity(this.world);
    const spawn = this.map.spawns[this.nextSpawnIndex % this.map.spawns.length]!;
    this.nextSpawnIndex++;

    addComponent(this.world, Position, eid);
    addComponent(this.world, Rotation, eid);
    addComponent(this.world, Velocity, eid);
    addComponent(this.world, MoveState, eid);
    addComponent(this.world, Health, eid);
    addComponent(this.world, Team, eid);
    addComponent(this.world, Owner, eid);
    addComponent(this.world, NetworkId, eid);
    addComponent(this.world, Replicated, eid);
    addComponent(this.world, WeaponSlot, eid);
    addComponent(this.world, WeaponSlotB, eid);
    addComponent(this.world, Loadout, eid);
    addComponent(this.world, PlayerTag, eid);

    Position.x[eid] = spawn.x;
    Position.y[eid] = spawn.y;
    Position.z[eid] = spawn.z;
    Rotation.yaw[eid] = spawn.yaw;
    Rotation.pitch[eid] = 0;
    Velocity.x[eid] = 0;
    Velocity.y[eid] = 0;
    Velocity.z[eid] = 0;
    MoveState.flags[eid] = 0;
    MoveState.coyoteTicks[eid] = 0;
    Health.current[eid] = PLAYER_HEALTH;
    Health.max[eid] = PLAYER_HEALTH;
    Team.id[eid] = conn.id % 2;
    Owner.clientId[eid] = conn.id;
    NetworkId.id[eid] = eid;
    Replicated.mask[eid] = 0xff;
    Replicated.priority[eid] = 1;

    // The cone seed is per player per raid and goes to the client in S_WELCOME:
    // both sides derive the same random cone from it, so the tracer the shooter
    // sees is the line the server resolved. See shared/sim/weapons.ts.
    conn.weaponSeed = hash32(this.seed, conn.id, 0x5eed);
    // The entity id has to be on the connection before the loadout is issued:
    // `equipLoadoutFor` writes through it.
    conn.eid = eid;
    this.equipLoadoutFor(conn);
    // And the belt, which is issued exactly like the loadout: at insertion and
    // on respawn, from `THROWABLE_SLOTS`. M4's stash replaces both.
    conn.resetThrowables();

    conn.resetRaid();
    conn.name = name;
    conn.team = Team.id[eid]!;
    conn.authed = true;
    this.clients.set(conn.id, conn);

    this.history.track(eid);
    this.physics?.addPlayer(eid, spawn.x, spawn.y, spawn.z);
  }

  /**
   * Issue a client's loadout into their entity.
   *
   * `equipLoadout` is shared with the client's prediction, and it has to be:
   * when the two sides built weapon state separately they disagreed about the
   * starting fire credit, which put every firing player in a permanent
   * correction loop. See the comment on `equipWeapon`.
   *
   * The KEYS come from the connection rather than from a constant, so a dev
   * loadout survives a respawn. M4 replaces `conn.loadoutKeys` with whatever
   * the meta service escrowed and nothing else here changes.
   */
  private equipLoadoutFor(conn: ClientConn): void {
    const configs = conn.loadoutKeys.map((key) =>
      key === "" ? null : (weaponByKey(key) as WeaponConfig),
    );
    writeLoadout(conn.eid, equipLoadout(scratchEquip, configs, conn.weaponSeed));
  }

  removeClient(clientId: number): void {
    const conn = this.clients.get(clientId);
    if (conn === undefined) return;
    if (conn.eid !== 0) {
      this.physics?.removePlayer(conn.eid);
      this.history.release(conn.eid);
      this.respawnAt.delete(conn.eid);
      removeEntity(this.world, conn.eid);
    }
    this.clients.delete(clientId);
  }

  archetypeOf(eid: number): number {
    if (hasComponent(this.world, ThrowableTag, eid)) {
      // A seeker is a throwable that steers. Separated on the wire only because
      // the client draws them differently — nothing else about them differs.
      return Throwable.kind[eid] === ThrowableKind.Swarm &&
        Throwable.expiryTick[eid] !== 0 &&
        Throwable.fuseTick[eid] === 0
        ? ARCHETYPE.Seeker
        : ARCHETYPE.Throwable;
    }
    if (hasComponent(this.world, PropTag, eid)) return ARCHETYPE.Prop;
    if (hasComponent(this.world, DroneTag, eid)) return ARCHETYPE.Drone;
    if (hasComponent(this.world, TargetTag, eid)) return ARCHETYPE.Target;
    if (hasComponent(this.world, PickupTag, eid)) {
      return this.pickupArchetypeByEid.get(eid) ?? ARCHETYPE.AmmoPickup;
    }
    // A vault and a body are the same entity shape and differ only in what the
    // client draws and what the prompt says, so the archetype is the whole of
    // the difference on the wire.
    if (hasComponent(this.world, LootTag, eid)) return ARCHETYPE.Loot;
    if (hasComponent(this.world, ContainerTag, eid)) return ARCHETYPE.Container;
    return ARCHETYPE.Player;
  }

  /**
   * Weapon config an entity currently has UP, or undefined if its hands are
   * empty. Reads the ECS rather than a cached config, because the loadout is
   * the storage of record and a second copy of "what am I holding" is how a
   * player ends up firing one gun and reloading another.
   */
  weaponConfigOf(eid: number): WeaponConfig | undefined {
    const slot = Loadout.activeSlot[eid] ?? 0;
    const store = slot === 0 ? WeaponSlot : WeaponSlotB;
    return weaponById(store.configId[eid] ?? 0);
  }

  isAlive(eid: number): boolean {
    return Health.current[eid]! > 0;
  }

  /** What kind of enemy this drone is. Falls back to M1's, which is the only
   *  one a sandbox map spawns. */
  droneConfigOf(eid: number): EnemyConfig {
    return this.droneConfigs.get(eid) ?? M1_DRONE;
  }

  /**
   * One authoritative tick. Order matters and it is not arbitrary:
   *
   *  1. prop bounds, so movement resolves against the crates the client was sent
   *  2. player movement and weapons — shots are QUEUED, not resolved
   *  3. drones move and queue their own shots
   *  4. hitbox history for this tick, once everything has finished moving
   *  5. shots resolve, against a history that now includes the present
   *  6. deaths and respawns
   *  7. physics, snapshots, events
   *
   * Resolving in step 2 would rewind into a history whose newest row is one tick
   * stale for the shooter and current for everyone who moved earlier in the
   * loop — an advantage that depends on `Map` iteration order.
   */
  tick(): void {
    const t0 = performance.now();
    this.world.tick++;
    const tick = this.world.tick;
    this.pendingShots.length = 0;

    this.rebuildPropBounds();

    for (const client of this.clients.values()) {
      if (!client.authed) continue;
      client.advance();

      // Hold: no command for this tick, and the client is still healthy. Do not
      // advance them at all — one command is one step, or prediction breaks.
      // See the comment on ClientConn.advance().
      // Death is derived from health, here, once per tick, before anything
      // reads the flag. Setting `Downed` only on the damage path leaves any
      // other route to zero health — a scripted kill, a future hazard, a
      // fall — producing a player who is dead to the hit resolver and alive to
      // the movement step. One source of truth: health.
      this.syncDeathState(client.eid, tick);

      if (client.stepKind === StepKind.Hold) continue;

      // While a step budget is outstanding, a frozen player advances anyway —
      // that is what single-stepping means. The bit is masked here rather than
      // cleared on the connection so the freeze resumes by itself.
      const devFlags =
        this.stepBudget > 0 ? client.devFlags & ~DEV_STATE.Frozen : client.devFlags;
      // A dead player is NOT skipped. `advance()` has already consumed and
      // acked their command, so skipping the step would report progress the sim
      // never made — the exact "one command is one step" violation the whole
      // architecture is built to avoid. `stepCharacter` reads STATE.Downed and
      // does almost nothing; the client, which receives that flag, predicts the
      // same nothing.

      readCharacter(client.eid, scratchChar);
      scratchChar.devFlags = devFlags;
      // Not persisted by the ECS bridge — see ClientConn.
      scratchChar.healthPacks = client.healthPacks;
      scratchChar.healTicks = client.healTicks;
      scratchChar.lastUse = client.healLastUse;
      scratchChar.healCompleted = false;
      readLoadout(client.eid, scratchLoadout);

      // Usually one command. More than one means the client ran ahead of us —
      // a frame hitch, a burst of packets — and we are draining the backlog by
      // running the steps it already predicted rather than discarding them.
      const commands = client.stepCommands;
      const steps = commands.length > 0 ? commands.length : 1;

      for (let i = 0; i < steps; i++) {
        const cmd = commands[i] ?? null;
        if (cmd === null) {
          // Simulating without client input: gravity, collision and settling do
          // not wait for a packet. Look direction is held rather than snapped.
          scratchCmd.tick = client.lastProcessedClientTick;
          scratchCmd.buttons = 0;
          scratchCmd.moveX = 0;
          scratchCmd.moveY = 0;
          scratchCmd.yaw = Rotation.yaw[client.eid]!;
          scratchCmd.pitch = Rotation.pitch[client.eid]!;
          scratchCmd.subtick = 0;
        } else {
          scratchCmd.tick = cmd.tick;
          scratchCmd.buttons = cmd.buttons;
          scratchCmd.moveX = dequantizeMoveAxis(cmd.qMoveX);
          scratchCmd.moveY = dequantizeMoveAxis(cmd.qMoveY);
          scratchCmd.yaw = dequantizeYaw(cmd.qYaw);
          scratchCmd.pitch = dequantizePitch(cmd.qPitch);
          scratchCmd.subtick = cmd.subtick;
        }

        const move = stepCharacter(scratchChar, scratchCmd, this.collision);

        // The weapon advances ONLY on a real client command.
        //
        // Movement is allowed to run on a fabricated one — gravity and settling
        // do not wait for a packet, and M0 settled that. The weapon is not:
        // fire credit accrued on a tick the client never simulated puts the
        // server permanently ahead, so it fires a round earlier than the client
        // predicted, the magazines diverge by one, and they stay diverged. That
        // happens on every join, because the server runs neutral ticks before
        // the first command arrives, and again whenever a connection goes quiet
        // long enough that the server starts simulating from last intent.
        if (client.stepKind === StepKind.Apply) this.stepClientLoadout(client, tick);

        if (this.physics !== null) {
          this.pushContactedProps(move);
          this.pushYieldedProp(scratchChar);
        }

        // Pickups and the completed heal, after the move — you take what you
        // are standing on at the END of the step, not where you started it.
        this.grantPickups(client, scratchChar, scratchLoadout, tick);
        // And the armoury, for the same reason: walking up to a rack and
        // pressing F in the same tick should work.
        this.serveWeaponRack(client, scratchChar, scratchLoadout, scratchCmd.buttons);
        // The belt. Inside the command loop, because a throw is an edge on a
        // COMMAND and a client draining a backlog of three has three chances to
        // have pressed the button.
        if (client.stepKind === StepKind.Apply) {
          this.stepThrowables(client, scratchCmd.buttons, tick);
        }
      }

      applyLoadoutFlags(scratchChar, scratchLoadout, tick);
      // After the loadout flags, because it owns `STATE.Extracting` and that
      // byte is written wholesale by whoever touched it last.
      this.stepPlayerChannel(client, scratchChar, scratchLoadout, scratchCmd.buttons);
      client.healthPacks = scratchChar.healthPacks;
      client.healTicks = scratchChar.healTicks;
      client.healLastUse = scratchChar.lastUse;
      writeCharacter(this.world, client.eid, scratchChar);
      writeLoadout(client.eid, scratchLoadout);

      this.physics?.setPlayerPosition(
        client.eid,
        scratchChar.x,
        scratchChar.y,
        scratchChar.z,
        (scratchChar.flags & STATE.Crouched) !== 0,
      );
    }

    const running = !this.worldFrozen || this.stepBudget > 0;
    if (running) {
      this.stepTargets(tick);
      this.stepDrones(tick);
      this.stepPickupsRoom(tick);
      // AFTER the players and the drones have moved, so a seeker chases where
      // its target IS rather than where it was, and a mine's beam is tested
      // against this tick's positions. Same ordering rule as `recordHistory`.
      this.throwables.step(tick);
      this.throwables.eids(this.throwableEids);
    }
    if (this.stepBudget > 0) this.stepBudget--;

    this.recordHistory(tick);
    this.resolvePendingShots(tick);
    this.stepRespawns(tick);
    // After the deaths, so a player killed on this tick is counted as dead by
    // the 1 Hz state rather than a second late.
    if (this.raid.step(tick)) this.restartRaid();

    if (this.physics !== null) {
      this.physics.step();
      this.writeBackProps();
    }

    buildAndSendSnapshots(this);
    this.sendEventBatches(tick);

    this.lastTickMs = performance.now() - t0;
    if (this.lastTickMs > this.peakTickMs) this.peakTickMs = this.lastTickMs;
  }

  /**
   * Run one client's loadout for the command currently in `scratchCmd`.
   *
   * The config is read from `scratchLoadout` AFTER the step rather than before
   * it, and that ordering is load-bearing now that a swap exists: a command
   * that both swaps and fires resolves the swap first, so the round belongs to
   * the weapon that is up at the END of the step. Reading the config first
   * would attribute it to the gun that was just put away — wrong damage, wrong
   * range, wrong id on the wire.
   */
  private stepClientLoadout(client: ClientConn, tick: number): void {
    stepLoadout(
      scratchLoadout,
      scratchCmd,
      scratchChar,
      eyeHeight(scratchChar.flags),
      tick,
      shotBuffer,
      weaponResult,
    );

    if (weaponResult.reloadPhase >= 0) {
      this.broadcastReload(client.eid, weaponResult.reloadPhase);
    }

    if (weaponResult.shotCount === 0) return;
    const cfg = activeConfig(scratchLoadout);
    if (cfg === undefined) return;

    const rewindMs = rewindMsFor(client.rttMs);
    for (let s = 0; s < weaponResult.shotCount; s++) {
      const src = shotBuffer[s]!;
      this.pendingShots.push({
        shooterEid: client.eid,
        shooterClientId: client.id,
        cfg,
        // Copied, because `shotBuffer` is reused by the next client this tick.
        shot: { ...src },
        rewindMs,
        flatDamage: 0,
        impactsVisible:
          cfg.fireMode !== FireMode.Beam || src.shotIndex % BEAM_IMPACT_EVERY === 0,
      });
    }
  }

  private stepDrones(tick: number): void {
    if (this.droneEids.length === 0) return;

    this.droneTargets.length = 0;
    for (const client of this.clients.values()) {
      if (!client.authed || client.eid === 0 || client.extracted) continue;
      this.droneTargets.push({
        eid: client.eid,
        x: Position.x[client.eid]!,
        y: Position.y[client.eid]!,
        z: Position.z[client.eid]!,
        flags: MoveState.flags[client.eid]!,
        alive: this.isAlive(client.eid),
      });
    }

    for (let i = 0; i < this.droneEids.length; i++) {
      const eid = this.droneEids[i]!;
      if (!this.isAlive(eid)) continue;
      const fired = stepDrone(eid, this.collision, this.droneTargets, tick, droneShotBuffer);
      if (fired === 0) continue;
      const cfgEnemy = this.droneConfigs.get(eid) ?? M1_DRONE;
      this.pendingShots.push({
        shooterEid: eid,
        shooterClientId: 0,
        // A drone borrows the player weapon's ballistics for range and falloff
        // shape but does its own flat damage — it is not carrying a VK-9, and
        // giving AI its own weapon config is M5's job, not M1's.
        cfg: M1_WEAPON,
        shot: { ...droneShotBuffer[0]! },
        rewindMs: 0,
        flatDamage: cfgEnemy.weapon.damage,
        impactsVisible: true,
      });
    }
  }

  /**
   * Snapshot every shootable entity into the lag-comp ring.
   *
   * Runs once per tick, after all movement, and it is also where `targets` is
   * rebuilt — the two must agree exactly or a shot can be tested against a slot
   * whose volumes belong to something else.
   */
  private recordHistory(tick: number): void {
    this.history.beginTick(tick);
    this.targets.length = 0;

    for (const client of this.clients.values()) {
      if (!client.authed || client.eid === 0 || client.extracted) continue;
      const eid = client.eid;
      const alive = this.isAlive(eid);
      const slot = this.history.track(eid);
      if (alive && slot >= 0) {
        // The PLAYER's hitbox, not the hitbox named by whatever weapon they
        // happen to be holding. Those were the same object while there was one
        // weapon; with five they are the same object only by coincidence, and
        // the day someone authors a weapon with a different `hitbox` field the
        // shape of every player in the room would change with their loadout.
        this.history.record(
          eid,
          HUMANOID_STD,
          Position.x[eid]!,
          Position.y[eid]!,
          Position.z[eid]!,
          playerHeightScale(MoveState.flags[eid]!),
        );
      }
      this.targets.push({ eid, slot, hitbox: HUMANOID_STD, alive });
    }

    for (let i = 0; i < this.droneEids.length; i++) {
      const eid = this.droneEids[i]!;
      const alive = this.isAlive(eid);
      const slot = this.history.track(eid);
      // The drone's OWN hitbox, not `M1_DRONE`'s. Those were the same object by
      // coincidence while there was one enemy — the same coincidence that had
      // every player's shape follow their loadout until §24 noticed.
      const droneCfg = this.droneConfigs.get(eid) ?? M1_DRONE;
      if (alive && slot >= 0) {
        this.history.record(
          eid,
          droneCfg.hitbox,
          Position.x[eid]!,
          Position.y[eid]!,
          Position.z[eid]!,
          1,
        );
      }
      this.targets.push({ eid, slot, hitbox: droneCfg.hitbox, alive });
    }

    // Dev-room dummies go through exactly the same path, which is the entire
    // reason they are entities rather than decals.
    for (let i = 0; i < this.targets_.length; i++) {
      const rt = this.targets_[i]!;
      const alive = this.isAlive(rt.eid);
      const slot = this.history.track(rt.eid);
      if (alive && slot >= 0) {
        this.history.record(
          rt.eid,
          TARGET_HITBOX,
          Position.x[rt.eid]!,
          Position.y[rt.eid]!,
          Position.z[rt.eid]!,
          1,
        );
      }
      this.targets.push({ eid: rt.eid, slot, hitbox: TARGET_HITBOX, alive });
    }
  }

  /** God mode. Dev only; always false without STEEL_DEV=1. */
  private isInvulnerable(eid: number): boolean {
    if (!this.devEnabled) return false;
    for (const c of this.clients.values()) {
      if (c.authed && c.eid === eid) return (c.devFlags & DEV_STATE.God) !== 0;
    }
    return false;
  }

  /**
   * Resolve every shot queued this tick.
   *
   * A round stops at the first body it meets. A BEAM does not: it carries on
   * through up to `beam.pierce` of them and only the wall ends it, which is the
   * whole of the difference between a rifle and a death ray and is why the
   * ARC-90 is worth its wind-up. Penetration is a re-cast with the bodies
   * already hit excluded rather than a second traversal, so the rewind, the
   * cover check, the zone multiplier and the falloff have exactly one
   * implementation — see `resolveShot`'s `ignore` parameter.
   */
  private resolvePendingShots(tick: number): void {
    for (let i = 0; i < this.pendingShots.length; i++) {
      const p = this.pendingShots[i]!;
      const shooter =
        p.shooterClientId === 0 ? null : (this.clients.get(p.shooterClientId) ?? null);

      // Everyone but the shooter needs the muzzle event; the shooter already
      // played it locally the moment they pulled the trigger. Sending it back
      // would be a second flash one round trip late.
      this.broadcastShotFired(p, tick, shooter);

      const passes = p.cfg.fireMode === FireMode.Beam ? p.cfg.beam.pierce : 1;
      piercedScratch.clear();

      for (let pass = 0; pass < passes; pass++) {
        resolveShot(
          this.history,
          this.shotCollision,
          p.shooterEid,
          p.cfg,
          p.shot,
          tick,
          p.rewindMs,
          this.targets,
          resolution,
          pass === 0 ? null : piercedScratch,
        );
        this.shotsResolved++;

        // Nothing alive on this line: the sample has reached the wall (or run
        // out of range), which ends it however much pierce is left.
        if (resolution.hitEid === 0) {
          this.applyWorldHit(p, shooter);
          break;
        }

        piercedScratch.add(resolution.hitEid);
        this.applyBodyHit(p, shooter, tick);
      }
    }
  }

  /** A sample that reached geometry: momentum into the crate, then the mark. */
  private applyWorldHit(p: PendingShot, shooter: ClientConn | null): void {
    // A round that hits a crate moves it. Momentum is a config number in
    // honest newton-seconds and is NOT scaled by damage falloff: a bullet
    // does not shed momentum on the way to the target the way it sheds
    // lethality. Landed at the impact point rather than the centre of mass,
    // so a corner hit spins the crate and a face hit slides it.
    if (resolution.hitBoxEid !== 0 && this.physics !== null) {
      const j = p.cfg.impulseNs;
      this.physics.applyImpulseAtPoint(
        resolution.hitBoxEid,
        p.shot.dirX * j,
        p.shot.dirY * j,
        p.shot.dirZ * j,
        resolution.ix,
        resolution.iy,
        resolution.iz,
      );
    }
    if (p.impactsVisible) this.broadcastImpact(resolution, shooter, Room.impactFlagsFor(p.cfg));
  }

  /** A sample that reached a body. Reads the current `resolution`. */
  private applyBodyHit(p: PendingShot, shooter: ClientConn | null, tick: number): void {
    const damage = p.flatDamage > 0 ? p.flatDamage : resolution.damage;
    const victimEid = resolution.hitEid;

    if (this.isInvulnerable(victimEid)) {
      // Still report the impact, so the shooter sees the round land — a god
      // player who looks bulletproof AND invisible to hit feedback makes the
      // range useless for checking that hits register at all.
      if (p.impactsVisible) this.broadcastImpact(resolution, shooter, Room.impactFlagsFor(p.cfg));
      return;
    }
    const outcome = applyDamage(victimEid, damage, tick);
    if (outcome.applied === 0) return;
    this.hitsRegistered++;

    const isAi = hasComponent(this.world, DroneTag, victimEid);
    // A hit drone is knocked off its line and has to stabilise before it can
    // shoot again. Applied here, after the flight step, so it is felt on the
    // next tick — the same order the player's own damage takes.
    if (isAi) {
      staggerDrone(victimEid, p.shot.dirX, p.shot.dirY, p.shot.dirZ, outcome.applied);
    }
    if (shooter !== null) {
      sendHitConfirm(shooter, resolution, outcome, isAi);
    }
    if (p.impactsVisible) this.broadcastImpact(resolution, shooter, Room.impactFlagsFor(p.cfg));

    const victimConn = this.connOf(victimEid);
    if (victimConn !== null) {
      sendDamageTaken(
        victimConn,
        p.shooterEid,
        outcome.applied,
        p.shot.originX,
        p.shot.originZ,
        Position.x[victimEid]!,
        Position.z[victimEid]!,
      );
    }

    if (outcome.killed) this.onDeath(p.shooterEid, victimEid, p.cfg, resolution.zone, tick);
  }

  /**
   * Keep `STATE.Downed` and the respawn timer in step with health.
   *
   * Idempotent and cheap. It runs before the character step so the replicated
   * flag the client predicts from is already correct this tick, rather than one
   * tick late.
   */
  private syncDeathState(eid: number, tick: number): void {
    const dead = Health.current[eid]! === 0;
    const flagged = (MoveState.flags[eid]! & STATE.Downed) !== 0;
    if (dead === flagged) return;

    if (dead) {
      MoveState.flags[eid] = MoveState.flags[eid]! | STATE.Downed;
      Velocity.x[eid] = 0;
      Velocity.y[eid] = 0;
      Velocity.z[eid] = 0;
      this.dropKitOf(eid);
      // No respawn in a raid. M1's respawn exists because tuning a gun means
      // dying a few hundred times; an extraction shooter takes your kit and
      // that is the entire proposition. Sandbox maps keep it.
      if (!this.isRaid && !this.respawnAt.has(eid)) {
        this.respawnAt.set(eid, tick + RESPAWN_TICKS);
      }
    } else {
      MoveState.flags[eid] = MoveState.flags[eid]! & ~STATE.Downed;
    }
  }

  /**
   * A player just died: everything they were carrying stays where they fell.
   *
   * On the DEATH path rather than the kill path, because `syncDeathState`
   * derives death from health and every route to zero has to produce the same
   * body — a blast, a barrel, a fall into a hazard M4 adds. That was §17's
   * lesson about `STATE.Downed` and it applies identically here.
   *
   * A player who has already extracted has no body: they are not in the world.
   */
  private dropKitOf(eid: number): void {
    if (!this.isRaid) return;
    const conn = this.connOf(eid);
    if (conn === null || conn.extracted) return;
    resetChannel(conn);

    let reserve = 0;
    readLoadout(eid, scratchLoadout);
    for (let i = 0; i < SLOT_COUNT; i++) reserve += scratchLoadout.slots[i]!.ammoReserve;

    this.raid.dropKit(
      conn,
      Position.x[eid]!,
      Position.y[eid]!,
      Position.z[eid]!,
      reserve,
      conn.healthPacks,
    );
    conn.healthPacks = 0;
    conn.healTicks = 0;
  }

  /**
   * A fresh raid in the same room.
   *
   * M3 is session-local, so there is no menu to return to: twenty seconds after
   * the clock runs out everybody is re-inserted with a new loadout, new vaults
   * and a new fourth door. It is the same path a map change takes, minus the
   * geometry swap, which is the point — a re-insertion is a re-insertion.
   */
  private restartRaid(): void {
    this.nextSpawnIndex = 0;
    this.raid.begin(this.world.tick);
    for (const client of this.clients.values()) {
      if (!client.authed) continue;
      client.resetRaid();
      this.respawnClient(client.eid);
    }
  }

  private onDeath(
    killerEid: number,
    victimEid: number,
    cfg: WeaponConfig,
    zone: number,
    tick: number,
  ): void {
    for (const c of this.clients.values()) {
      if (!c.authed) continue;
      const w = c.events.begin();
      writeKill(w, {
        killer: killerEid,
        victim: victimEid,
        weaponId: cfg.id,
        flags: zone === HITZONE.Head ? HIT_FLAG.Headshot : 0,
      });
      c.events.commit(EventId.KILL);
    }

    if (hasComponent(this.world, DroneTag, victimEid)) {
      // Leave the corpse entity in place for a tick so the KILL event and the
      // zeroed health arrive together, then let the respawn sweep remove it.
      if (this.droneRespawnAt === 0) this.droneRespawnAt = tick + DRONE_RESPAWN_TICKS;
      return;
    }

    // Credit the kill, for the result screen. Not self-inflicted: a frag you
    // cooked too long is not a kill, it is an anecdote.
    if (killerEid !== victimEid) {
      const killer = this.connOf(killerEid);
      if (killer !== null) killer.kills++;
    }

    // The flag and the respawn timer are `syncDeathState`'s job — it derives
    // both from health, so every route to zero produces the same death.
    this.syncDeathState(victimEid, tick);
  }

  /**
   * Respawns.
   *
   * M1 only. An extraction shooter does not respawn you — M3 replaces this with
   * dropping your kit and returning you to the menu. It exists now because
   * tuning a gun means dying to it several hundred times.
   */
  private stepRespawns(tick: number): void {
    for (const [eid, at] of this.respawnAt) {
      if (tick < at) continue;
      this.respawnAt.delete(eid);
      const spawn = this.map.spawns[this.nextSpawnIndex % this.map.spawns.length]!;
      this.nextSpawnIndex++;
      Position.x[eid] = spawn.x;
      Position.y[eid] = spawn.y;
      Position.z[eid] = spawn.z;
      Rotation.yaw[eid] = spawn.yaw;
      Rotation.pitch[eid] = 0;
      Velocity.x[eid] = 0;
      Velocity.y[eid] = 0;
      Velocity.z[eid] = 0;
      MoveState.flags[eid] = 0;
      Health.current[eid] = Health.max[eid]!;
      this.syncDeathState(eid, tick);
      // A fresh life is a fresh loadout. Both weapons come back with a full
      // reserve, so leaving the packs would make dying the cheapest way to get
      // ammunition without spending the packs you were carrying.
      const conn = this.connOf(eid);
      if (conn !== null) {
        this.equipLoadoutFor(conn);
        conn.healthPacks = 0;
        conn.healTicks = 0;
        conn.healLastUse = 0;
      }
      this.physics?.setPlayerPosition(eid, spawn.x, spawn.y, spawn.z, false);
    }

    if (this.droneRespawnAt !== 0 && tick >= this.droneRespawnAt) {
      this.droneRespawnAt = 0;
      for (let i = this.droneEids.length - 1; i >= 0; i--) {
        const eid = this.droneEids[i]!;
        if (this.isAlive(eid)) continue;
        this.droneEids.splice(i, 1);
        this.history.release(eid);
        removeDroneRuntime(eid);
        this.droneConfigs.delete(eid);
        removeEntity(this.world, eid);
      }
      while (this.droneEids.length < this.droneTarget) this.spawnOneDrone();
    } else if (this.droneRespawnAt === 0) {
      // A drone can also die while another respawn is already scheduled; make
      // sure the timer is always armed if anything is dead.
      for (let i = 0; i < this.droneEids.length; i++) {
        if (!this.isAlive(this.droneEids[i]!)) {
          this.droneRespawnAt = tick + DRONE_RESPAWN_TICKS;
          break;
        }
      }
    }
  }

  // --- events ---------------------------------------------------------------

  private connOf(eid: number): ClientConn | null {
    for (const c of this.clients.values()) {
      if (c.authed && c.eid === eid) return c;
    }
    return null;
  }

  private broadcastShotFired(p: PendingShot, _tick: number, except: ClientConn | null): void {
    for (const c of this.clients.values()) {
      if (!c.authed || c === except) continue;
      const w = c.events.begin();
      writeShotFired(w, {
        shooter: p.shooterEid,
        weaponId: p.cfg.id,
        shotIndex: p.shot.shotIndex,
        x: p.shot.originX,
        y: p.shot.originY,
        z: p.shot.originZ,
        dirX: p.shot.dirX,
        dirY: p.shot.dirY,
        dirZ: p.shot.dirZ,
        subtick: p.shot.subtick,
      });
      c.events.commit(EventId.SHOT_FIRED);
    }
  }

  /**
   * The shooter is excluded here too, and for the same reason: it predicts its
   * own impact against the static world the instant it fires. The one thing it
   * cannot predict is whether it hit a PLAYER — that needs the rewind — and
   * that is exactly what HIT_CONFIRM is for.
   */
  private broadcastImpact(
    res: typeof resolution,
    except: ClientConn | null,
    flags: number,
  ): void {
    for (const c of this.clients.values()) {
      if (!c.authed || c === except) continue;
      const w = c.events.begin();
      writeImpact(w, {
        x: res.ix,
        y: res.iy,
        z: res.iz,
        nx: res.nx,
        ny: res.ny,
        nz: res.nz,
        material: res.material === IMPACT_MATERIAL.Flesh ? IMPACT_MATERIAL.Flesh : res.material,
        flags,
      });
      c.events.commit(EventId.IMPACT);
    }
  }

  /**
   * What kind of arrival this weapon makes. See `IMPACT_FLAG`.
   *
   * On the weapon rather than on the material, deliberately: concrete does not
   * decide whether it was chipped or cut, the thing that hit it does.
   */
  private static impactFlagsFor(cfg: WeaponConfig): number {
    return cfg.fireMode === FireMode.Beam ? IMPACT_FLAG.Burn : 0;
  }

  private broadcastReload(eid: number, phase: number): void {
    for (const c of this.clients.values()) {
      if (!c.authed) continue;
      const w = c.events.begin();
      writeReload(w, { entity: eid, phase });
      c.events.commit(EventId.RELOAD);
    }
  }

  private sendEventBatches(tick: number): void {
    for (const c of this.clients.values()) {
      if (!c.authed) continue;
      const w = c.eventWriter.reset();
      if (!c.events.writeBatch(w, tick)) continue;
      const bytes = w.slice();
      c.send(bytes);
      c.packetsOut++;
      c.bytesOut += bytes.length;
    }
  }

  // --- physics props (unchanged from M0) ------------------------------------

  /**
   * Is this crate solid right now? Replicated as `PROP_STATE.Solid` so the
   * client collides against exactly the same set — see that constant for why.
   */
  isPropSolid(eid: number): boolean {
    const physics = this.physics;
    if (physics === null) return false;
    if (!physics.isSleeping(eid)) return false;

    // A crate that settled around a player must not become a wall they are
    // stuck inside. It goes solid again as soon as they step clear.
    //
    // The bounds here MUST be the same oriented ones `rebuildPropBounds` uses.
    // Testing against the un-rotated half-extent lets a tilted crate be called
    // solid while its real box overlaps the player, and depenetration then
    // shoves them out of it.
    const cx = Position.x[eid]!;
    const cy = Position.y[eid]!;
    const cz = Position.z[eid]!;
    orientedCubeExtents(
      PROP_HALF,
      Orientation.x[eid]!,
      Orientation.y[eid]!,
      Orientation.z[eid]!,
      Orientation.w[eid]!,
      propExtents,
    );
    for (const client of this.clients.values()) {
      if (!client.authed) continue;
      const e = client.eid;
      const hull = hullFor(MoveState.flags[e]!);
      if (
        Math.abs(Position.x[e]! - cx) < hull.radius + propExtents.x &&
        Math.abs(Position.z[e]! - cz) < hull.radius + propExtents.z &&
        Position.y[e]! < cy + propExtents.y &&
        Position.y[e]! + hull.height > cy - propExtents.y
      ) {
        return false;
      }
    }
    return true;
  }

  private rebuildPropBounds(): void {
    this.propCollision.clear();
    this.propCollisionAll.clear();
    if (this.physics === null) return;
    for (let i = 0; i < this.propEids.length; i++) {
      const eid = this.propEids[i]!;
      const x = Position.x[eid]!;
      const y = Position.y[eid]!;
      const z = Position.z[eid]!;
      const ox = Orientation.x[eid]!;
      const oy = Orientation.y[eid]!;
      const oz = Orientation.z[eid]!;
      const ow = Orientation.w[eid]!;
      // Every crate is shootable. Only the settled ones are walkable.
      this.propCollisionAll.addOrientedCube(eid, x, y, z, PROP_HALF, ox, oy, oz, ow);
      if (!this.isPropSolid(eid)) continue;
      this.propCollision.addOrientedCube(eid, x, y, z, PROP_HALF, ox, oy, oz, ow);
    }
  }

  /**
   * Turn "the player was blocked by a crate" into "the crate gets shoved".
   *
   * Without this, making crates solid would make them immovable walls: the
   * movement solver stops the player dead at the crate's face, so the kinematic
   * body has no velocity left to push with, and the crate never moves. Reading
   * the blocked velocity out of the contact and feeding it back as an impulse
   * is what closes the loop — you lean on a crate and it slides away, then you
   * follow it.
   *
   * Only roughly-horizontal contacts push. A contact with a steep upward normal
   * is the player *standing on* the crate, and shoving that downwards would
   * jitter it into the floor.
   */
  private pushContactedProps(move: MoveResult): void {
    const physics = this.physics;
    if (physics === null) return;
    for (let i = 0; i < move.contactCount; i++) {
      const c = move.contacts[i]!;
      if (c.id === 0) continue; // world geometry: immovable, by definition
      if (c.ny > PROP.maxPushNormalY) continue; // standing on it, not into it
      if (c.impactSpeed <= 0.05) continue;

      // The normal points out of the crate towards the player, so push along −n,
      // up to the speed the player is actually moving at.
      const target = Math.min(c.impactSpeed, PROP.maxPushSpeed);
      physics.pushTowardsSpeed(
        c.id,
        -c.nx,
        -c.ny,
        -c.nz,
        target,
        PROP.pushResponse,
        // Land it at the player's chest height on the crate's face, so leaning
        // on a tall stack topples it instead of sliding the whole tower.
        c.x - c.nx * MOVE.hullRadius,
        Math.min(c.y + MOVE.hullHeight * 0.55, Position.y[c.id]! + PROP_HALF),
        c.z - c.nz * MOVE.hullRadius,
      );
    }
  }

  /**
   * Keep shoving the crate the player is currently leaning on.
   *
   * Once a crate yields (see PROP.yieldTicks) the movement step passes straight
   * through it, so there are no more contacts to drive the push from. Without
   * this the crate would get exactly one nudge and then coast to a stop while
   * the player walked through where it used to be. Driving it from the player's
   * own velocity instead is also what makes a pushed crate keep pace rather
   * than being launched.
   */
  private pushYieldedProp(s: CharacterState): void {
    const physics = this.physics;
    if (physics === null) return;
    if (s.yieldPropEid === 0 || s.yieldTicks === 0) return;

    const speed = Math.sqrt(s.vx * s.vx + s.vz * s.vz);
    if (speed < PROP.minPushSpeed) return;
    const dx = s.vx / speed;
    const dz = s.vz / speed;

    const eid = s.yieldPropEid;
    physics.pushTowardsSpeed(
      eid,
      dx,
      0,
      dz,
      Math.min(speed, PROP.maxPushSpeed),
      PROP.pushResponse,
      // At chest height on the near face, so a stack topples rather than
      // sliding as one block.
      Position.x[eid]! - dx * PROP_HALF,
      Math.min(s.y + MOVE.hullHeight * 0.55, Position.y[eid]! + PROP_HALF),
      Position.z[eid]! - dz * PROP_HALF,
    );
  }

  /**
   * Rapier is authoritative only for the duration of its step; afterwards the
   * transforms come straight back into ECS `Position` and `Orientation`, which
   * remain the source of truth. Two systems holding transforms is how this
   * architecture rots (docs/architecture.md §3).
   */
  private writeBackProps(): void {
    const physics = this.physics;
    if (physics === null) return;
    for (let i = 0; i < this.propEids.length; i++) {
      const eid = this.propEids[i]!;
      const prop = physics.props.get(eid);
      if (prop === undefined) continue;
      // A sleeping body has not moved. Skipping it keeps its quantised state
      // byte-identical, so the delta mask comes out empty and it costs nothing.
      if (prop.body.isSleeping()) continue;
      const t = prop.body.translation();
      const r = prop.body.rotation();
      Position.x[eid] = t.x;
      Position.y[eid] = t.y;
      Position.z[eid] = t.z;
      Orientation.x[eid] = r.x;
      Orientation.y[eid] = r.y;
      Orientation.z[eid] = r.z;
      Orientation.w[eid] = r.w;
    }
  }
}
