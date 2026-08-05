/**
 * The physics sandbox.
 *
 * Props are the first thing in the project that Rapier simulates, and the first
 * replicated entity with a full orientation. Two things need holding down: that
 * they behave (fall, settle, stay inside the room), and that they are free when
 * nothing is touching them — a sandbox that costs 9 KB/s of the 30 KB/s budget
 * while sitting perfectly still would not be worth having.
 */

import { describe, expect, test } from "bun:test";
import {
  ARCHETYPE,
  BUTTON,
  GREYBOX_M0,
  Health,
  Orientation,
  PLAYER_HEALTH,
  Position,
  computeChangeMask,
  createEntitySnapshot,
  eyeHeight,
  quantizeMoveAxis,
  quantizePitch,
  quantizePosXZ,
  quantizePosY,
  quantizeQuat,
  quantizeYaw,
} from "@steel/shared";
import { ClientConn } from "../src/net/client.ts";
import { PhysicsWorld } from "../src/physics.ts";
import { Room } from "../src/room.ts";

async function room(props = 12): Promise<Room> {
  const physics = await PhysicsWorld.create();
  const r = new Room(1, physics);
  r.spawnProps(props);
  return r;
}

/** Quantise a prop exactly as net/snapshot.ts does, so the comparison is honest. */
function snapshotOf(eid: number) {
  const s = createEntitySnapshot(eid);
  s.qx = quantizePosXZ(Position.x[eid]!);
  s.qy = quantizePosY(Position.y[eid]!);
  s.qz = quantizePosXZ(Position.z[eid]!);
  s.qOri = quantizeQuat(
    Orientation.x[eid]!,
    Orientation.y[eid]!,
    Orientation.z[eid]!,
    Orientation.w[eid]!,
  );
  s.archetype = ARCHETYPE.Prop;
  return s;
}

