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
  /**
   * 0 or absent means immovable world geometry. Non-zero identifies a dynamic
   * body (an entity id), so the caller can tell "I hit a wall" from "I hit a
   * crate, which ought to move".
   */
  id?: number;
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

/**
 * Cell size of the static broadphase grid, metres.
 *
 * Sized against what actually queries this world: a player's swept hull is
 * under a metre across and a drone's line of sight is tens of metres long, so
 * cells want to be big enough that a walk step touches one or two of them and
 * small enough that a raid map's floor slab does not land in every cell there
 * is. 8 m is roughly a room.
 */
const GRID_CELL_M = 8;

/** Cells one box may occupy before it is treated as spanning the whole map. */
const MAX_CELLS_PER_BOX = 512;

/**
 * The static world, behind a uniform grid on X and Z.
 *
 * M0 queried this brute force and said in a comment that it would become a grid
 * "when the map grows" — the raid map is that growth: 20 boxes became about two
 * hundred, and every one of them was being tested against every sweep iteration
 * of every player and every drone raycast, thirty times a second.
 *
 * ── The one property that must not change ────────────────────────────────────
 *
 * `query` returns boxes in a STABLE order, and stable means the same order on
 * the client and on the server, because the order decides which surface wins a
 * tie and a tie resolved two ways is a desync. A grid threatens that: the
 * obvious implementation walks cells and appends whatever each holds, so a box
 * straddling two cells comes out twice and the order follows the cell walk
 * rather than the array.
 *
 * So the cells hold INDICES into the original array, each cell's list is
 * ascending, and the walk merges them into ascending order with a stamp array
 * rejecting duplicates. The result is exactly what brute force would have
 * produced — asserted directly in `collision.test.ts` against a few thousand
 * random queries — and array order stays the authority it always was.
 *
 * Y is not bucketed. A raid map is wide and short: bucketing the axis with the
 * least extent costs memory and rejects almost nothing that X and Z did not.
 */
export class StaticAabbWorld implements CollisionWorld {
  private readonly cells: Int32Array[];
  private readonly cols: number;
  private readonly rows: number;
  private readonly originX: number;
  private readonly originZ: number;
  /**
   * Boxes too large to bucket, tested on every query.
   *
   * A raid map's floor is one box a hundred metres across; putting it in every
   * cell it touches would make the grid a slower brute force. It goes here
   * instead, where it costs one compare per query like it used to.
   */
  private readonly spanning: Int32Array;
  /** Per-index "already emitted for this query" stamp. See the order note. */
  private readonly stamp: Int32Array;
  private queryId = 0;
  /** Reused merge cursor, one per cell touched. `query` allocates nothing. */
  private readonly cursor: number[] = [];
  private readonly lists: Int32Array[] = [];

  constructor(readonly boxes: readonly Aabb[]) {
    let minX = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxZ = -Infinity;
    for (const b of boxes) {
      if (b.minX < minX) minX = b.minX;
      if (b.minZ < minZ) minZ = b.minZ;
      if (b.maxX > maxX) maxX = b.maxX;
      if (b.maxZ > maxZ) maxZ = b.maxZ;
    }
    if (boxes.length === 0) {
      minX = 0;
      minZ = 0;
      maxX = 0;
      maxZ = 0;
    }
    this.originX = minX;
    this.originZ = minZ;
    this.cols = Math.max(1, Math.ceil((maxX - minX) / GRID_CELL_M) + 1);
    this.rows = Math.max(1, Math.ceil((maxZ - minZ) / GRID_CELL_M) + 1);
    this.stamp = new Int32Array(boxes.length);

    const buckets: number[][] = Array.from({ length: this.cols * this.rows }, () => []);
    const spanning: number[] = [];
    for (let i = 0; i < boxes.length; i++) {
      const b = boxes[i]!;
      const x0 = this.cellX(b.minX);
      const x1 = this.cellX(b.maxX);
      const z0 = this.cellZ(b.minZ);
      const z1 = this.cellZ(b.maxZ);
      if ((x1 - x0 + 1) * (z1 - z0 + 1) > MAX_CELLS_PER_BOX) {
        spanning.push(i);
        continue;
      }
      for (let cz = z0; cz <= z1; cz++) {
        for (let cx = x0; cx <= x1; cx++) buckets[cz * this.cols + cx]!.push(i);
      }
    }
    // Frozen into typed arrays: this is read every tick and never written again.
    this.cells = buckets.map((b) => Int32Array.from(b));
    this.spanning = Int32Array.from(spanning);
  }

