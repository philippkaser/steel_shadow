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
  MoveState,
  NetworkId,
  Owner,
  PlayerTag,
  Position,
  Replicated,
  Rotation,
  TICK_HZ,
  Team,
  Velocity,
  WeaponSlot,
  createCharacterState,
  createGameWorld,
  dequantizeMoveAxis,
  dequantizePitch,
  dequantizeYaw,
  readCharacter,
  stepCharacter,
  writeCharacter,
  type Command,
  type GameWorld,
} from "@steel/shared";
import { addComponent, addEntity, removeEntity } from "bitecs";
import { ClientConn } from "./net/client.ts";
import { buildAndSendSnapshots } from "./net/snapshot.ts";

/** Brief: 12-minute raid timer. Not enforced until M3; the clock runs from M0. */
export const RAID_DURATION_TICKS = 12 * 60 * TICK_HZ;

const scratchChar = createCharacterState();
const scratchCmd: Command = { tick: 0, buttons: 0, moveX: 0, moveY: 0, yaw: 0, pitch: 0 };

export class Room {
  readonly world: GameWorld;
  readonly map = GREYBOX_M0;
  readonly collision = GREYBOX_M0_WORLD;
  readonly clients = new Map<number, ClientConn>();
  readonly raidEndTick: number;

  /** Rolling tick-cost measurement against the ≤5ms budget at 8 players. */
  lastTickMs = 0;
  peakTickMs = 0;

  private nextSpawnIndex = 0;

  constructor(readonly seed: number) {
    this.world = createGameWorld(seed);
    this.raidEndTick = RAID_DURATION_TICKS;
    // Reserve entity 0. `Owner.clientId === 0` means server-owned and
    // `conn.eid === 0` means unassigned, so id 0 has to be a sentinel and not
    // also a real player — bitECS would otherwise hand it to the first joiner.
    addEntity(this.world);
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
  }

  removeClient(clientId: number): void {
    const conn = this.clients.get(clientId);
    if (conn === undefined) return;
    if (conn.eid !== 0) removeEntity(this.world, conn.eid);
    this.clients.delete(clientId);
  }

  archetypeOf(_eid: number): number {
    // M0 replicates players only. M3 adds drones, loot and zones here.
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

    for (const client of this.clients.values()) {
      if (!client.authed) continue;
      const cmd = client.nextCommand();

      if (cmd === null) {
        // No command has ever arrived — the player just joined, or their
        // connection is dead. They are still in the world, so they still get
        // simulated: gravity, collision and settling do not wait for input.
        // Their look direction is held where it is rather than snapped to 0.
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

      readCharacter(client.eid, scratchChar);
      stepCharacter(scratchChar, scratchCmd, this.collision);
      writeCharacter(this.world, client.eid, scratchChar);
    }

    buildAndSendSnapshots(this);

    this.lastTickMs = performance.now() - t0;
    if (this.lastTickMs > this.peakTickMs) this.peakTickMs = this.lastTickMs;
  }
}
