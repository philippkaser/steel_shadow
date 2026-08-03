/**
 * Match lifecycle and the authoritative world.
 *
 * One Room is one raid. It holds no durable state and never touches a database:
 * it receives a match config, runs, and reports a result. That is what makes the
 * raid server disposable.
 */

import {
  ARCHETYPE,
  GREYBOX_M0,
  GREYBOX_M0_WORLD,
  Health,
  MAX_PLAYERS,
  MOVE,
  MoveState,
  NetworkId,
  Orientation,
  Owner,
  PlayerTag,
  Position,
  PropTag,
  Replicated,
  Rotation,
  TICK_HZ,
  Team,
  Velocity,
  WeaponSlot,
  BUTTON,
  PROP,
  Rng,
  STATE,
  CompositeWorld,
  DynamicBoxWorld,
  createCharacterState,
  createGameWorld,
  dcos,
  dsin,
  dequantizeMoveAxis,
  dequantizePitch,
  dequantizeYaw,
  hullFor,
  orientedCubeExtents,
  readCharacter,
  stepCharacter,
  writeCharacter,
  type CharacterState,
  type Command,
  type GameWorld,
  type MoveResult,
} from "@steel/shared";
import { addComponent, addEntity, hasComponent, removeEntity } from "bitecs";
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

const propExtents = { x: 0, y: 0, z: 0 };
const scratchChar = createCharacterState();
const scratchCmd: Command = { tick: 0, buttons: 0, moveX: 0, moveY: 0, yaw: 0, pitch: 0 };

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
    Health.current[eid] = 100;
    Health.max[eid] = 100;
    Team.id[eid] = conn.id % 2;
    Owner.clientId[eid] = conn.id;
    NetworkId.id[eid] = eid;
    Replicated.mask[eid] = 0xff;
    Replicated.priority[eid] = 1;
    // M0 has no weapons. These carry real values so the local block's ammo
    // fields are exercised end to end rather than fabricated at send time.
    WeaponSlot.configId[eid] = 0;
    WeaponSlot.ammoMag[eid] = 30;
    WeaponSlot.ammoReserve[eid] = 90;

    conn.eid = eid;
    conn.name = name;
    conn.team = Team.id[eid]!;
    conn.authed = true;
    this.clients.set(conn.id, conn);

    this.physics?.addPlayer(eid, spawn.x, spawn.y, spawn.z);
  }

  removeClient(clientId: number): void {
    const conn = this.clients.get(clientId);
    if (conn === undefined) return;
    if (conn.eid !== 0) {
      this.physics?.removePlayer(conn.eid);
      removeEntity(this.world, conn.eid);
    }
    this.clients.delete(clientId);
  }

  archetypeOf(eid: number): number {
    if (hasComponent(this.world, PropTag, eid)) return ARCHETYPE.Prop;
    // M3 adds drones, loot and zones here.
    return ARCHETYPE.Player;
  }

  /**
   * One authoritative tick. Order matches architecture.md §3; the steps that
   * belong to later milestones (rewind, hitscan, AI, raid rules) are absent
   * rather than stubbed, so the order stays honest.
   */
  tick(): void {
    const t0 = performance.now();
    this.world.tick++;

    // Prop bounds first: movement this tick resolves against where the crates
    // ended up last tick, which is exactly the state the client was sent.
    this.rebuildPropBounds();

    for (const client of this.clients.values()) {
      if (!client.authed) continue;
      client.advance();

      // Hold: no command for this tick, and the client is still healthy. Do not
      // advance them at all — one command is one step, or prediction breaks.
      // See the comment on ClientConn.advance().
      if (client.stepKind === StepKind.Hold) continue;

      readCharacter(client.eid, scratchChar);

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
        } else {
          scratchCmd.tick = cmd.tick;
          scratchCmd.buttons = cmd.buttons;
          scratchCmd.moveX = dequantizeMoveAxis(cmd.qMoveX);
          scratchCmd.moveY = dequantizeMoveAxis(cmd.qMoveY);
          scratchCmd.yaw = dequantizeYaw(cmd.qYaw);
          scratchCmd.pitch = dequantizePitch(cmd.qPitch);
        }

        const move = stepCharacter(scratchChar, scratchCmd, this.collision);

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

      writeCharacter(this.world, client.eid, scratchChar);

      this.physics?.setPlayerPosition(
        client.eid,
        scratchChar.x,
        scratchChar.y,
        scratchChar.z,
        (scratchChar.flags & STATE.Crouched) !== 0,
      );
    }

    if (this.physics !== null) {
      this.physics.step();
      this.writeBackProps();
    }

    buildAndSendSnapshots(this);

    this.lastTickMs = performance.now() - t0;
    if (this.lastTickMs > this.peakTickMs) this.peakTickMs = this.lastTickMs;
  }

  /**
   * Refresh the prop bounds the movement solver collides against.
   *
   * This is what makes crates solid to the player. The client builds the same
   * set from the newest snapshot it holds, so for a prop at rest — which is
   * almost always — the two sides resolve against an identical box and
   * prediction stays exact.
   */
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
