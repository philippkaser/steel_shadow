/**
 * Ray intersection primitives for hit registration.
 *
 * THIS IS THE ONLY IMPLEMENTATION. The server resolves authoritative hits with
 * it, the client predicts tracer and impact positions with it, the feel lab
 * calls it directly, and the unit tests call it with no world at all. It has no
 * engine dependency for exactly that reason — `docs/architecture.md` §4 calls
 * lag comp "the thing most likely to be subtly wrong for six months", and the
 * only defence is that it is trivial to test.
 *
 * Determinism rules, same as movement.ts: arithmetic only, `Math.sqrt` is
 * IEEE-exact, no `Math.sin`/`Math.cos`, no `Math.random`.
 *
 * Note on scope: this file answers "does this ray touch this shape". It does not
 * know what a player is, what a weapon is, or what time it is. Rewinding, zone
 * multipliers and wall checks are assembled from these parts in
 * `server-raid/src/combat/`.
 */

import type { Aabb, CollisionWorld } from "./collision.ts";
import { dcos, dsin } from "./trig.ts";

/**
 * A hit, in the caller's units. `t` is distance along a UNIT direction vector,
 * so it is metres — every caller here normalises before casting.
 */
export interface RayHit {
  t: number;
  nx: number;
  ny: number;
  nz: number;
  /** Entity id, or 0 for static world geometry. */
  id: number;
  /** `HITZONE` value; meaningless when `id` is 0. */
  zone: number;
}

export function createRayHit(): RayHit {
  return { t: 0, nx: 0, ny: 0, nz: 0, id: 0, zone: 0 };
}

/** Rays that start exactly on a surface must not immediately re-hit it. */
const RAY_EPS = 1e-6;

/**
 * Ray vs sphere. Returns the near entry distance, or -1.
 *
 * A ray starting inside the sphere returns -1 rather than the exit point: a shot
 * fired from inside someone's head is a bug in the caller, and silently
 * reporting a hit would hide it.
 */
export function rayVsSphere(
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  cx: number,
  cy: number,
  cz: number,
  radius: number,
  maxT: number,
): number {
  const mx = ox - cx;
  const my = oy - cy;
  const mz = oz - cz;
  const b = mx * dx + my * dy + mz * dz;
  const c = mx * mx + my * my + mz * mz - radius * radius;
  // Origin outside and pointing away — the common rejection, taken first.
  if (c > 0 && b > 0) return -1;
  const disc = b * b - c;
  if (disc < 0) return -1;
  const t = -b - Math.sqrt(disc);
  if (t < RAY_EPS || t > maxT) return -1;
  return t;
}

/**
 * Ray vs capsule: the segment a→b swept by `radius`.
 *
 * Body first, then the two caps. Written out rather than expressed as
 * "cylinder ∪ sphere ∪ sphere" because the caps only need testing when the body
 * misses, and this is called once per candidate entity per shot.
 */
export function rayVsCapsule(
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  radius: number,
  maxT: number,
  out: RayHit | null = null,
): number {
  const bax = bx - ax;
  const bay = by - ay;
  const baz = bz - az;
  const oax = ox - ax;
  const oay = oy - ay;
  const oaz = oz - az;

  const baba = bax * bax + bay * bay + baz * baz;
  const bard = bax * dx + bay * dy + baz * dz;
  const baoa = bax * oax + bay * oay + baz * oaz;
  const rdoa = dx * oax + dy * oay + dz * oaz;
  const oaoa = oax * oax + oay * oay + oaz * oaz;

  // A degenerate segment is a sphere. Falls out of the maths below as a zero
  // quadratic, so handle it explicitly rather than dividing by zero.
  if (baba <= RAY_EPS) {
    const t = rayVsSphere(ox, oy, oz, dx, dy, dz, ax, ay, az, radius, maxT);
    if (t >= 0 && out !== null) {
      const inv = 1 / radius;
      out.nx = (oax + t * dx) * inv;
      out.ny = (oay + t * dy) * inv;
      out.nz = (oaz + t * dz) * inv;
    }
    return t;
  }

  const qa = baba - bard * bard;
  const qb = baba * rdoa - baoa * bard;
  const qc = baba * oaoa - baoa * baoa - radius * radius * baba;
  const h = qb * qb - qa * qc;

  // qa is zero only when the ray is parallel to the axis, in which case the
  // body can never be entered from the side and only the caps can hit.
  if (h >= 0 && qa > RAY_EPS) {
    const t = (-qb - Math.sqrt(h)) / qa;
    const y = baoa + t * bard;
    if (y > 0 && y < baba && t >= RAY_EPS && t <= maxT) {
      if (out !== null) {
        const inv = 1 / radius;
        const s = y / baba;
        out.nx = (oax + t * dx - bax * s) * inv;
        out.ny = (oay + t * dy - bay * s) * inv;
        out.nz = (oaz + t * dz - baz * s) * inv;
      }
      return t;
    }
  }

  // Caps. Test both and take the nearer: a ray entering along the axis can
  // legitimately hit either end first depending on direction.
  let best = -1;
  let bestCx = 0;
  let bestCy = 0;
  let bestCz = 0;
  const ta = rayVsSphere(ox, oy, oz, dx, dy, dz, ax, ay, az, radius, maxT);
  if (ta >= 0) {
    best = ta;
    bestCx = ax;
    bestCy = ay;
    bestCz = az;
  }
  const tb = rayVsSphere(ox, oy, oz, dx, dy, dz, bx, by, bz, radius, maxT);
  if (tb >= 0 && (best < 0 || tb < best)) {
    best = tb;
    bestCx = bx;
    bestCy = by;
    bestCz = bz;
  }
  if (best >= 0 && out !== null) {
    const inv = 1 / radius;
    out.nx = (ox + best * dx - bestCx) * inv;
    out.ny = (oy + best * dy - bestCy) * inv;
    out.nz = (oz + best * dz - bestCz) * inv;
  }
  return best;
}

