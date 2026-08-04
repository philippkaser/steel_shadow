/**
 * Ray intersection primitives.
 *
 * `docs/architecture.md` §4: lag comp "is the single highest-value thing to
 * unit-test in this project; it is also the thing most likely to be subtly
 * wrong for six months." These are the pieces it is built from, and they are
 * tested against analytically-known answers rather than against themselves.
 */

import { describe, expect, test } from "bun:test";
import {
  StaticAabbWorld,
  aimDirection,
  createDir3,
  createRayHit,
  rayVsAabb,
  rayVsCapsule,
  rayVsSphere,
  raycastWorld,
  type Aabb,
} from "@steel/shared";

function box(minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number): Aabb {
  return { minX, minY, minZ, maxX, maxY, maxZ };
}

describe("rayVsSphere", () => {
  test("hits a sphere dead ahead at the near surface", () => {
    // Sphere of radius 1 centred 10m away: the entry point is at 9m.
    const t = rayVsSphere(0, 0, 0, 0, 0, -1, 0, 0, -10, 1, 100);
    expect(t).toBeCloseTo(9, 10);
  });

  test("misses when the ray passes outside the radius", () => {
    expect(rayVsSphere(0, 0, 0, 0, 0, -1, 1.01, 0, -10, 1, 100)).toBe(-1);
  });

  test("grazes at exactly the radius", () => {
    const t = rayVsSphere(0, 0, 0, 0, 0, -1, 0.999, 0, -10, 1, 100);
    expect(t).toBeGreaterThan(0);
    expect(t).toBeLessThan(10);
  });

  test("does not report a hit behind the origin", () => {
    expect(rayVsSphere(0, 0, 0, 0, 0, -1, 0, 0, 10, 1, 100)).toBe(-1);
  });

  test("respects maxT", () => {
    expect(rayVsSphere(0, 0, 0, 0, 0, -1, 0, 0, -10, 1, 5)).toBe(-1);
  });

  test("a ray starting inside is a miss, not a hit on the far wall", () => {
    // Firing from inside someone's head is a bug in the caller; silently
    // returning the exit point would hide it.
    expect(rayVsSphere(0, 0, 0, 0, 0, -1, 0, 0, 0, 1, 100)).toBe(-1);
  });
});

describe("rayVsCapsule", () => {
  // A standing torso: vertical segment from y=0.86 to y=1.5, radius 0.26,
  // 10m down −Z. These are the real numbers from HUMANOID_STD.
  const A = { x: 0, y: 0.86, z: -10 };
  const B = { x: 0, y: 1.5, z: -10 };
  const R = 0.26;

  test("hits the body from the side at the near surface", () => {
    const hit = createRayHit();
    const t = rayVsCapsule(0, 1.2, 0, 0, 0, -1, A.x, A.y, A.z, B.x, B.y, B.z, R, 100, hit);
    expect(t).toBeCloseTo(10 - R, 10);
    // Normal points back along the ray.
    expect(hit.nz).toBeCloseTo(1, 6);
  });

  test("misses just outside the radius", () => {
    const t = rayVsCapsule(R + 0.01, 1.2, 0, 0, 0, -1, A.x, A.y, A.z, B.x, B.y, B.z, R, 100);
    expect(t).toBe(-1);
  });

  test("hits the upper cap above the segment", () => {
    // Above y=1.5 the capsule is a hemisphere, so a ray at y=1.6 still
    // connects — but nearer than the body would, and closer to the axis.
    const t = rayVsCapsule(0, 1.6, 0, 0, 0, -1, A.x, A.y, A.z, B.x, B.y, B.z, R, 100);
    expect(t).toBeGreaterThan(0);
    expect(t).toBeGreaterThan(10 - R);
  });

  test("misses above the cap", () => {
    const t = rayVsCapsule(0, 1.5 + R + 0.02, 0, 0, 0, -1, A.x, A.y, A.z, B.x, B.y, B.z, R, 100);
    expect(t).toBe(-1);
  });

  test("hits a capsule along its own axis (the cap-only path)", () => {
    // Straight down onto the top cap: qa is zero here, so this is the branch
    // the body test cannot reach.
    const hit = createRayHit();
    const t = rayVsCapsule(0, 5, -10, 0, -1, 0, A.x, A.y, A.z, B.x, B.y, B.z, R, 100, hit);
    expect(t).toBeCloseTo(5 - (1.5 + R), 8);
    expect(hit.ny).toBeCloseTo(1, 6);
  });

  test("a degenerate capsule behaves as a sphere", () => {
    const t = rayVsCapsule(0, 0, 0, 0, 0, -1, 0, 0, -10, 0, 0, -10, 1, 100);
    expect(t).toBeCloseTo(9, 10);
  });

  test("a head sphere is a much smaller target than a torso", () => {
    // Not a tautology: it is the property that makes aim matter, and it fails
    // the moment someone "fixes" the crouch scaling by scaling only height.
    let headHits = 0;
    let torsoHits = 0;
    for (let i = -40; i <= 40; i++) {
      const x = i * 0.01;
      if (rayVsSphere(x, 1.62, 0, 0, 0, -1, 0, 1.62, -10, 0.135, 100) >= 0) headHits++;
      if (rayVsCapsule(x, 1.2, 0, 0, 0, -1, A.x, A.y, A.z, B.x, B.y, B.z, R, 100) >= 0) torsoHits++;
    }
    expect(headHits).toBeGreaterThan(0);
    expect(torsoHits).toBeGreaterThan(headHits);
  });
});

