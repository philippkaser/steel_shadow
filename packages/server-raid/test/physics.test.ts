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
import { ARCHETYPE, Orientation, Position, computeChangeMask, createEntitySnapshot, quantizePosXZ, quantizePosY, quantizeQuat } from "@steel/shared";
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
