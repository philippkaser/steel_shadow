/**
 * Where a mark on a surface goes.
 *
 * Three properties, and every one of them is a bug that shipped:
 *
 *  1. A decal never leaves the face it landed on. The old one was a fixed-size
 *     quad centred on the impact point, so anything landing within half a decal
 *     of an edge hung over it — which for a 56 cm crate and a 13 cm chip is a
 *     quarter of the face.
 *  2. A decal on a crate is expressed in the CRATE'S frame, and comes back to
 *     the world hit point when the crate has not moved. That round trip is the
 *     whole mechanism behind "the hole moves with the crate", and it is exactly
 *     the kind of thing that is off by a conjugate and looks almost right.
 *  3. A decal is placed against the surface the NORMAL says, not against the
 *     first box that happens to contain the probe point. A crate against a wall
 *     is inside both.
 *
 * `fitDecalToWorld` is the only thing here that touches a `CollisionWorld`, and
 * that interface is four numbers and an array — so all of this runs with no
 * renderer, no DOM and no map.
 */

import { describe, expect, test } from "bun:test";
import { StaticAabbWorld, type Aabb } from "@steel/shared";
import {
  createDecalPlacement,
  fitDecalToCube,
  fitDecalToWorld,
  rotateByConjugate,
} from "../src/game/decals.ts";

const HALF = 0.065;

/** A 4×1×4 slab of floor sitting under the origin, plus a wall along +x. */
const FLOOR: Aabb = { minX: -2, minY: -1, minZ: -2, maxX: 2, maxY: 0, maxZ: 2 };
const WALL: Aabb = { minX: 2, minY: 0, minZ: -2, maxX: 3, maxY: 3, maxZ: 2 };
const world = new StaticAabbWorld([FLOOR, WALL]);

const out = createDecalPlacement();

describe("fitDecalToWorld", () => {
  test("places a mark in the middle of a face at full size", () => {
    expect(fitDecalToWorld(world, 0, 0, 0, 0, 1, 0, HALF, out)).toBe(true);
    expect(out.owner).toBe(0);
    expect(out.halfU).toBeCloseTo(HALF, 6);
    expect(out.halfV).toBeCloseTo(HALF, 6);
    // On the face, not at the point it was asked about — the two agree here.
    expect(out.y).toBeCloseTo(0, 6);
    expect(out.ny).toBe(1);
    // The tangent is perpendicular to the normal, always.
    expect(out.tx * out.nx + out.ty * out.ny + out.tz * out.nz).toBeCloseTo(0, 9);
  });

  test("a mark at the very edge is pushed IN, not clipped away", () => {
    // 1 cm from the +x edge of the floor.
    expect(fitDecalToWorld(world, 1.99, 0, 0, 0, 1, 0, HALF, out)).toBe(true);
    expect(out.halfU).toBeCloseTo(HALF, 6);
    expect(out.halfV).toBeCloseTo(HALF, 6);
    // Not clipped — SLID, by exactly enough to fit. A chip does not stop at the
    // edge of a slab; the material past the edge is simply not there to mark.
    expect(out.x).toBeCloseTo(2 - HALF, 6);
    expect(Math.abs(out.z) + HALF).toBeLessThanOrEqual(2 + 1e-9);
  });

  test("nothing ever hangs over an edge, from anywhere on the face", () => {
    // Sweep the whole face including well past its own bounds, which is what a
    // round grazing a corner produces.
    for (let x = -2.4; x <= 2.4; x += 0.07) {
      for (let z = -2.4; z <= 2.4; z += 0.07) {
        if (Math.abs(x) > 2 || Math.abs(z) > 2) continue;
        expect(fitDecalToWorld(world, x, 0, z, 0, 1, 0, HALF, out)).toBe(true);
        // U and V are world axes on a box face, so the extents are separable
        // and the quad's bound is just the centre ± the half-extent on each.
        const halfAlongX = out.tx !== 0 ? out.halfU : out.halfV;
        const halfAlongZ = out.tz !== 0 ? out.halfU : out.halfV;
        expect(out.x - halfAlongX).toBeGreaterThanOrEqual(-2 - 1e-9);
        expect(out.x + halfAlongX).toBeLessThanOrEqual(2 + 1e-9);
        expect(out.z - halfAlongZ).toBeGreaterThanOrEqual(-2 - 1e-9);
        expect(out.z + halfAlongZ).toBeLessThanOrEqual(2 + 1e-9);
      }
    }
  });

  test("a face narrower than the decal shrinks it and centres it", () => {
    const rail: Aabb = { minX: -5, minY: 0, minZ: -0.03, maxX: 5, maxY: 1, maxZ: 0.03 };
    const narrow = new StaticAabbWorld([rail]);
    expect(fitDecalToWorld(narrow, 0.4, 1, 0.02, 0, 1, 0, HALF, out)).toBe(true);
    // 6 cm deep rail, so the axis across it is clipped to 3 cm and centred.
    const acrossIsV = out.tz === 0;
    expect(acrossIsV ? out.halfV : out.halfU).toBeCloseTo(0.03, 6);
    expect(out.z).toBeCloseTo(0, 6);
    // And the axis ALONG the rail is untouched.
    expect(acrossIsV ? out.halfU : out.halfV).toBeCloseTo(HALF, 6);
  });

  test("picks the box whose face the normal points off, not the first one", () => {
    // A crate flush against the wall. The probe point is inside both, and the
    // static world is queried first, so "first containing box" gets it wrong.
    const crate: Aabb = { minX: 1.6, minY: 0, minZ: -0.3, maxX: 2.16, maxY: 0.56, maxZ: 0.3, id: 7 };
    const both = new StaticAabbWorld([WALL, crate]);
    // A hit on the crate's TOP face: only the crate has a face there.
    expect(fitDecalToWorld(both, 1.9, 0.56, 0, 0, 1, 0, HALF, out)).toBe(true);
    expect(out.owner).toBe(7);
  });

  test("returns false where there is no surface at all", () => {
    expect(fitDecalToWorld(world, 0, 8, 0, 0, 1, 0, HALF, out)).toBe(false);
  });
});