/**
 * Ray vs axis-aligned box, slab method. Returns the entry distance, or -1.
 *
 * A ray originating inside the box returns 0 with a zero normal — that is a
 * player standing inside geometry, and the wall check must treat it as blocked
 * rather than as clear line of sight.
 */
export function rayVsAabb(
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  box: Aabb,
  maxT: number,
  out: RayHit | null = null,
): number {
  let tMin = 0;
  let tMax = maxT;
  let axis = -1;
  let sign = 0;

  // X
  if (dx > -RAY_EPS && dx < RAY_EPS) {
    if (ox < box.minX || ox > box.maxX) return -1;
  } else {
    const inv = 1 / dx;
    let t1 = (box.minX - ox) * inv;
    let t2 = (box.maxX - ox) * inv;
    let s = -1;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
      s = 1;
    }
    if (t1 > tMin) {
      tMin = t1;
      axis = 0;
      sign = s;
    }
    if (t2 < tMax) tMax = t2;
    if (tMin > tMax) return -1;
  }

  // Y
  if (dy > -RAY_EPS && dy < RAY_EPS) {
    if (oy < box.minY || oy > box.maxY) return -1;
  } else {
    const inv = 1 / dy;
    let t1 = (box.minY - oy) * inv;
    let t2 = (box.maxY - oy) * inv;
    let s = -1;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
      s = 1;
    }
    if (t1 > tMin) {
      tMin = t1;
      axis = 1;
      sign = s;
    }
    if (t2 < tMax) tMax = t2;
    if (tMin > tMax) return -1;
  }

  // Z
  if (dz > -RAY_EPS && dz < RAY_EPS) {
    if (oz < box.minZ || oz > box.maxZ) return -1;
  } else {
    const inv = 1 / dz;
    let t1 = (box.minZ - oz) * inv;
    let t2 = (box.maxZ - oz) * inv;
    let s = -1;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
      s = 1;
    }
    if (t1 > tMin) {
      tMin = t1;
      axis = 2;
      sign = s;
    }
    if (t2 < tMax) tMax = t2;
    if (tMin > tMax) return -1;
  }

  if (out !== null) {
    out.nx = axis === 0 ? sign : 0;
    out.ny = axis === 1 ? sign : 0;
    out.nz = axis === 2 ? sign : 0;
  }
  return tMin;
}

const queryScratch: Aabb[] = [];

/**
 * Nearest static-geometry hit along a ray, or -1.
 *
 * Used for two things and it matters that they are the same code: where a shot
 * that hits nothing chips the wall, and whether a rewound player was behind
 * cover. `docs/architecture.md` §4 is explicit that the occlusion check runs
 * against PRESENT-time geometry — static geometry does not move, so there is
 * nothing to rewind, and rewinding it would be a second definition of the world.
 */
export function raycastWorld(
  world: CollisionWorld,
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  maxT: number,
  out: RayHit | null = null,
): number {
  const ex = ox + dx * maxT;
  const ey = oy + dy * maxT;
  const ez = oz + dz * maxT;

  queryScratch.length = 0;
  world.query(
    Math.min(ox, ex),
    Math.min(oy, ey),
    Math.min(oz, ez),
    Math.max(ox, ex),
    Math.max(oy, ey),
    Math.max(oz, ez),
    queryScratch,
  );

  let best = -1;
  for (let i = 0; i < queryScratch.length; i++) {
    const box = queryScratch[i]!;
    const t = rayVsAabb(ox, oy, oz, dx, dy, dz, box, best < 0 ? maxT : best, scratchHit);
    if (t < 0) continue;
    if (best < 0 || t < best) {
      best = t;
      if (out !== null) {
        out.t = t;
        out.nx = scratchHit.nx;
        out.ny = scratchHit.ny;
        out.nz = scratchHit.nz;
        out.id = box.id ?? 0;
        out.zone = 0;
      }
    }
  }
  queryScratch.length = 0;
  return best;
}

const scratchHit = createRayHit();

/**
 * Turn yaw/pitch into a unit forward vector, using the sim's deterministic trig.
 *
 * The convention is the one movement.ts uses and it is easy to get backwards:
 * yaw 0 looks down −Z, increasing yaw turns LEFT, increasing pitch looks UP.
 */
export interface Dir3 {
  x: number;
  y: number;
  z: number;
}

export function createDir3(): Dir3 {
  return { x: 0, y: 0, z: -1 };
}

export function aimDirection(yaw: number, pitch: number, out: Dir3): Dir3 {
  const cp = dcos(pitch);
  out.x = -dsin(yaw) * cp;
  out.y = dsin(pitch);
  out.z = -dcos(yaw) * cp;
  return out;
}
