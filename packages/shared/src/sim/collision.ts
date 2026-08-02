/**
 * Static-world collision: swept AABB, collide-and-slide.
 *
 * M0 SCOPE NOTE — read this before assuming Rapier is missing by accident.
 * The non-negotiables put Rapier (`@dimforge/rapier3d-compat`) behind physics,
 * and it is still the plan. It is not in M0 for one reason: M0's job is to prove
 * the netcode, and the M0 map is a greybox room made entirely of axis-aligned
 * boxes. Against axis-aligned geometry a swept-AABB solver is *exact*, has no
 * wasm init on either runtime, and is trivially bit-identical between client
 * prediction and server authority — which is the property M0 exists to
 * demonstrate. Rapier arrives in M1 with real map geometry, as a second
 * implementation of `CollisionWorld`, and nothing above this interface changes.
 *
 * The player collides as an AABB and renders as a capsule. This is what Quake
 * and Source do, and it is deliberate: capsule-vs-AABB has rounded Minkowski
 * edges that behave badly against corners, and the difference is invisible at
 * the speeds and geometry we have.
 */

export interface Aabb {
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
}

/**
 * The one thing sim code is allowed to know about the world's shape.
 * `StaticAabbWorld` implements it now; a Rapier-backed implementation
 * implements it in M1.
 */
export interface CollisionWorld {
  /**
   * Append every static box overlapping the query bounds to `out`, in a stable
   * order. Stable order matters: it decides which surface wins a tie, and a tie
   * resolved differently on the two sides is a desync.
   */
  query(
    minX: number,
    minY: number,
    minZ: number,
    maxX: number,
    maxY: number,
    maxZ: number,
    out: Aabb[],
  ): void;
}

export class StaticAabbWorld implements CollisionWorld {
  constructor(readonly boxes: readonly Aabb[]) {}

  query(
    minX: number,
    minY: number,
    minZ: number,
    maxX: number,
    maxY: number,
    maxZ: number,
    out: Aabb[],
  ): void {
    // Brute force in array order. The M0 room has ~20 boxes; when the map grows
    // this becomes a grid, and array order becomes cell order — still stable.
    for (let i = 0; i < this.boxes.length; i++) {
      const b = this.boxes[i]!;
      if (
        b.maxX > minX &&
        b.minX < maxX &&
        b.maxY > minY &&
        b.minY < maxY &&
        b.maxZ > minZ &&
        b.minZ < maxZ
      ) {
        out.push(b);
      }
    }
  }
}

/** Collision hull, expressed relative to the entity origin (which is at the feet). */
export interface Hull {
  radius: number;
  height: number;
}

/** Gap kept between hull and surface so a flush contact never re-collides at t=0. */
const SKIN = 1e-3;
/** Below this, a delta component is treated as parallel to the slab. */
const PARALLEL_EPS = 1e-9;
const MAX_SLIDE_ITERATIONS = 4;

export interface SweepHit {
  t: number;
  nx: number;
  ny: number;
  nz: number;
}

/**
 * Ray-vs-slab against the Minkowski sum of `box` and the hull. Returns the
 * entry time in [0,1] along `d` and the surface normal, or null.
 */
