import { describe, expect, test } from "bun:test";
import { StaticAabbWorld, moveAndSlide, probeGround, type Aabb, type Hull } from "../src/sim/collision.ts";

const hull: Hull = { radius: 0.36, height: 1.8 };

function box(minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number): Aabb {
  return { minX, minY, minZ, maxX, maxY, maxZ };
}

const floor = box(-50, -1, -50, 50, 0, 50);

describe("swept collision", () => {
  test("a fast body does not tunnel through a thin wall", () => {
    // 400 m/s into a 10cm wall, in one 33ms step. A discrete (non-swept) test
    // would put the body straight through it — this is the single failure mode
    // that makes a collision system worthless.
    const world = new StaticAabbWorld([floor, box(4.95, 0, -10, 5.05, 6, 10)]);
    const r = moveAndSlide(0, 0.01, 0, 400, 0, 0, 1 / 30, hull, world);
    expect(r.x).toBeLessThan(5);
  });

  test("holds against a wall over many ticks without creeping through", () => {
    const world = new StaticAabbWorld([floor, box(5, 0, -10, 6, 6, 10)]);
    let x = 0;
    let y = 0.01;
    let z = 0;
    for (let i = 0; i < 600; i++) {
      const r = moveAndSlide(x, y, z, 12, 0, 0, 1 / 30, hull, world);
      x = r.x;
      y = r.y;
      z = r.z;
    }
    // Contact is at wall − hull radius. A few mm of skin is fine; drift is not.
    expect(x).toBeGreaterThan(5 - hull.radius - 0.02);
    expect(x).toBeLessThan(5 - hull.radius + 0.02);
  });

  test("slides along a wall instead of stopping dead on it", () => {
    const world = new StaticAabbWorld([floor, box(5, 0, -10, 6, 6, 10)]);
    // Moving diagonally into the wall: the X component is absorbed, Z survives.
    const r = moveAndSlide(4.5, 0.01, 0, 10, 0, 10, 1 / 30, hull, world);
    expect(r.z).toBeGreaterThan(0.3);
    expect(r.vz).toBeCloseTo(10, 3);
    expect(r.vx).toBeCloseTo(0, 3);
  });

  test("lands on the floor rather than falling through it", () => {
    const world = new StaticAabbWorld([floor]);
    // 60 m/s downward covers 2m in one tick — starting at 1.5m means the floor
    // is reached mid-step, which is exactly the case a discrete test misses.
    const r = moveAndSlide(0, 1.5, 0, 0, -60, 0, 1 / 30, hull, world);
    expect(r.y).toBeGreaterThanOrEqual(0);
    expect(r.y).toBeLessThan(0.01);
    expect(r.grounded).toBe(true);
  });

  test("depenetrates a body that starts inside geometry, but not instantly", () => {
    const world = new StaticAabbWorld([floor, box(-1, 0, -1, 1, 3, 1)]);
    let x = 0.5;
    let y = 0.5;
    let z = 0;

    // Bounded per step: an instant teleport out is exactly what makes a crate
    // settling around a player read as a glitch instead of a shove.
    const first = moveAndSlide(x, y, z, 0, 0, 0, 1 / 30, hull, world);
    expect(Math.hypot(first.x - x, first.y - y, first.z - z)).toBeLessThanOrEqual(0.0501);

    // But it does resolve, within a few ticks.
    for (let i = 0; i < 60; i++) {
      const r = moveAndSlide(x, y, z, 0, 0, 0, 1 / 30, hull, world);
      x = r.x;
      y = r.y;
      z = r.z;
    }
    const inside =
      x > -1 - hull.radius && x < 1 + hull.radius && z > -1 - hull.radius && z < 1 + hull.radius && y < 3;
    expect(inside).toBe(false);
  });

  test("ground probe sees the floor underfoot and nothing in mid-air", () => {
    const world = new StaticAabbWorld([floor]);
    expect(probeGround(0, 0.02, 0, 0.06, hull, world)).toBe(true);
    expect(probeGround(0, 2.5, 0, 0.06, hull, world)).toBe(false);
  });

  test("is order-stable: identical inputs give identical bits", () => {
    const world = new StaticAabbWorld([floor, box(5, 0, -10, 6, 6, 10), box(-6, 0, -10, -5, 6, 10)]);
    const a = moveAndSlide(0, 0.01, 0, 7.3, -1.1, 3.7, 1 / 30, hull, world);
    const first = { x: a.x, y: a.y, z: a.z, vx: a.vx, vy: a.vy, vz: a.vz };
    for (let i = 0; i < 20; i++) {
      const b = moveAndSlide(0, 0.01, 0, 7.3, -1.1, 3.7, 1 / 30, hull, world);
      expect(b.x).toBe(first.x);
      expect(b.y).toBe(first.y);
      expect(b.z).toBe(first.z);
      expect(b.vx).toBe(first.vx);
      expect(b.vy).toBe(first.vy);
      expect(b.vz).toBe(first.vz);
    }
  });
});
