/**
 * Anything that flies, bounces and settles.
 *
 * Grenades, mines, canisters and swarm seekers all move the same way: a sphere
 * under gravity, swept against the world, reflected off whatever it meets. This
 * is that step, and it is deliberately NOT `moveAndSlide`.
 *
 * ── Why not `moveAndSlide` ───────────────────────────────────────────────────
 *
 * The movement solver slides: it removes the velocity component going into a
 * surface and keeps the rest. That is exactly right for a person walking into a
 * wall and exactly wrong for a grenade hitting one — a grenade that slid down
 * walls and never came off them would have no arc, and the arc is the whole
 * skill of throwing it. Bouncing needs the reflected component back, scaled by
 * restitution, which is one line the movement solver must never grow.
 *
 * ── Why the server can afford to be exact and the client is not asked to ─────
 *
 * Nobody predicts a grenade, for the same reason nobody predicts a crate
 * (`sim/collision.ts`): a thrown device is not a function of the local command
 * stream after the tick it leaves the hand. So this runs on the authority and
 * the result is replicated. It lives in `shared/` anyway because it is pure
 * arithmetic over `CollisionWorld` and belongs with the other movement rules —
 * and because the day a client wants to draw a throw ARC preview, the preview
 * has to be the same curve the grenade will actually take, or the preview is a
 * lie. That is the second use case, and it is why this is a function rather
 * than a method on a server class.
 */

import type { Aabb, CollisionWorld } from "./collision.ts";
import { rayVsAabb } from "./hitscan.ts";
import type { RayHit } from "./hitscan.ts";

/** How a body flies. Every one of these is a per-throwable config number. */
export interface ProjectileMaterial {
  /** Collision radius, metres. */
  readonly radius: number;
  /** Metres per second squared. Usually `MOVE.gravity`, sometimes not. */
  readonly gravity: number;
  /** Fraction of the into-surface speed returned on a bounce. 0 sticks. */
  readonly restitution: number;
  /**
   * Fraction of the ALONG-surface speed kept on a bounce.
   *
   * The number that decides whether a grenade skitters down a corridor or dies
   * where it lands, and the one players actually feel. Separate from
   * restitution because they answer different questions: restitution is "does
   * it come back up", friction is "does it keep going".
   */
  readonly friction: number;
  /** Air drag, 1/s. Applied exponentially — see the note in `stepProjectile`. */
  readonly dragPerSec: number;
  /** Below this speed after a bounce, the body is considered at rest. */
  readonly restSpeed: number;
  /**
   * Stops DEAD on its first contact, wherever that is.
   *
   * Not the same thing as `restitution: 0, friction: 0`, and the difference is
   * the whole of "the mine does not stick to walls". Those two numbers cancel
   * the velocity the body had at the moment of contact — but gravity is applied
   * at the top of the NEXT step, so a body resting against a vertical surface
   * immediately starts falling down it, and `restSpeed` only catches it once it
   * has already slid. A mine has to stay on the wall it hit, at the height it
   * hit it, because where it is IS the trap.
   *
   * It also fixes the normal at the moment of contact, which is what
   * `alignYTo` turns into the tripwire's direction. A mine that slid to the
   * floor first would shine straight up out of the corner instead of across
   * the room.
   */
  readonly sticky: boolean;
}

export interface ProjectileState {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  /** True once it has stopped moving. A resting body is skipped entirely. */
  resting: boolean;
  /** Surface normal of the last contact — where a mine sticks, and which way. */
  nx: number;
  ny: number;
  nz: number;
  /** How many surfaces it touched this step. Drives the impact sound and mark. */
  hits: number;
  /** `Aabb.id` of the last thing it touched: 0 for the world, else an entity. */
  hitId: number;
}

export function createProjectileState(): ProjectileState {
  return {
    x: 0,
    y: 0,
    z: 0,
    vx: 0,
    vy: 0,
    vz: 0,
    resting: false,
    nx: 0,
    ny: 1,
    nz: 0,
    hits: 0,
    hitId: 0,
  };
}

/** Scratch. Nothing here allocates per tick — a raid throws a lot of these. */
const boxes: Aabb[] = [];
const hit: RayHit = { t: 0, nx: 0, ny: 0, nz: 0, id: 0, zone: 0 };
const expanded: Aabb = { minX: 0, minY: 0, minZ: 0, maxX: 0, maxY: 0, maxZ: 0, id: 0 };

/** Bounces resolved in one step before giving up. A corner is two. */
const MAX_BOUNCES = 4;
/** Kept off every surface, so a resting body never re-collides at t=0. */
const SKIN = 1e-3;

/**
 * Advance one body by `dt`, bouncing off the world.
 *
 * The sweep is a RAY against boxes expanded by the body's radius — the
 * Minkowski sum — which is exact for a sphere against an axis-aligned box and
 * reuses `rayVsAabb` rather than growing a second definition of what a hit is.
 * Every box in this game is axis-aligned (`sim/collision.ts` says so and the
 * movement solver depends on it), so "exact" is not an approximation here.
 */
