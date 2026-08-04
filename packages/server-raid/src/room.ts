/**
 * Match lifecycle and the authoritative world.
 *
 * One Room is one raid. It holds no durable state and never touches a database:
 * it receives a match config, runs, and reports a result. That is what makes the
 * raid server disposable.
 */

import {
  ARCHETYPE,
  AIState,
  DroneTag,
  EventId,
  GREYBOX_M0,
  GREYBOX_M0_WORLD,
  HIT_FLAG,
  HITZONE,
  Health,
  IMPACT_MATERIAL,
  M1_DRONE,
  M1_WEAPON,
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
  Team,
  Velocity,
  WeaponSlot,
  BUTTON,
  PROP,
  Rng,
  CompositeWorld,
  DynamicBoxWorld,
  applyWeaponFlags,
  createCharacterState,
  createFiredShot,
  createGameWorld,
  createWeaponState,
  createWeaponStepResult,
  equipWeapon,
  dcos,
  dsin,
  dequantizeMoveAxis,
  dequantizePitch,
  dequantizeYaw,
  eyeHeight,
  hash32,
  hullFor,
  orientedCubeExtents,
  playerHeightScale,
  readCharacter,
  readWeapon,
  stepCharacter,
  stepWeapon,
  writeCharacter,
  writeImpact,
  writeKill,
  writeReload,
  writeShotFired,
  writeWeapon,
  type CharacterState,
  type Command,
  type FiredShot,
  type GameWorld,
  type MoveResult,
  type WeaponConfig,
  type WeaponState,
} from "@steel/shared";
import { addComponent, addEntity, hasComponent, removeEntity } from "bitecs";
import {
  DroneBehaviour,
  removeDroneRuntime,
  spawnDroneRuntime,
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
import { ClientConn, StepKind } from "./net/client.ts";
import type { PhysicsWorld } from "./physics.ts";
import { buildAndSendSnapshots } from "./net/snapshot.ts";

/** Brief: 12-minute raid timer. Not enforced until M3; the clock runs from M0. */
export const RAID_DURATION_TICKS = 12 * 60 * TICK_HZ;

/** Half-extent of a sandbox crate. Shared, because the client collides too. */
const PROP_HALF = PROP.half;
/** How hard the interact key shoves a prop, and how far it reaches. */
const SHOVE_IMPULSE = 26;
const SHOVE_RANGE = 3.2;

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

const propExtents = { x: 0, y: 0, z: 0 };
const scratchChar = createCharacterState();
const scratchWeapon = createWeaponState();
const scratchCmd: Command = {
  tick: 0,
  buttons: 0,
  moveX: 0,
  moveY: 0,
  yaw: 0,
  pitch: 0,
  subtick: 0,
};
const weaponResult = createWeaponStepResult();
const scratchEquip = createWeaponState();
const shotBuffer: FiredShot[] = Array.from({ length: MAX_SHOTS_PER_ENTITY_TICK }, createFiredShot);
const droneShotBuffer: FiredShot[] = [createFiredShot()];
const resolution = createShotResolution();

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
}

export class Room {
  readonly world: GameWorld;
  readonly map = GREYBOX_M0;
  /** Static map geometry. */
  readonly staticCollision = GREYBOX_M0_WORLD;
  /**
   * Bounds of the crates that are currently RESTING — the only ones the player
   * collides against. See `PROP_STATE` in shared/sim/constants.ts for why a
   * moving crate is deliberately not solid.
   */
  readonly propCollision = new DynamicBoxWorld();
  /**
   * What the player's movement step actually collides against: the map plus the
   * crates. The client builds the same composite from replicated prop state, so
   * prediction and authority resolve against the same shapes.
   */
  readonly collision: CompositeWorld;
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
  private droneRespawnAt = 0;
  private droneTarget = 0;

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

  constructor(
    readonly seed: number,
    readonly physics: PhysicsWorld | null = null,
  ) {
    this.world = createGameWorld(seed);
    this.collision = new CompositeWorld(this.staticCollision, this.propCollision);
    this.raidEndTick = RAID_DURATION_TICKS;
    // Reserve entity 0. `Owner.clientId === 0` means server-owned and
    // `conn.eid === 0` means unassigned, so id 0 has to be a sentinel and not
    // also a real player — bitECS would otherwise hand it to the first joiner.
    addEntity(this.world);

    if (this.physics !== null) {
      this.physics.addStaticGeometry(this.map.boxes);
    }
  }