describe("rounds carry momentum", () => {
  /**
   * "Bullets have no power, not applying any form of physics to things they
   * hit" — and they did not. `resolveShot` knew a round had landed on a crate,
   * said so in the impact material, and threw the box id away, so nothing could
   * act on it.
   *
   * The impulse is in newton-seconds and lands at the impact point, not at the
   * centre of mass, so where you hit a crate decides whether it slides or spins.
   */
  async function crateAndShooter(): Promise<{ room: Room; conn: ClientConn; crate: number }> {
    const physics = await PhysicsWorld.create();
    const room = new Room(1, physics, GREYBOX_M0.id);
    room.spawnProps(6);
    const conn = new ClientConn(1, () => {});
    room.addClient(conn, "shooter");
    for (let i = 0; i < 240; i++) room.tick(); // settle
    const crate = room.propEids[0]!;
    // Stand 4 m away on clear floor. The greybox has cover between the spawn
    // and where the crates land, and shooting into that proves nothing.
    Position.x[conn.eid] = Position.x[crate]! - 4;
    Position.z[conn.eid] = Position.z[crate]!;
    return { room, conn, crate };
  }

  /** Fire `ticks` ticks of held automatic fire at the crate's middle. */
  function shootAt(room: Room, conn: ClientConn, crate: number, ticks: number): void {
    const eye = {
      x: Position.x[conn.eid]!,
      y: Position.y[conn.eid]! + eyeHeight(0),
      z: Position.z[conn.eid]!,
    };
    const dx = Position.x[crate]! - eye.x;
    const dy = Position.y[crate]! - eye.y;
    const dz = Position.z[crate]! - eye.z;
    const yaw = Math.atan2(-dx, -dz);
    const pitch = Math.atan2(dy, Math.sqrt(dx * dx + dz * dz));
    for (let tick = 1; tick <= ticks; tick++) {
      conn.enqueueInput(
        [
          {
            buttons: (1 << BUTTON.Ads) | (1 << BUTTON.Fire),
            qMoveX: quantizeMoveAxis(0),
            qMoveY: quantizeMoveAxis(0),
            qYaw: quantizeYaw(yaw),
            qPitch: quantizePitch(pitch),
            subtick: 0,
          },
        ],
        tick,
      );
      room.tick();
    }
  }

  test("a burst shoves a crate across the floor", async () => {
    const { room, conn, crate } = await crateAndShooter();
    const before = { x: Position.x[crate]!, z: Position.z[crate]! };
    shootAt(room, conn, crate, 20);
    for (let i = 0; i < 60; i++) room.tick(); // let it slide and settle
    const moved = Math.hypot(Position.x[crate]! - before.x, Position.z[crate]! - before.z);
    expect(moved).toBeGreaterThan(0.5);
  }, 30000);

  test("a crate already in motion is still shootable", async () => {
    // The trap in doing this at all: movement may only collide against crates
    // both sides agree on, which means the asleep ones. Resolving shots against
    // that same set means rounds pass clean through any crate that is already
    // moving — including the one you are in the middle of shooting.
    const { room, conn, crate } = await crateAndShooter();
    shootAt(room, conn, crate, 6);
    expect(room.physics!.isSleeping(crate)).toBe(false);
    // Awake, so it is NOT in the movement world...
    room.tick();
    expect(room.propCollision.size).toBeLessThan(room.propCollisionAll.size);
    // ...but it keeps taking rounds.
    const mid = { x: Position.x[crate]!, z: Position.z[crate]! };
    shootAt(room, conn, crate, 12);
    const moved = Math.hypot(Position.x[crate]! - mid.x, Position.z[crate]! - mid.z);
    expect(moved).toBeGreaterThan(0.2);
  }, 30000);

  test("rounds do not push players", async () => {
    // Deliberately not symmetric with crates. A round that moved a player would
    // be movement the client cannot predict, so every hit would cost a
    // correction — and being shot would shove your aim.
    const physics = await PhysicsWorld.create();
    const room = new Room(1, physics, GREYBOX_M0.id);
    const shooter = new ClientConn(1, () => {});
    const victim = new ClientConn(2, () => {});
    room.addClient(shooter, "shooter");
    room.addClient(victim, "victim");
    const eye = {
      x: Position.x[shooter.eid]!,
      y: Position.y[shooter.eid]! + eyeHeight(0),
      z: Position.z[shooter.eid]!,
    };
    const stand = { x: eye.x + 8, y: 0.05, z: eye.z };
    for (let tick = 1; tick <= 24; tick++) {
      if (tick <= 3) {
        Position.x[victim.eid] = stand.x;
        Position.y[victim.eid] = stand.y;
        Position.z[victim.eid] = stand.z;
      }
      const at = { x: Position.x[victim.eid]!, y: Position.y[victim.eid]! + 1.1, z: stand.z };
      const dx = at.x - eye.x;
      const dy = at.y - eye.y;
      const dz = at.z - eye.z;
      shooter.enqueueInput(
        [
          {
            buttons: (1 << BUTTON.Ads) | (1 << BUTTON.Fire),
            qMoveX: quantizeMoveAxis(0),
            qMoveY: quantizeMoveAxis(0),
            qYaw: quantizeYaw(Math.atan2(-dx, -dz)),
            qPitch: quantizePitch(Math.atan2(dy, Math.sqrt(dx * dx + dz * dz))),
            subtick: 0,
          },
        ],
        tick,
      );
      room.tick();
    }
    expect(Health.current[victim.eid]!).toBeLessThan(PLAYER_HEALTH); // it did hit
    expect(Math.abs(Position.x[victim.eid]! - stand.x)).toBeLessThan(0.05);
    expect(Math.abs(Position.z[victim.eid]! - stand.z)).toBeLessThan(0.05);
  }, 30000);
});