export function stepProjectile(
  s: ProjectileState,
  m: ProjectileMaterial,
  world: CollisionWorld,
  dt: number,
): void {
  s.hits = 0;
  if (s.resting) return;

  // Drag first, and EXPONENTIALLY. `v -= v * rate * dt` removes all of v on any
  // frame longer than 1/rate, which on the server is never — but this is the
  // house rule (CLAUDE.md §22.4) and a body that behaves differently at a
  // different tick rate is a body that behaves differently after a tick-rate
  // change nobody connected to it.
  if (m.dragPerSec > 0) {
    const k = Math.exp(-m.dragPerSec * dt);
    s.vx *= k;
    s.vy *= k;
    s.vz *= k;
  }
  s.vy -= m.gravity * dt;

  let remaining = dt;
  for (let iter = 0; iter < MAX_BOUNCES; iter++) {
    if (remaining <= 0) break;
    const dx = s.vx * remaining;
    const dy = s.vy * remaining;
    const dz = s.vz * remaining;
    const dist = Math.hypot(dx, dy, dz);
    if (dist < 1e-9) break;

    const inv = 1 / dist;
    const rx = dx * inv;
    const ry = dy * inv;
    const rz = dz * inv;

    boxes.length = 0;
    world.query(
      Math.min(s.x, s.x + dx) - m.radius,
      Math.min(s.y, s.y + dy) - m.radius,
      Math.min(s.z, s.z + dz) - m.radius,
      Math.max(s.x, s.x + dx) + m.radius,
      Math.max(s.y, s.y + dy) + m.radius,
      Math.max(s.z, s.z + dz) + m.radius,
      boxes,
    );

    let best = -1;
    let bnx = 0;
    let bny = 0;
    let bnz = 0;
    let bid = 0;
    for (let i = 0; i < boxes.length; i++) {
      const b = boxes[i]!;
      expanded.minX = b.minX - m.radius;
      expanded.minY = b.minY - m.radius;
      expanded.minZ = b.minZ - m.radius;
      expanded.maxX = b.maxX + m.radius;
      expanded.maxY = b.maxY + m.radius;
      expanded.maxZ = b.maxZ + m.radius;
      const t = rayVsAabb(s.x, s.y, s.z, rx, ry, rz, expanded, dist, hit);
      // t === 0 with a zero normal is "already inside", which for a body that
      // has been depenetrated every tick means a numerical graze rather than a
      // real contact. Taking it would stall the loop against its own skin.
      if (t < 0 || (hit.nx === 0 && hit.ny === 0 && hit.nz === 0)) continue;
      if (best < 0 || t < best) {
        best = t;
        bnx = hit.nx;
        bny = hit.ny;
        bnz = hit.nz;
        bid = b.id ?? 0;
      }
    }

    if (best < 0) {
      s.x += dx;
      s.y += dy;
      s.z += dz;
      break;
    }

    // Up to the surface, then clear of it by the skin.
    s.x += rx * best + bnx * SKIN;
    s.y += ry * best + bny * SKIN;
    s.z += rz * best + bnz * SKIN;
    s.nx = bnx;
    s.ny = bny;
    s.nz = bnz;
    s.hitId = bid;
    s.hits++;

    // A sticky body's flight ends here, on the surface it touched, with the
    // normal of that surface. Before the reflection, not after — see `sticky`.
    if (m.sticky) {
      s.vx = 0;
      s.vy = 0;
      s.vz = 0;
      s.resting = true;
      return;
    }

    // Reflect. `into` is negative when approaching, so the bounce ADDS
    // `-(1 + e) * into` along the normal: at e = 0 that cancels the approach
    // exactly (a dead stop against the surface) and at e = 1 it reverses it.
    const into = s.vx * bnx + s.vy * bny + s.vz * bnz;
    if (into < 0) {
      const bounce = -(1 + m.restitution) * into;
      s.vx += bnx * bounce;
      s.vy += bny * bounce;
      s.vz += bnz * bounce;
      // Tangential friction, applied to what is left after the reflection.
      const along = s.vx * bnx + s.vy * bny + s.vz * bnz;
      const tx = s.vx - bnx * along;
      const ty = s.vy - bny * along;
      const tz = s.vz - bnz * along;
      s.vx = bnx * along + tx * m.friction;
      s.vy = bny * along + ty * m.friction;
      s.vz = bnz * along + tz * m.friction;
    }

    remaining -= (best / dist) * remaining;
  }

  // At rest, and only ON something. A body drifting slowly through open air is
  // still in flight; one that has touched a surface and has nothing left is
  // done, and freezing it is what stops a grenade jittering on the floor for
  // the rest of the raid and costing a snapshot record every tick.
  if (s.hits > 0 && Math.hypot(s.vx, s.vy, s.vz) < m.restSpeed) {
    s.resting = true;
    s.vx = 0;
    s.vy = 0;
    s.vz = 0;
  }
}

/**
 * Point a body at a target and give it a speed. Used by the swarm seekers.
 *
 * A TURN RATE rather than an assignment, because CLAUDE.md is explicit about
 * what happens otherwise: "The AI must pay for its reactions in the same
 * currency the player does. A drone whose facing is assigned rather than slewed
 * can acquire and fire in one tick from any angle." A seeker that snaps onto
 * its target is unavoidable; one that has to turn can be dodged, and being
 * dodgeable is the whole reason the swarm is interesting rather than lethal.
 */
export function steerTowards(
  s: ProjectileState,
  tx: number,
  ty: number,
  tz: number,
  speed: number,
  turnPerSec: number,
  dt: number,
): void {
  const dx = tx - s.x;
  const dy = ty - s.y;
  const dz = tz - s.z;
  const d = Math.hypot(dx, dy, dz);
  if (d < 1e-6) return;
  const wantX = (dx / d) * speed;
  const wantY = (dy / d) * speed;
  const wantZ = (dz / d) * speed;
  // Exponential approach, not a lerp by `rate * dt` — the house rule again.
  const k = 1 - Math.exp(-turnPerSec * dt);
  s.vx += (wantX - s.vx) * k;
  s.vy += (wantY - s.vy) * k;
  s.vz += (wantZ - s.vz) * k;
}