  private cellX(x: number): number {
    const c = Math.floor((x - this.originX) / GRID_CELL_M);
    return c < 0 ? 0 : c >= this.cols ? this.cols - 1 : c;
  }

  private cellZ(z: number): number {
    const c = Math.floor((z - this.originZ) / GRID_CELL_M);
    return c < 0 ? 0 : c >= this.rows ? this.rows - 1 : c;
  }

  query(
    minX: number,
    minY: number,
    minZ: number,
    maxX: number,
    maxY: number,
    maxZ: number,
    out: Aabb[],
  ): void {
    // The stamp is "emitted during query N". It only has to be unique, so it
    // wraps by clearing rather than by growing — an i32 counter would otherwise
    // alias after two billion queries and start dropping boxes from results,
    // which is a collision bug with a two-billion-query reproduction.
    if (this.queryId >= 0x7fffffff) {
      this.stamp.fill(0);
      this.queryId = 0;
    }
    const id = ++this.queryId;
    const boxes = this.boxes;

    // Gather the candidate lists, then k-way merge them so `out` comes back in
    // ascending index order — the same order brute force produced.
    const lists = this.lists;
    const cursor = this.cursor;
    lists.length = 0;
    cursor.length = 0;
    if (this.spanning.length > 0) {
      lists.push(this.spanning);
      cursor.push(0);
    }
    const x0 = this.cellX(minX);
    const x1 = this.cellX(maxX);
    const z0 = this.cellZ(minZ);
    const z1 = this.cellZ(maxZ);
    for (let cz = z0; cz <= z1; cz++) {
      const row = cz * this.cols;
      for (let cx = x0; cx <= x1; cx++) {
        const cell = this.cells[row + cx]!;
        if (cell.length === 0) continue;
        lists.push(cell);
        cursor.push(0);
      }
    }

    for (;;) {
      let best = -1;
      let bestList = -1;
      for (let l = 0; l < lists.length; l++) {
        const c = cursor[l]!;
        const list = lists[l]!;
        if (c >= list.length) continue;
        const v = list[c]!;
        if (best === -1 || v < best) {
          best = v;
          bestList = l;
        }
      }
      if (best === -1) break;
      cursor[bestList] = cursor[bestList]! + 1;
      // The same box reached through two cells. Emitted once, at its first turn.
      if (this.stamp[best] === id) continue;
      this.stamp[best] = id;

      const b = boxes[best]!;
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
/**
 * Most the hull may be pushed out of geometry in one tick, metres.
 *
 * Depenetration used to resolve in full immediately, which is fine for the
 * static world (you are never inside a wall) but not for crates: a crate that
 * moves into the player would teleport them out of it in a single tick. Bounded
 * to ~1.5 m/s, being shoved by a crate reads as being shoved rather than as a
 * glitch, and the player is still out within a few ticks.
 */
const MAX_DEPEN_PER_STEP = 0.05;
/** Below this, a delta component is treated as parallel to the slab. */
const PARALLEL_EPS = 1e-9;
const MAX_SLIDE_ITERATIONS = 4;

export interface SweepHit {
  t: number;
  nx: number;
  ny: number;
  nz: number;
  id: number;
}

/**
 * Ray-vs-slab against the Minkowski sum of `box` and the hull. Returns the
 * entry time in [0,1] along `d` and the surface normal, or null.
 *
 * ── Why the entry comparisons are `>=` and not `>` ───────────────────────────
 *
 * A hull resting EXACTLY on a face enters it at t = 0. With a strict `>` that
 * tie leaves `axis` at −1, the function reports no hit, and the caller moves
 * straight into the surface — to be shoved back out by depenetration on the
 * next tick, forever. Nothing noticed until M3, because the outcome of the
 * oscillation is "you stand still against the wall", which is what walking into
 * a wall looks like anyway.
 *
 * It stops being invisible the moment there are stairs. Walking up to a step
 * puts the hull flush against it — the slide loop parks it there deliberately —
 * and a flush hull produced no CONTACT, so the step-up in `moveAndSlide` was
 * never offered the one case it exists for. The player stopped dead at the
 * first tread of every staircase on the map.
 *
 * `>=` reports the flush case as a real hit with a real normal, which it is.
 * A hull genuinely INSIDE the box still reports nothing — every axis's entry
 * time is negative there, so none of them beats `tMin`, `axis` stays −1, and
 * depenetration keeps its job.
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
    if (t1 >= tMin) {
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
    if (t1 >= tMin) {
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
    if (t1 >= tMin) {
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
  out.id = box.id ?? 0;
  return true;
}

/** Scratch, reused so the sim allocates nothing per tick. */
const scratchBoxes: Aabb[] = [];
const scratchHit: SweepHit = { t: 0, nx: 0, ny: 0, nz: 0, id: 0 };
const scratchBest: SweepHit = { t: 0, nx: 0, ny: 0, nz: 0, id: 0 };

/** A surface the hull ran into during a move. */
export interface Contact {
  /** `Aabb.id` of what was hit. 0 for immovable world geometry. */
  id: number;
  nx: number;
  ny: number;
  nz: number;
  /** Speed lost into the surface, m/s. What a push should be proportional to. */
  impactSpeed: number;
  /** Where the hull was when it made contact. */
  x: number;
  y: number;
  z: number;
}

export const MAX_CONTACTS = 4;

export interface MoveResult {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  /** True if a surface with an upward normal was contacted during the move. */
  grounded: boolean;
  /** Contacts made this step, valid up to `contactCount`. Reused — copy to keep. */
  contacts: Contact[];
  contactCount: number;
}

function createMoveResult(): MoveResult {
  return {
    x: 0,
    y: 0,
    z: 0,
    vx: 0,
    vy: 0,
    vz: 0,
    grounded: false,
    contacts: Array.from({ length: MAX_CONTACTS }, () => ({
      id: 0,
      nx: 0,
      ny: 0,
      nz: 0,
      impactSpeed: 0,
      x: 0,
      y: 0,
      z: 0,
    })),
    contactCount: 0,
  };
}

/** Reused output so `moveAndSlide` allocates nothing. Copy it if you keep it. */
const moveResult = createMoveResult();
/** The second candidate path, when a step-up is attempted. See `moveAndSlide`. */
const steppedResult = createMoveResult();

function copyMoveResult(src: MoveResult, dst: MoveResult): void {
  dst.x = src.x;
  dst.y = src.y;
  dst.z = src.z;
  dst.vx = src.vx;
  dst.vy = src.vy;
  dst.vz = src.vz;
  dst.grounded = src.grounded;
  dst.contactCount = src.contactCount;
  for (let i = 0; i < src.contactCount; i++) {
    const a = src.contacts[i]!;
    const b = dst.contacts[i]!;
    b.id = a.id;
    b.nx = a.nx;
    b.ny = a.ny;
    b.nz = a.nz;
    b.impactSpeed = a.impactSpeed;
    b.x = a.x;
    b.y = a.y;
    b.z = a.z;
  }
}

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
  ignoreId = 0,
): void {
  out.x = px;
  out.y = py;
  out.z = pz;
  // Budget is per call, not per pass, so MAX_DEPEN_PER_STEP is the real
  // per-tick bound rather than half of it.
  let budget = MAX_DEPEN_PER_STEP;
  for (let pass = 0; pass < 2; pass++) {
    if (budget <= 0) return;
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
      if (ignoreId !== 0 && b.id === ignoreId) continue;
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
    let push = bestDepth + SKIN;
    if (push > budget) push = budget;
    budget -= push;
    out.x += bx * push;
    out.y += by * push;
    out.z += bz * push;
  }
}

const depenOut = { x: 0, y: 0, z: 0 };

/**
 * The collide-and-slide loop, from an already-depenetrated start.
 *
 * Split out of `moveAndSlide` so a step-up attempt can run the IDENTICAL solver
 * from a raised position rather than an approximation of it. Two slightly
 * different notions of "how far can I get" would be two definitions of where a
 * wall is, and the step would disagree with the walk.
 */
function slideInto(
  out: MoveResult,
  px: number,
  py: number,
  pz: number,
  vx: number,
  vy: number,
  vz: number,
  dt: number,
  hull: Hull,
  world: CollisionWorld,
  ignoreId: number,
): MoveResult {
  let x = px;
  let y = py;
  let z = pz;
  let grounded = false;
  let remaining = dt;
  let contactCount = 0;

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
      if (ignoreId !== 0 && scratchBoxes[i]!.id === ignoreId) continue;
      if (sweepBox(x, y, z, dx, dy, dz, hull, scratchBoxes[i]!, scratchHit)) {
        if (!hit || scratchHit.t < scratchBest.t) {
          hit = true;
          scratchBest.t = scratchHit.t;
          scratchBest.nx = scratchHit.nx;
          scratchBest.ny = scratchHit.ny;
          scratchBest.nz = scratchHit.nz;
          scratchBest.id = scratchHit.id;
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

    if (contactCount < MAX_CONTACTS) {
      const c = out.contacts[contactCount]!;
      c.id = scratchBest.id;
      c.nx = scratchBest.nx;
      c.ny = scratchBest.ny;
      c.nz = scratchBest.nz;
      c.impactSpeed = into < 0 ? -into : 0;
      c.x = x;
      c.y = y;
      c.z = z;
      contactCount++;
    }

    if (into < 0) {
      vx -= scratchBest.nx * into;
      vy -= scratchBest.ny * into;
      vz -= scratchBest.nz * into;
    }
    remaining = remaining * (1 - travel);
  }

  out.x = x;
  out.y = y;
  out.z = z;
  out.vx = vx;
  out.vy = vy;
  out.vz = vz;
  out.grounded = grounded;
  out.contactCount = contactCount;
  return out;
}

/**
 * How far a pure translation gets before something stops it, as a fraction.
 *
 * One sweep, no sliding: this is used for the two vertical probes of a step-up,
 * and a step-up that slid sideways on the way up would be a player climbing a
 * wall diagonally.
 */
function sweepTranslate(
  x: number,
  y: number,
  z: number,
  dx: number,
  dy: number,
  dz: number,
  hull: Hull,
  world: CollisionWorld,
  ignoreId: number,
): number {
  scratchBoxes.length = 0;
  world.query(
    Math.min(x, x + dx) - hull.radius,
    Math.min(y, y + dy),
    Math.min(z, z + dz) - hull.radius,
    Math.max(x, x + dx) + hull.radius,
    Math.max(y, y + dy) + hull.height,
    Math.max(z, z + dz) + hull.radius,
    scratchBoxes,
  );
  let t = 1;
  for (let i = 0; i < scratchBoxes.length; i++) {
    if (ignoreId !== 0 && scratchBoxes[i]!.id === ignoreId) continue;
    if (sweepBox(x, y, z, dx, dy, dz, hull, scratchBoxes[i]!, scratchHit)) {
      if (scratchHit.t < t) t = scratchHit.t;
    }
  }
  return t;
}

/** Horizontal distance between two points. The step-up's tie-breaker. */
function flatDist(ax: number, az: number, bx: number, bz: number): number {
  const dx = bx - ax;
  const dz = bz - az;
  return Math.sqrt(dx * dx + dz * dz);
}

/** Below this much extra travel, a step-up is not worth taking. Metres. */
const STEP_UP_GAIN_EPS = 1e-4;

/**
 * Integrate one step of motion against static geometry, sliding along contacts.
 * Pure arithmetic and comparisons over a stable box order — reproducible on any
 * engine, which is what prediction depends on.
 *
 * ── Step-up, and why M3 needed it ────────────────────────────────────────────
 *
 * Until M3 this solver had none, and nothing noticed: the greybox's "steps" are
 * 0.8 m boxes, a jump clears 0.93 m, and a shooting range is one storey tall. A
 * DENSE VERTICAL map is the brief's own words for M3's map, and without step-up
 * the only way up fifteen metres is nineteen jumps — every vertical face,
 * however low, stops a walking player dead, because sliding removes the whole
 * component going into the surface and a 12 cm kerb has the same normal a wall
 * does.
 *
 * The implementation is deliberately "run the solver twice and keep the better
 * answer" rather than a special case inside the slide loop:
 *
 *   1. Slide normally.
 *   2. Sweep up by `stepHeight`, slide again from there with the vertical
 *      velocity removed, then sweep back down.
 *   3. Take whichever went FURTHER along the floor plane.
 *
 * That has three properties worth the extra sweeps. It cannot climb anything
 * the raised hull would not fit through, because step two is the same collision
 * code and not a relaxation of it. It costs nothing on an unobstructed step —
 * the fast path is a single `flatDist` compare against a move that was not
 * blocked. And a step-up that ends in mid-air is REJECTED at step three, so
 * walking off a ledge is still walking off a ledge rather than a hop.
 *
 * `stepHeight` is 0 for everything that is not a person. A drone that could
 * step up would climb the air.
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
  /** Dynamic body to pass through this step. See PROP.yieldTicks. */
  ignoreId = 0,
  /** Tallest ledge this mover can walk up, metres. 0 disables step-up. */
  stepHeight = 0,
): MoveResult {
  depenetrate(px, py, pz, hull, world, depenOut, ignoreId);
  const sx = depenOut.x;
  const sy = depenOut.y;
  const sz = depenOut.z;

  slideInto(moveResult, sx, sy, sz, vx, vy, vz, dt, hull, world, ignoreId);

  if (stepHeight <= 0) return moveResult;
  // Nothing was in the way, so there is nothing to step over. This is the
  // common case and it costs one comparison.
  if (moveResult.contactCount === 0) return moveResult;
  // Rising: you cannot step up while you are already going up. Without this a
  // jump into a wall converts into a climb.
  if (vy > 0) return moveResult;

  const flat = Math.sqrt(vx * vx + vz * vz);
  if (flat <= 0) return moveResult;

  const up = sweepTranslate(sx, sy, sz, 0, stepHeight, 0, hull, world, ignoreId);
  const lift = stepHeight * up - (up < 1 ? SKIN : 0);
  if (lift <= SKIN) return moveResult;

  // Horizontal only from the raised position: re-applying gravity here would
  // pull the hull back into the face it is trying to clear.
  slideInto(steppedResult, sx, sy + lift, sz, vx, 0, vz, dt, hull, world, ignoreId);

  const gained =
    flatDist(sx, sz, steppedResult.x, steppedResult.z) -
    flatDist(sx, sz, moveResult.x, moveResult.z);
  if (gained <= STEP_UP_GAIN_EPS) return moveResult;

  // Back down onto whatever is under the new position. A little further than we
  // rose, so a step DOWN of the same size lands rather than floats.
  const drop = lift + stepHeight;
  const down = sweepTranslate(
    steppedResult.x,
    steppedResult.y,
    steppedResult.z,
    0,
    -drop,
    0,
    hull,
    world,
    ignoreId,
  );
  // Nothing underneath: the "step" walked out over a gap. Keep the blocked move
  // — falling off a ledge must not be turned into a hop over it.
  if (down >= 1) return moveResult;

  steppedResult.y = steppedResult.y - drop * down + SKIN;
  // Standing on the tread: no residual vertical motion, and grounded, or the
  // next tick starts by falling off the step just climbed.
  steppedResult.vy = 0;
  steppedResult.grounded = true;
  copyMoveResult(steppedResult, moveResult);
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
  ignoreId = 0,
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
    if (ignoreId !== 0 && scratchBoxes[i]!.id === ignoreId) continue;
    if (sweepBox(px, py, pz, 0, -distance, 0, hull, scratchBoxes[i]!, scratchHit)) {
      if (scratchHit.ny > 0) return true;
    }
  }
  return false;
}

/**
 * Collision against dynamic bodies — the physics props.
 *
 * Rebuilt every tick from replicated prop transforms, so that BOTH sides can
 * collide the player against crates: the server from its Rapier state, the
 * client from the newest snapshot it has received.
 *
 * The agreement property this relies on is worth stating plainly. A prop that
 * is asleep has a transform that is byte-identical on both sides, so prediction
 * against it is exact and produces no corrections at all — which is the common
 * case, because crates spend almost all of their time at rest. A prop that is
 * *moving* is at a slightly different place on the client (which knows it as of
 * the last snapshot) than on the server (which knows it now), so standing on a
 * crate that is being shoved will produce small corrections. That is the honest
 * trade: exact when it matters, slightly soft for the second or two a crate is
 * actually in flight.
 *
 * A rotated cube is approximated by its axis-aligned bound. Settled crates are
 * axis-aligned, so the approximation is exact exactly when precision matters;
 * a crate caught mid-tumble is at most √3 too fat for a moment.
 */
export class DynamicBoxWorld implements CollisionWorld {
  /** Rebuilt in place each tick; never reallocated. */
  readonly boxes: Aabb[] = [];
  private count = 0;