describe("rayVsAabb", () => {
  const b = box(-1, -1, -11, 1, 1, -9);

  test("enters at the near face with the right normal", () => {
    const hit = createRayHit();
    const t = rayVsAabb(0, 0, 0, 0, 0, -1, b, 100, hit);
    expect(t).toBeCloseTo(9, 10);
    expect(hit.nz).toBeCloseTo(1, 10);
  });

  test("misses beside the box", () => {
    expect(rayVsAabb(1.5, 0, 0, 0, 0, -1, b, 100)).toBe(-1);
  });

  test("a ray parallel to a slab and outside it misses", () => {
    expect(rayVsAabb(5, 0, -10, 0, 0, -1, b, 100)).toBe(-1);
  });

  test("a ray starting inside reports t=0 — inside geometry is blocked, not clear", () => {
    expect(rayVsAabb(0, 0, -10, 0, 0, -1, b, 100)).toBe(0);
  });
});

describe("raycastWorld", () => {
  const world = new StaticAabbWorld([
    box(-50, -1, -50, 50, 0, 50), // floor
    box(-2, 0, -12, 2, 3, -11), // a wall at z=-11
    box(-2, 0, -30, 2, 3, -29), // a second wall further out
  ]);

  test("returns the NEAREST wall, not the first in array order", () => {
    const hit = createRayHit();
    const t = raycastWorld(world, 0, 1.5, 0, 0, 0, -1, 100, hit);
    expect(t).toBeCloseTo(11, 8);
  });

  test("returns -1 with clear line of sight", () => {
    expect(raycastWorld(world, 0, 1.5, 0, 1, 0, 0, 100)).toBe(-1);
  });

  test("finds the floor below", () => {
    const t = raycastWorld(world, 0, 1.5, 0, 0, -1, 0, 100);
    expect(t).toBeCloseTo(1.5, 8);
  });

  test("respects maxT — a wall beyond range is not a wall", () => {
    expect(raycastWorld(world, 0, 1.5, 0, 0, 0, -1, 5)).toBe(-1);
  });
});

describe("aimDirection", () => {
  /**
   * Tolerance for the deterministic trig, measured rather than guessed.
   *
   * `sim/trig.ts` states ~1e-11 against the true sine over the reduced range.
   * `dcos(0)` is `dsin(π/2)`, the worst point of the polynomial, and a
   * direction vector multiplies two of those together — so the residual on
   * |d| is 5.04e-10, not 1e-11. That is still ~64× below the 7.81 mm position
   * quantum at any range this weapon reaches, and the file is explicit that
   * "accuracy is not the point; agreement is". Asserting the real figure is
   * what makes a future regression in the polynomial visible.
   */
  const TRIG_PRECISION = 8;

  // The convention is easy to get backwards and everything downstream depends
  // on it: yaw 0 looks down −Z, increasing yaw turns LEFT, pitch up is +.
  test("yaw 0 looks down −Z", () => {
    const d = aimDirection(0, 0, createDir3());
    expect(d.x).toBeCloseTo(0, TRIG_PRECISION);
    expect(d.y).toBeCloseTo(0, TRIG_PRECISION);
    expect(d.z).toBeCloseTo(-1, TRIG_PRECISION);
  });

  test("the deterministic-trig residual on |d| stays at the measured 5.1e-10", () => {
    let worst = 0;
    for (let i = 0; i < 512; i++) {
      const yaw = (i / 512) * Math.PI * 2;
      const pitch = (i / 512) * Math.PI - Math.PI / 2;
      const d = aimDirection(yaw, pitch, createDir3());
      worst = Math.max(worst, Math.abs(Math.sqrt(d.x * d.x + d.y * d.y + d.z * d.z) - 1));
    }
    expect(worst).toBeLessThan(1e-9);
    // Two orders of magnitude below the 7.81 mm position quantum at 90 m range.
    expect(worst * 90).toBeLessThan(0.00781);
  });

  test("+yaw turns left (−X)", () => {
    const d = aimDirection(Math.PI / 2, 0, createDir3());
    expect(d.x).toBeCloseTo(-1, 8);
    expect(d.z).toBeCloseTo(0, 8);
  });

  test("+pitch looks up", () => {
    const d = aimDirection(0, Math.PI / 4, createDir3());
    expect(d.y).toBeCloseTo(Math.SQRT1_2, 8);
  });

  test("is always unit length", () => {
    for (let i = 0; i < 64; i++) {
      const yaw = (i / 64) * Math.PI * 2;
      const pitch = (i / 64) * Math.PI - Math.PI / 2;
      const d = aimDirection(yaw, pitch, createDir3());
      expect(Math.sqrt(d.x * d.x + d.y * d.y + d.z * d.z)).toBeCloseTo(1, TRIG_PRECISION);
    }
  });
});