  /**
   * Drop a grid of crates into the room so the physics can actually be poked at.
   * Seeded, because nothing in a raid may depend on `Math.random`.
   */
  spawnProps(count: number): void {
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

      // Stacked in loose columns near the middle, so they start settling on
      // each other rather than in a flat carpet.
      const column = i % 8;
      const layer = Math.floor(i / 8);
      const x = -6 + (column % 4) * 3 + rng.range(-0.25, 0.25);
      const z = -3 + Math.floor(column / 4) * 6 + rng.range(-0.25, 0.25);
      const y = PROP_HALF + 0.05 + layer * (PROP_HALF * 2 + 0.06);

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

  /** Keep `count` drones alive in the room. M1's target practice. */
  spawnDrones(count: number): void {
    this.droneTarget = count;
    while (this.droneEids.length < count) this.spawnOneDrone();
  }

  private spawnOneDrone(): void {
    const cfg = M1_DRONE;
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
    const rng = new Rng(seed);
    Position.x[eid] = rng.range(-15, 15);
    Position.y[eid] = cfg.hoverHeight;
    Position.z[eid] = rng.range(-10, 10);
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

    spawnDroneRuntime(eid, cfg, seed, { minX: -17, maxX: 17, minZ: -11, maxZ: 11 });
    this.history.track(eid);
    this.droneEids.push(eid);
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
    this.equipM1Weapon(eid, conn.weaponSeed);

    conn.eid = eid;
    conn.name = name;
    conn.team = Team.id[eid]!;
    conn.authed = true;
    this.clients.set(conn.id, conn);

    this.history.track(eid);
    this.physics?.addPlayer(eid, spawn.x, spawn.y, spawn.z);
  }

  private equipM1Weapon(eid: number, seed: number): void {
    // `equipWeapon` is shared with the client's prediction, and it has to be:
    // when the two sides built this state separately they disagreed about the
    // starting fire credit, which put every firing player in a permanent
    // correction loop. See the comment on `equipWeapon`.
    writeWeapon(eid, equipWeapon(scratchEquip, M1_WEAPON, seed));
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
    if (hasComponent(this.world, PropTag, eid)) return ARCHETYPE.Prop;
    if (hasComponent(this.world, DroneTag, eid)) return ARCHETYPE.Drone;
    // M3 adds loot and zones here.
    return ARCHETYPE.Player;
  }

  /** Weapon config an entity is holding, or undefined if it holds none. */
  weaponConfigOf(eid: number): WeaponConfig | undefined {
    return WeaponSlot.configId[eid] === M1_WEAPON.id ? M1_WEAPON : undefined;
  }

  isAlive(eid: number): boolean {
    return Health.current[eid]! > 0;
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
      // A dead player is NOT skipped. `advance()` has already consumed and
      // acked their command, so skipping the step would report progress the sim
      // never made — the exact "one command is one step" violation the whole
      // architecture is built to avoid. `stepCharacter` reads STATE.Downed and
      // does almost nothing; the client, which receives that flag, predicts the
      // same nothing.

      readCharacter(client.eid, scratchChar);
      readWeapon(client.eid, scratchWeapon);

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
        if (client.stepKind === StepKind.Apply) this.stepClientWeapon(client, tick);

        if (this.physics !== null) {
          this.pushContactedProps(move);
          this.pushYieldedProp(scratchChar);
          // Edge-triggered, so holding the key does not fire an impulse a tick.
          const pressed = (scratchCmd.buttons & (1 << BUTTON.Interact)) !== 0;
          const wasPressed = (client.lastButtons & (1 << BUTTON.Interact)) !== 0;
          if (pressed && !wasPressed) this.shove(scratchChar);
          client.lastButtons = scratchCmd.buttons;
        }
      }

      applyWeaponFlags(scratchChar, scratchWeapon, tick);
      writeCharacter(this.world, client.eid, scratchChar);
      writeWeapon(client.eid, scratchWeapon);

      this.physics?.setPlayerPosition(
        client.eid,
        scratchChar.x,
        scratchChar.y,
        scratchChar.z,
        (scratchChar.flags & STATE.Crouched) !== 0,
      );
    }

    this.stepDrones(tick);
    this.recordHistory(tick);
    this.resolvePendingShots(tick);
    this.stepRespawns(tick);

    if (this.physics !== null) {
      this.physics.step();
      this.writeBackProps();
    }

    buildAndSendSnapshots(this);
    this.sendEventBatches(tick);