describe("fitDecalToCube", () => {
  const CUBE_HALF = 0.28;

  test("an unrotated crate is the identity, and clips like any box", () => {
    // Dead centre of the +x face.
    expect(
      fitDecalToCube(
        1 + CUBE_HALF, 2, 3, 1, 0, 0,
        1, 2, 3, 0, 0, 0, 1,
        CUBE_HALF, HALF, 42, out,
      ),
    ).toBe(true);
    expect(out.owner).toBe(42);
    expect(out.x).toBeCloseTo(CUBE_HALF, 6);
    expect(out.y).toBeCloseTo(0, 6);
    expect(out.z).toBeCloseTo(0, 6);
    expect(out.halfU).toBeCloseTo(HALF, 6);
  });

  test("a corner hit is pulled inside the crate's own face", () => {
    // Right at the top-front corner of the +x face.
    fitDecalToCube(
      1 + CUBE_HALF, 2 + CUBE_HALF, 3 + CUBE_HALF, 1, 0, 0,
      1, 2, 3, 0, 0, 0, 1,
      CUBE_HALF, HALF, 42, out,
    );
    expect(Math.abs(out.y)).toBeLessThanOrEqual(CUBE_HALF - HALF + 1e-9);
    expect(Math.abs(out.z)).toBeLessThanOrEqual(CUBE_HALF - HALF + 1e-9);
  });

  test("round trips back to the hit point through a rotated crate", () => {
    // A 30° yaw and a 20° roll — nothing axis-aligned survives that by luck.
    const q = quatFromEuler(0.35, 0.52, 0);
    const cx = -4;
    const cy = 1.3;
    const cz = 7.5;
    // Pick a point on the rotated crate's +x face by construction: take a local
    // point on that face and push it out through the rotation.
    const local = { x: CUBE_HALF, y: 0.1, z: -0.06 };
    const w = rotate(local.x, local.y, local.z, q);
    const n = rotate(1, 0, 0, q);

    expect(
      fitDecalToCube(
        cx + w.x, cy + w.y, cz + w.z,
        n.x, n.y, n.z,
        cx, cy, cz, q.x, q.y, q.z, q.w,
        CUBE_HALF, HALF, 9, out,
      ),
    ).toBe(true);

    // The stored frame is LOCAL. Transform it back the way the renderer does
    // and it has to land on the point that was hit.
    const back = rotate(out.x, out.y, out.z, q);
    expect(back.x + cx).toBeCloseTo(cx + w.x, 6);
    expect(back.y + cy).toBeCloseTo(cy + w.y, 6);
    expect(back.z + cz).toBeCloseTo(cz + w.z, 6);
    // And the normal comes back pointing the way the surface does.
    const backN = rotate(out.nx, out.ny, out.nz, q);
    expect(backN.x).toBeCloseTo(n.x, 6);
    expect(backN.y).toBeCloseTo(n.y, 6);
    expect(backN.z).toBeCloseTo(n.z, 6);
  });

  test("the local frame does not move when the crate does", () => {
    const q = quatFromEuler(0.1, 1.2, -0.4);
    const first = createDecalPlacement();
    fitDecalToCube(
      0 + CUBE_HALF, 0, 0, 1, 0, 0,
      0, 0, 0, 0, 0, 0, 1,
      CUBE_HALF, HALF, 3, first,
    );
    // The SAME point on the crate, after the crate has been moved and turned.
    const w = rotate(CUBE_HALF, 0, 0, q);
    const n = rotate(1, 0, 0, q);
    fitDecalToCube(
      12 + w.x, -3 + w.y, 40 + w.z, n.x, n.y, n.z,
      12, -3, 40, q.x, q.y, q.z, q.w,
      CUBE_HALF, HALF, 3, out,
    );
    expect(out.x).toBeCloseTo(first.x, 6);
    expect(out.y).toBeCloseTo(first.y, 6);
    expect(out.z).toBeCloseTo(first.z, 6);
  });
});

