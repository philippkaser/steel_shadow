/**
 * Authoritative shot resolution, with lag compensation.
 *
 * The whole of `docs/architecture.md` §4 in one function, and the doc's own
 * warning about it is worth repeating: this is the single highest-value thing
 * to unit-test in the project, and the thing most likely to be subtly wrong for
 * six months. Everything it needs is a pure function in `shared/sim/`, so
 * `combat.test.ts` can drive it with no server, no sockets and no clock.
 *
 * ── The consequence, said out loud ───────────────────────────────────────────
 *
 * With 250 ms of compensation, players WILL be shot after reaching cover. That
 * is the correct trade for a browser game with variable latency, and it is the
 * brief's number. §11.4 proposes 200 ms because permanent loss makes the
 * feeling worse than it is in a respawn shooter; that change has not been
 * accepted, so `LAG_COMP_MAX_MS` is still 250 and moving it is a one-constant
 * change here.
 */

import {
  HITBOX_VOLUMES,
  INTERP_BUFFER_MS,
  IMPACT_MATERIAL,
  LAG_COMP_MAX_MS,
  TICK_MS,
  damageAtRange,
  rayVsCapsule,
  rayVsSphere,
  raycastWorld,
  type CollisionWorld,
  type FiredShot,
  type HitboxConfig,
  type RayHit,
  type WeaponConfig,
} from "@steel/shared";
import { createVolume, type HitboxHistory, type Volume } from "./history.ts";

/** Everything the resolver needs to know about something that can be shot. */
export interface CombatTarget {
  eid: number;
  /** Slot in the hitbox history, or -1 if it could not be tracked. */
  slot: number;
  hitbox: HitboxConfig;
  alive: boolean;
}

export interface ShotResolution {
  /** Entity hit, or 0 for "the world" / nothing. */
  hitEid: number;
  /**
   * Entity id of the BOX the round hit, or 0 for static geometry.
   *
   * Set only when `hitEid` is 0 — a round stops at the first thing it meets, so
   * it hit a body or it hit the world, never both. This is what lets the room
   * put momentum into a crate: without it the resolver knew a round had landed
   * on a physics prop, said so in the impact material, and threw the id away.
   */
  hitBoxEid: number;
  zone: number;
  /** Metres from muzzle to impact. */
  distance: number;
  /** Post-falloff, post-zone damage, rounded. 0 when nothing was hit. */
  damage: number;
  ix: number;
  iy: number;
  iz: number;
  nx: number;
  ny: number;
  nz: number;
  material: number;
  /** How far back the rewind actually went, for the diagnostics HUD. */
  rewindMs: number;
}

export function createShotResolution(): ShotResolution {
  return {
    hitEid: 0,
    hitBoxEid: 0,
    zone: 0,
    distance: 0,
    damage: 0,
    ix: 0,
    iy: 0,
    iz: 0,
    nx: 0,
    ny: 0,
    nz: 0,
    material: IMPACT_MATERIAL.Concrete,
    rewindMs: 0,
  };
}

const volume: Volume = createVolume();
const worldHit: RayHit = { t: 0, nx: 0, ny: 0, nz: 0, id: 0, zone: 0 };
const capsuleHit: RayHit = { t: 0, nx: 0, ny: 0, nz: 0, id: 0, zone: 0 };

/**
 * How far back to rewind for a given client, in milliseconds.
 *
 * Half the round trip puts us at the moment the client's snapshot left the
 * server; the interpolation buffer accounts for the client deliberately
 * rendering that snapshot 100 ms in the past. The sum is what the shooter was
 * actually looking at. Clamped, because an arbitrarily laggy client must not be
 * able to shoot arbitrarily far into everyone else's past.
 */
export function rewindMsFor(rttMs: number): number {
  const raw = rttMs * 0.5 + INTERP_BUFFER_MS;
  if (raw < 0) return 0;
  return raw > LAG_COMP_MAX_MS ? LAG_COMP_MAX_MS : raw;
}

/**
 * Resolve one shot against rewound hitboxes and present-time geometry.
 *
 * Returns the resolution in `out`. `hitEid === 0` with a non-zero distance
 * means the round hit the world; a distance equal to the weapon's range means
 * it hit nothing at all and the impact fields are the end of its travel.
 */