  clear(): void {
    this.count = 0;
  }

  get size(): number {
    return this.count;
  }

  /** Add an axis-aligned box centred at (cx,cy,cz). */
  addBox(id: number, cx: number, cy: number, cz: number, ex: number, ey: number, ez: number): void {
    let b = this.boxes[this.count];
    if (b === undefined) {
      b = { minX: 0, minY: 0, minZ: 0, maxX: 0, maxY: 0, maxZ: 0, id };
      this.boxes.push(b);
    }
    b.id = id;
    b.minX = cx - ex;
    b.maxX = cx + ex;
    b.minY = cy - ey;
    b.maxY = cy + ey;
    b.minZ = cz - ez;
    b.maxZ = cz + ez;
    this.count++;
  }

  /** Add a cube of half-extent `half` rotated by the given unit quaternion. */
  addOrientedCube(
    id: number,
    cx: number,
    cy: number,
    cz: number,
    half: number,
    qx: number,
    qy: number,
    qz: number,
    qw: number,
  ): void {
    orientedCubeExtents(half, qx, qy, qz, qw, extentScratch);
    this.addBox(id, cx, cy, cz, extentScratch.x, extentScratch.y, extentScratch.z);
  }

  query(
    minX: number,
    minY: number,
    minZ: number,
    maxX: number,
    maxY: number,
    maxZ: number,
    out: Aabb[],
  ): void {
    for (let i = 0; i < this.count; i++) {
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

export interface Extents {
  x: number;
  y: number;
  z: number;
}

const extentScratch: Extents = { x: 0, y: 0, z: 0 };

/**
 * Axis-aligned half-extents of a cube of half-size `half` rotated by a unit
 * quaternion.
 *
 * Exported because anything asking "is the player inside this crate?" has to
 * use the SAME bounds the movement solver collides against. Testing occupancy
 * against the un-rotated half-extent while colliding against the oriented one
 * lets a tilted crate be declared solid on top of a player — and the player is
 * then shoved out of it, which is exactly the bump this is here to prevent.
 */
export function orientedCubeExtents(
  half: number,
  qx: number,
  qy: number,
  qz: number,
  qw: number,
  out: Extents,
): Extents {
  // Rows of the rotation matrix; the AABB half-extent along an axis is the box
  // half-extent times the L1 norm of that row.
  const xx = qx * qx;
  const yy = qy * qy;
  const zz = qz * qz;
  const xy = qx * qy;
  const xz = qx * qz;
  const yz = qy * qz;
  const wx = qw * qx;
  const wy = qw * qy;
  const wz = qw * qz;

  const m00 = 1 - 2 * (yy + zz);
  const m01 = 2 * (xy - wz);
  const m02 = 2 * (xz + wy);
  const m10 = 2 * (xy + wz);
  const m11 = 1 - 2 * (xx + zz);
  const m12 = 2 * (yz - wx);
  const m20 = 2 * (xz - wy);
  const m21 = 2 * (yz + wx);
  const m22 = 1 - 2 * (xx + yy);

  out.x = half * (Math.abs(m00) + Math.abs(m01) + Math.abs(m02));
  out.y = half * (Math.abs(m10) + Math.abs(m11) + Math.abs(m12));
  out.z = half * (Math.abs(m20) + Math.abs(m21) + Math.abs(m22));
  return out;
}

/**
 * Does the hull currently overlap the dynamic body with this id?
 *
 * Used to hold a yield open for as long as the player is actually inside a
 * crate. Both sides compute it from the same geometry, so the moment collision
 * resumes is the same moment on both — which is what stops the server and the
 * client disagreeing about whether the player should be shoved out.
 */
export function overlapsId(
  px: number,
  py: number,
  pz: number,
  hull: Hull,
  world: CollisionWorld,
  id: number,
): boolean {
  if (id === 0) return false;
  scratchBoxes.length = 0;
  world.query(
    px - hull.radius,
    py,
    pz - hull.radius,
    px + hull.radius,
    py + hull.height,
    pz + hull.radius,
    scratchBoxes,
  );
  for (let i = 0; i < scratchBoxes.length; i++) {
    if (scratchBoxes[i]!.id === id) return true;
  }
  return false;
}

/**
 * Two collision worlds as one. Static geometry is queried first so that, on a
 * tie, an immovable wall wins over a pushable crate — a tie broken differently
 * on the two sides would be a desync.
 */
export class CompositeWorld implements CollisionWorld {
  constructor(
    private first: CollisionWorld,
    private readonly second: CollisionWorld,
  ) {}

  /**
   * Swap the static half. Used by the in-game map change on both sides.
   *
   * Mutable rather than rebuilt because the composite is captured by reference
   * in `Prediction` and in `Room` at construction — replacing the object would
   * leave both of them colliding against the old map, which is precisely the
   * failure a map change has to avoid.
   */
  setStatic(world: CollisionWorld): void {
    this.first = world;
  }

  query(
    minX: number,
    minY: number,
    minZ: number,
    maxX: number,
    maxY: number,
    maxZ: number,
    out: Aabb[],
  ): void {
    this.first.query(minX, minY, minZ, maxX, maxY, maxZ, out);
    this.second.query(minX, minY, minZ, maxX, maxY, maxZ, out);
  }
}