function sweepBox(
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  hull: Hull,
  box: Aabb,
  out: SweepHit,
): boolean {
  // Expand the box by the hull's extents so the hull becomes a point at `o`.
  const eMinX = box.minX - hull.radius;
  const eMaxX = box.maxX + hull.radius;
  const eMinY = box.minY - hull.height;
  const eMaxY = box.maxY;
  const eMinZ = box.minZ - hull.radius;
  const eMaxZ = box.maxZ + hull.radius;

  let tMin = 0;
  let tMax = 1;
  let axis = -1;
  let sign = 0;

  // X
  if (dx > -PARALLEL_EPS && dx < PARALLEL_EPS) {
    if (ox <= eMinX || ox >= eMaxX) return false;
  } else {
    const inv = 1 / dx;
    let t1 = (eMinX - ox) * inv;
    let t2 = (eMaxX - ox) * inv;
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
    if (tMin > tMax) return false;
  }

  // Y
  if (dy > -PARALLEL_EPS && dy < PARALLEL_EPS) {
    if (oy <= eMinY || oy >= eMaxY) return false;
  } else {
    const inv = 1 / dy;
    let t1 = (eMinY - oy) * inv;
    let t2 = (eMaxY - oy) * inv;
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
    if (tMin > tMax) return false;
  }

  // Z
  if (dz > -PARALLEL_EPS && dz < PARALLEL_EPS) {
    if (oz <= eMinZ || oz >= eMaxZ) return false;
  } else {
    const inv = 1 / dz;
    let t1 = (eMinZ - oz) * inv;
    let t2 = (eMaxZ - oz) * inv;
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
    if (tMin > tMax) return false;
  }

  // axis === -1 means the hull started inside the expanded box. Depenetration
  // handles that case; a t=0 hit with no normal would stall the slide loop.
  if (axis === -1) return false;

  out.t = tMin;
  out.nx = axis === 0 ? sign : 0;
  out.ny = axis === 1 ? sign : 0;
  out.nz = axis === 2 ? sign : 0;
  return true;
}

/** Scratch, reused so the sim allocates nothing per tick. */
const scratchBoxes: Aabb[] = [];
const scratchHit: SweepHit = { t: 0, nx: 0, ny: 0, nz: 0 };
const scratchBest: SweepHit = { t: 0, nx: 0, ny: 0, nz: 0 };

export interface MoveResult {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  /** True if a surface with an upward normal was contacted during the move. */
  grounded: boolean;
}

/** Reused output so `moveAndSlide` allocates nothing. Copy it if you keep it. */
const moveResult: MoveResult = { x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, grounded: false };

/**
 * Push the hull out of anything it is already inside, along the axis of least
 * penetration. Only fires after a teleport or a config change; in steady state
 * the skin width keeps it from ever being needed.
 */
function depenetrate(
  px: number,
  py: number,
  pz: number,
  hull: Hull,
  world: CollisionWorld,
  out: { x: number; y: number; z: number },
): void {
  out.x = px;
  out.y = py;
  out.z = pz;
  for (let pass = 0; pass < 2; pass++) {
    scratchBoxes.length = 0;
    world.query(
      out.x - hull.radius,
      out.y,
      out.z - hull.radius,
      out.x + hull.radius,
      out.y + hull.height,
      out.z + hull.radius,
      scratchBoxes,
    );
    if (scratchBoxes.length === 0) return;

    let bestDepth = Infinity;
    let bx = 0;
    let by = 0;
    let bz = 0;
    for (let i = 0; i < scratchBoxes.length; i++) {
      const b = scratchBoxes[i]!;
      const dxPos = b.maxX - (out.x - hull.radius);
      const dxNeg = out.x + hull.radius - b.minX;
      const dyPos = b.maxY - out.y;
      const dyNeg = out.y + hull.height - b.minY;
      const dzPos = b.maxZ - (out.z - hull.radius);
      const dzNeg = out.z + hull.radius - b.minZ;
      if (dxPos <= 0 || dxNeg <= 0 || dyPos <= 0 || dyNeg <= 0 || dzPos <= 0 || dzNeg <= 0)
        continue;

      let depth = dxPos;
      let cx = 1;
      let cy = 0;
      let cz = 0;
      if (dxNeg < depth) {
        depth = dxNeg;
        cx = -1;
      }
      if (dyPos < depth) {
        depth = dyPos;
        cx = 0;
        cy = 1;
      }
      if (dyNeg < depth) {
        depth = dyNeg;
        cx = 0;
        cy = -1;
      }
      if (dzPos < depth) {
        depth = dzPos;
        cx = 0;
        cy = 0;
        cz = 1;
      }
      if (dzNeg < depth) {
        depth = dzNeg;
        cx = 0;
        cy = 0;
        cz = -1;
      }
      if (depth < bestDepth) {
        bestDepth = depth;
        bx = cx;
        by = cy;
        bz = cz;
      }
    }
    if (bestDepth === Infinity) return;
    const push = bestDepth + SKIN;
    out.x += bx * push;
    out.y += by * push;
    out.z += bz * push;
  }
}