export function resolveShot(
  history: HitboxHistory,
  world: CollisionWorld,
  shooterEid: number,
  cfg: WeaponConfig,
  shot: FiredShot,
  serverTick: number,
  rewindMs: number,
  targets: readonly CombatTarget[],
  out: ShotResolution,
  /**
   * Entities this cast must pretend are not there.
   *
   * Only ever non-empty for a piercing weapon, where it holds everything the
   * same sample has already gone through. Passing an ignore set and re-casting
   * is deliberately how penetration is built rather than "collect every
   * intersection and sort": the rewind, the wall bound, the zone multiplier and
   * the falloff are all already correct in this function, and a second
   * traversal that reimplemented them would be a second definition of what a
   * hit is. `pierce` is capped at 16, so the repeated casts are bounded and
   * tiny next to one tick of movement.
   */
  ignore: ReadonlySet<number> | null = null,
): ShotResolution {
  out.hitEid = 0;
  out.hitBoxEid = 0;
  out.zone = 0;
  out.damage = 0;
  out.rewindMs = rewindMs;

  const ox = shot.originX;
  const oy = shot.originY;
  const oz = shot.originZ;
  const dx = shot.dirX;
  const dy = shot.dirY;
  const dz = shot.dirZ;
  const maxT = cfg.rangeM;

  // The moment the shot happened, in ticks, then rewound. The sub-tick byte is
  // what stops a 33 ms grid from deciding a 250 ms duel.
  const shotTick = serverTick + (shot.subtick & 0xff) / 255;
  const targetTick = shotTick - rewindMs / TICK_MS;

  // 1. The world, at PRESENT time. Static geometry does not move, so there is
  //    nothing to rewind and rewinding it would be a second definition of the
  //    map. One cast, not one per candidate.
  const wallT = raycastWorld(world, ox, oy, oz, dx, dy, dz, maxT, worldHit);
  const limit = wallT >= 0 ? wallT : maxT;

  // 2. Rewound hitboxes, nearest wins. Bounded by the wall, so an entity behind
  //    cover is never a candidate in the first place.
  let bestT = limit;
  let bestEid = 0;
  let bestIndex = -1;
  let bestZone = 0;
  let bestNx = 0;
  let bestNy = 0;
  let bestNz = 0;

  for (let i = 0; i < targets.length; i++) {
    const target = targets[i]!;
    if (!target.alive || target.slot < 0) continue;
    if (target.eid === shooterEid) continue; // you cannot shoot yourself
    if (ignore !== null && ignore.has(target.eid)) continue; // already pierced

    for (let zone = 0; zone < HITBOX_VOLUMES; zone++) {
      if (!history.sample(target.slot, zone, targetTick, volume)) continue;

      const t =
        volume.ax === volume.bx && volume.ay === volume.by && volume.az === volume.bz
          ? sphereWithNormal(ox, oy, oz, dx, dy, dz, volume, bestT)
          : rayVsCapsule(
              ox,
              oy,
              oz,
              dx,
              dy,
              dz,
              volume.ax,
              volume.ay,
              volume.az,
              volume.bx,
              volume.by,
              volume.bz,
              volume.radius,
              bestT,
              capsuleHit,
            );
      if (t < 0 || t >= bestT) continue;

      bestT = t;
      bestEid = target.eid;
      bestIndex = i;
      bestZone = zone;
      bestNx = capsuleHit.nx;
      bestNy = capsuleHit.ny;
      bestNz = capsuleHit.nz;
    }
  }

  if (bestEid !== 0) {
    const mult = targets[bestIndex]!.hitbox.zones[bestZone]!.damageMult;
    out.hitEid = bestEid;
    out.zone = bestZone;
    out.distance = bestT;
    // Rounded once, at the end. Rounding the falloff and the multiplier
    // separately makes a headshot at 30 m depend on which order they applied.
    out.damage = Math.max(1, Math.round(damageAtRange(cfg, bestT) * mult));
    out.ix = ox + dx * bestT;
    out.iy = oy + dy * bestT;
    out.iz = oz + dz * bestT;
    out.nx = bestNx;
    out.ny = bestNy;
    out.nz = bestNz;
    out.material = IMPACT_MATERIAL.Flesh;
    return out;
  }

  out.distance = limit;
  out.ix = ox + dx * limit;
  out.iy = oy + dy * limit;
  out.iz = oz + dz * limit;
  if (wallT >= 0) {
    out.nx = worldHit.nx;
    out.ny = worldHit.ny;
    out.nz = worldHit.nz;
    out.hitBoxEid = worldHit.id;
    out.material = worldHit.id === 0 ? IMPACT_MATERIAL.Concrete : IMPACT_MATERIAL.Metal;
  } else {
    // Nothing at all: the round ran out of range in open air. The impact point
    // is still reported so the tracer has somewhere to end.
    out.nx = -dx;
    out.ny = -dy;
    out.nz = -dz;
    out.material = IMPACT_MATERIAL.Concrete;
  }
  return out;
}

/** A degenerate capsule is a sphere; `rayVsCapsule` handles it but this is cheaper. */
function sphereWithNormal(
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  v: Volume,
  maxT: number,
): number {
  const t = rayVsSphere(ox, oy, oz, dx, dy, dz, v.ax, v.ay, v.az, v.radius, maxT);
  if (t < 0) return -1;
  const inv = 1 / v.radius;
  capsuleHit.nx = (ox + t * dx - v.ax) * inv;
  capsuleHit.ny = (oy + t * dy - v.ay) * inv;
  capsuleHit.nz = (oz + t * dz - v.az) * inv;
  return t;
}