    this.lastTickMs = performance.now() - t0;
    if (this.lastTickMs > this.peakTickMs) this.peakTickMs = this.lastTickMs;
  }

  /** Run one client's weapon for the command currently in `scratchCmd`. */
  private stepClientWeapon(client: ClientConn, tick: number): void {
    const cfg = this.weaponConfigOf(client.eid);
    if (cfg === undefined) return;

    stepWeapon(
      scratchWeapon,
      scratchCmd,
      cfg,
      scratchChar,
      eyeHeight(scratchChar.flags),
      tick,
      shotBuffer,
      weaponResult,
    );

    if (weaponResult.reloadPhase >= 0) {
      this.broadcastReload(client.eid, weaponResult.reloadPhase);
    }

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
      });
    }
  }

  private stepDrones(tick: number): void {
    if (this.droneEids.length === 0) return;

    this.droneTargets.length = 0;
    for (const client of this.clients.values()) {
      if (!client.authed || client.eid === 0) continue;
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
      const cfgEnemy = M1_DRONE;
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
      if (!client.authed || client.eid === 0) continue;
      const eid = client.eid;
      const alive = this.isAlive(eid);
      const slot = this.history.track(eid);
      if (alive && slot >= 0) {
        this.history.record(
          eid,
          M1_WEAPON.hitbox,
          Position.x[eid]!,
          Position.y[eid]!,
          Position.z[eid]!,
          playerHeightScale(MoveState.flags[eid]!),
        );
      }
      this.targets.push({ eid, slot, hitbox: M1_WEAPON.hitbox, alive });
    }

    for (let i = 0; i < this.droneEids.length; i++) {
      const eid = this.droneEids[i]!;
      const alive = this.isAlive(eid);
      const slot = this.history.track(eid);
      if (alive && slot >= 0) {
        this.history.record(
          eid,
          M1_DRONE.hitbox,
          Position.x[eid]!,
          Position.y[eid]!,
          Position.z[eid]!,
          1,
        );
      }
      this.targets.push({ eid, slot, hitbox: M1_DRONE.hitbox, alive });
    }
  }

  private resolvePendingShots(tick: number): void {
    for (let i = 0; i < this.pendingShots.length; i++) {
      const p = this.pendingShots[i]!;
      const shooter =
        p.shooterClientId === 0 ? null : (this.clients.get(p.shooterClientId) ?? null);

      resolveShot(
        this.history,
        this.collision,
        p.shooterEid,
        p.cfg,
        p.shot,
        tick,
        p.rewindMs,
        this.targets,
        resolution,
      );
      this.shotsResolved++;

      // Everyone but the shooter needs the muzzle event; the shooter already
      // played it locally the moment they pulled the trigger. Sending it back
      // would be a second flash one round trip late.
      this.broadcastShotFired(p, tick, shooter);

      const damage = p.flatDamage > 0 ? p.flatDamage : resolution.damage;

      if (resolution.hitEid === 0) {
        this.broadcastImpact(resolution, shooter);
        continue;
      }

      const victimEid = resolution.hitEid;
      const outcome = applyDamage(victimEid, damage, tick);
      if (outcome.applied === 0) continue;
      this.hitsRegistered++;

      const isAi = hasComponent(this.world, DroneTag, victimEid);
      if (shooter !== null) {
        sendHitConfirm(shooter, resolution, outcome, isAi);
      }
      this.broadcastImpact(resolution, shooter);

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
      if (!this.respawnAt.has(eid)) this.respawnAt.set(eid, tick + RESPAWN_TICKS);
    } else {
      MoveState.flags[eid] = MoveState.flags[eid]! & ~STATE.Downed;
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
      this.equipM1Weapon(eid, WeaponSlot.seed[eid]!);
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
  private broadcastImpact(res: typeof resolution, except: ClientConn | null): void {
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
        flags: 0,
      });
      c.events.commit(EventId.IMPACT);
    }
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
    if (this.physics === null) return;
    for (let i = 0; i < this.propEids.length; i++) {
      const eid = this.propEids[i]!;
      if (!this.isPropSolid(eid)) continue;
      this.propCollision.addOrientedCube(
        eid,
        Position.x[eid]!,
        Position.y[eid]!,
        Position.z[eid]!,
        PROP_HALF,
        Orientation.x[eid]!,
        Orientation.y[eid]!,
        Orientation.z[eid]!,
        Orientation.w[eid]!,
      );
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

  /** Shove the nearest prop the player is looking at. The sandbox's poke stick. */
  private shove(from: { x: number; y: number; z: number; yaw: number; pitch: number }): void {
    const physics = this.physics;
    if (physics === null) return;

    const cp = dcos(from.pitch);
    const dirX = -dsin(from.yaw) * cp;
    const dirY = dsin(from.pitch);
    const dirZ = -dcos(from.yaw) * cp;

    const eyeY = from.y + MOVE.hullHeight * MOVE.eyeHeightFrac;
    let bestEid = -1;
    let bestScore = 0.55; // require it to be roughly in front, not merely near

    for (let i = 0; i < this.propEids.length; i++) {
      const eid = this.propEids[i]!;
      const dx = Position.x[eid]! - from.x;
      const dy = Position.y[eid]! - eyeY;
      const dz = Position.z[eid]! - from.z;
      const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (dist > SHOVE_RANGE || dist < 1e-4) continue;
      const dot = (dx * dirX + dy * dirY + dz * dirZ) / dist;
      if (dot > bestScore) {
        bestScore = dot;
        bestEid = eid;
      }
    }

    if (bestEid === -1) return;

    // Land the impulse on the near face at roughly where the player is looking,
    // not at the centre of mass. A centre hit only ever slides the crate; an
    // off-centre one tips it over, which is what makes the sandbox worth poking.
    const cx = Position.x[bestEid]!;
    const cy = Position.y[bestEid]!;
    const cz = Position.z[bestEid]!;
    const hitX = cx - dirX * PROP_HALF;
    const hitY = Math.max(cy - PROP_HALF, Math.min(cy + PROP_HALF, eyeY - 0.35));
    const hitZ = cz - dirZ * PROP_HALF;

    physics.applyImpulseAtPoint(
      bestEid,
      dirX * SHOVE_IMPULSE,
      (dirY + 0.35) * SHOVE_IMPULSE,
      dirZ * SHOVE_IMPULSE,
      hitX,
      hitY,
      hitZ,
    );
  }
}