const depenOut = { x: 0, y: 0, z: 0 };

/**
 * Integrate one step of motion against static geometry, sliding along contacts.
 * Pure arithmetic and comparisons over a stable box order — reproducible on any
 * engine, which is what prediction depends on.
 */
export function moveAndSlide(
  px: number,
  py: number,
  pz: number,
  vx: number,
  vy: number,
  vz: number,
  dt: number,
  hull: Hull,
  world: CollisionWorld,
): MoveResult {
  depenetrate(px, py, pz, hull, world, depenOut);
  let x = depenOut.x;
  let y = depenOut.y;
  let z = depenOut.z;
  let grounded = false;
  let remaining = dt;

  for (let iter = 0; iter < MAX_SLIDE_ITERATIONS; iter++) {
    if (remaining <= 0) break;
    const dx = vx * remaining;
    const dy = vy * remaining;
    const dz = vz * remaining;
    if (dx === 0 && dy === 0 && dz === 0) break;

    // Broadphase over the swept bounds of the whole step.
    const swMinX = Math.min(x, x + dx) - hull.radius;
    const swMaxX = Math.max(x, x + dx) + hull.radius;
    const swMinY = Math.min(y, y + dy);
    const swMaxY = Math.max(y, y + dy) + hull.height;
    const swMinZ = Math.min(z, z + dz) - hull.radius;
    const swMaxZ = Math.max(z, z + dz) + hull.radius;
    scratchBoxes.length = 0;
    world.query(swMinX, swMinY, swMinZ, swMaxX, swMaxY, swMaxZ, scratchBoxes);

    let hit = false;
    scratchBest.t = 1;
    for (let i = 0; i < scratchBoxes.length; i++) {
      if (sweepBox(x, y, z, dx, dy, dz, hull, scratchBoxes[i]!, scratchHit)) {
        if (!hit || scratchHit.t < scratchBest.t) {
          hit = true;
          scratchBest.t = scratchHit.t;
          scratchBest.nx = scratchHit.nx;
          scratchBest.ny = scratchHit.ny;
          scratchBest.nz = scratchHit.nz;
        }
      }
    }

    if (!hit) {
      x += dx;
      y += dy;
      z += dz;
      remaining = 0;
      break;
    }

    // Advance to just before the contact.
    const travel = scratchBest.t;
    x += dx * travel;
    y += dy * travel;
    z += dz * travel;
    x += scratchBest.nx * SKIN;
    y += scratchBest.ny * SKIN;
    z += scratchBest.nz * SKIN;

    if (scratchBest.ny > 0) grounded = true;

    // Slide: remove the velocity component going into the surface.
    const into = vx * scratchBest.nx + vy * scratchBest.ny + vz * scratchBest.nz;
    if (into < 0) {
      vx -= scratchBest.nx * into;
      vy -= scratchBest.ny * into;
      vz -= scratchBest.nz * into;
    }
    remaining = remaining * (1 - travel);
  }

  moveResult.x = x;
  moveResult.y = y;
  moveResult.z = z;
  moveResult.vx = vx;
  moveResult.vy = vy;
  moveResult.vz = vz;
  moveResult.grounded = grounded;
  return moveResult;
}

/** Downward probe used for the grounded test after the move has settled. */
export function probeGround(
  px: number,
  py: number,
  pz: number,
  distance: number,
  hull: Hull,
  world: CollisionWorld,
): boolean {
  scratchBoxes.length = 0;
  world.query(
    px - hull.radius,
    py - distance,
    pz - hull.radius,
    px + hull.radius,
    py + hull.height,
    pz + hull.radius,
    scratchBoxes,
  );
  for (let i = 0; i < scratchBoxes.length; i++) {
    if (sweepBox(px, py, pz, 0, -distance, 0, hull, scratchBoxes[i]!, scratchHit)) {
      if (scratchHit.ny > 0) return true;
    }
  }
  return false;
}