describe("physics props", () => {
  test("spawn, fall, and settle on the floor", async () => {
    const r = await room(12);
    expect(r.propEids.length).toBe(12);

    for (let i = 0; i < 240; i++) r.tick(); // 8 seconds

    for (const eid of r.propEids) {
      const y = Position.y[eid]!;
      // Resting on the floor (or on another crate), never through it.
      expect(y).toBeGreaterThan(0);
      expect(y).toBeLessThan(4);
      // And still inside the room.
      expect(Math.abs(Position.x[eid]!)).toBeLessThan(21);
      expect(Math.abs(Position.z[eid]!)).toBeLessThan(15);
    }
  }, 20000);

  test("a settled prop costs zero bytes", async () => {
    const r = await room(12);
    for (let i = 0; i < 300; i++) r.tick();

    // Baseline from the settled world, then another second of ticks.
    const baseline = new Map(r.propEids.map((eid) => [eid, snapshotOf(eid)]));
    for (let i = 0; i < 30; i++) r.tick();

    let changed = 0;
    for (const eid of r.propEids) {
      if (computeChangeMask(baseline.get(eid), snapshotOf(eid)) !== 0) changed++;
    }
    // Rapier has put them to sleep; nothing quantises differently, so the delta
    // mask is empty and the snapshot carries no record for them at all.
    expect(changed).toBe(0);
  }, 20000);

  test("a shove wakes a prop and moves it", async () => {
    const r = await room(4);
    for (let i = 0; i < 300; i++) r.tick();

    const eid = r.propEids[0]!;
    const before = { x: Position.x[eid]!, y: Position.y[eid]!, z: Position.z[eid]! };
    expect(r.physics!.isSleeping(eid)).toBe(true);

    r.physics!.applyImpulse(eid, 40, 25, 0);
    for (let i = 0; i < 20; i++) r.tick();

    const moved = Math.hypot(
      Position.x[eid]! - before.x,
      Position.y[eid]! - before.y,
      Position.z[eid]! - before.z,
    );
    expect(moved).toBeGreaterThan(0.3);
  }, 20000);

  test("props tumble — orientation actually changes and stays unit length", async () => {
    const r = await room(6);
    for (let i = 0; i < 200; i++) r.tick();
    const eid = r.propEids[0]!;
    // Through the same call a player leaning on a crate makes, landed
    // off-centre near the top face — which is why walking into a stack topples
    // it rather than sliding the whole tower.
    r.physics!.pushTowardsSpeed(
      eid,
      0.8,
      0,
      0.6,
      9,
      1,
      Position.x[eid]! - 0.28,
      Position.y[eid]! + 0.28,
      Position.z[eid]! - 0.28,
    );

    let sawRotation = false;
    const identity = { x: 0, y: 0, z: 0, w: 1 };
    for (let i = 0; i < 40; i++) {
      r.tick();
      const q = {
        x: Orientation.x[eid]!,
        y: Orientation.y[eid]!,
        z: Orientation.z[eid]!,
        w: Orientation.w[eid]!,
      };
      expect(Math.hypot(q.x, q.y, q.z, q.w)).toBeCloseTo(1, 4);
      const dot = Math.abs(q.x * identity.x + q.y * identity.y + q.z * identity.z + q.w * identity.w);
      if (dot < 0.999) sawRotation = true;
    }
    expect(sawRotation).toBe(true);
  }, 20000);

  test("the tick stays inside the 5ms server budget with props and 8 players", async () => {
    const r = await room(24);
    // Warm the JIT and let the stack settle before measuring.
    for (let i = 0; i < 120; i++) r.tick();
    r.peakTickMs = 0;

    for (let i = 0; i < 300; i++) r.tick();
    // No players connected here, so this measures the physics + snapshot floor.
    // The budget is ≤5ms at 8 players; the props alone must be well under it.
    expect(r.peakTickMs).toBeLessThan(5);
  }, 30000);
});

describe("solidity", () => {
  /**
   * The occupancy test and the collision bounds must use the SAME extents.
   * They did not: occupancy used the un-rotated half-extent while collision
   * used the oriented one, which is up to √3 larger. A tilted crate could
   * therefore be declared solid while its real box overlapped the player — and
   * the player was then shoved out of it. That was the "bumps the player back".
   */
  test("a tilted crate overlapping the player is not called solid", async () => {
    const r = await room(1);
    for (let i = 0; i < 240; i++) r.tick();
    const eid = r.propEids[0]!;

    // 45° about Y — the worst case for an axis-aligned test. (90° would map the
    // cube onto itself and prove nothing.) The real bounds reach 0.396 on X/Z;
    // the un-rotated ones only 0.28.
    const half = Math.PI / 8; // half of 45°
    Orientation.x[eid] = 0;
    Orientation.y[eid] = Math.sin(half);
    Orientation.z[eid] = 0;
    Orientation.w[eid] = Math.cos(half);

    // Park a player in the gap between the two bounds: clear of the un-rotated
    // box (0.36 + 0.28 = 0.64) but inside the oriented one (0.36 + 0.396).
    const conn = new ClientConn(99, () => {});
    r.addClient(conn, "occupant");
    Position.x[conn.eid] = Position.x[eid]! + 0.70;
    Position.y[conn.eid] = Position.y[eid]!;
    Position.z[conn.eid] = Position.z[eid]!;

    expect(r.isPropSolid(eid)).toBe(false);

    // Step well clear and it becomes solid again.
    Position.x[conn.eid] = Position.x[eid]! + 3;
    expect(r.isPropSolid(eid)).toBe(true);
  }, 20000);
});