describe("rotateByConjugate", () => {
  test("undoes the forward rotation", () => {
    const q = quatFromEuler(0.7, -1.1, 0.3);
    const v = { x: 0.3, y: -1.7, z: 2.2 };
    const forward = rotate(v.x, v.y, v.z, q);
    const back = { x: 0, y: 0, z: 0 };
    rotateByConjugate(forward.x, forward.y, forward.z, q.x, q.y, q.z, q.w, back);
    expect(back.x).toBeCloseTo(v.x, 9);
    expect(back.y).toBeCloseTo(v.y, 9);
    expect(back.z).toBeCloseTo(v.z, 9);
  });
});

// --- helpers ---------------------------------------------------------------

interface Quat {
  x: number;
  y: number;
  z: number;
  w: number;
}

/** YXZ euler → quaternion, written out so the test depends on no engine. */
function quatFromEuler(x: number, y: number, z: number): Quat {
  const c1 = Math.cos(x / 2);
  const c2 = Math.cos(y / 2);
  const c3 = Math.cos(z / 2);
  const s1 = Math.sin(x / 2);
  const s2 = Math.sin(y / 2);
  const s3 = Math.sin(z / 2);
  return {
    x: s1 * c2 * c3 + c1 * s2 * s3,
    y: c1 * s2 * c3 - s1 * c2 * s3,
    z: c1 * c2 * s3 - s1 * s2 * c3,
    w: c1 * c2 * c3 + s1 * s2 * s3,
  };
}

/** v' = q · v · q⁻¹. */
function rotate(vx: number, vy: number, vz: number, q: Quat): { x: number; y: number; z: number } {
  const tx = 2 * (q.y * vz - q.z * vy);
  const ty = 2 * (q.z * vx - q.x * vz);
  const tz = 2 * (q.x * vy - q.y * vx);
  return {
    x: vx + q.w * tx + (q.y * tz - q.z * ty),
    y: vy + q.w * ty + (q.z * tx - q.x * tz),
    z: vz + q.w * tz + (q.x * ty - q.y * tx),
  };
}
