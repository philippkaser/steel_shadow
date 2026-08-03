/**
 * The M1 enemy: one sentry drone, server-simulated.
 *
 * Two decisions from `docs/architecture.md` §15 are load-bearing here and both
 * are deliberate rather than incidental:
 *
 *  1. **A drone is a kinematic body, not a dynamic one.** It steers, it does not
 *     get simulated by Rapier. Dynamic-body solvers are not reproducible enough
 *     to sit anywhere near hit registration, and a drone that tumbles is a death
 *     animation — client-side, cosmetic, never networked.
 *  2. **A drone is not solid to player movement in M1.** §15 lists three ways to
 *     make it solid and recommends server-side rewind for player-vs-drone, with
 *     a prerequisite (per-command collision bounds during reconciliation replay)
 *     that is real work and is scoped to M3. Until then you can walk through a
 *     drone. That is the cheapest option that is correct by construction rather
 *     than correct by timing, and the alternative is a prediction correction
 *     every time you brush one. **This is still an open design decision** — §15
 *     calls it a design call, not a technical one.
 *
 * A drone IS solid to hitscan, from the moment it spawns, through the same
 * lag-compensated resolver players use. It shoots through that resolver too,
 * with zero rewind, because the server has no past to reconcile with itself.
 */

import {
  AIState,
  Health,
  MOVE,
  Position,
  Rng,
  Rotation,
  STATE,
  TICK_DT,
  Velocity,
  aimDirection,
  createFiredShot,
  eyeHeight,
  moveAndSlide,
  raycastWorld,
  type CollisionWorld,
  type EnemyConfig,
  type FiredShot,
  type Hull,
} from "@steel/shared";

export const DroneBehaviour = {
  Patrol: 0,
  Engage: 1,
  /** Target lost: hold position on the last known point for a while, then patrol. */
  Search: 2,
} as const;

/** Collision hull. Narrow, because a drone that snags on doorframes reads as broken. */
const DRONE_HULL: Hull = { radius: 0.3, height: 0.55 };

/** How close a drone tries to get before it stops closing. */
const STANDOFF_M = 7.5;
/** Within this it backs off, so it never ends up inside the player's face. */
const TOO_CLOSE_M = 4.5;
/** Waypoint is reached within this. */
const WAYPOINT_EPS_M = 1.2;

/**
 * Server-only per-drone state.
 *
 * A side table rather than ECS components, for the reason architecture §7 gives
 * for inventory: this is variable-length and cold, and the component stores are
 * for fixed-size hot data. Nothing here is replicated — the client sees a drone's
 * position and health and infers the rest, which is also the anti-ESP position.
 */
interface DroneRuntime {
  cfg: EnemyConfig;
  rng: Rng;
  waypoints: { x: number; z: number }[];
  waypointIndex: number;
  /** Ticks left in the current burst, and the gap after it. */
  burstLeft: number;
  nextShotTick: number;
  /** Set when a target is first acquired; the drone cannot fire before it. */
  readyTick: number;
  lastSeenTick: number;
  lastSeenX: number;
  lastSeenY: number;
  lastSeenZ: number;
}

const runtimes = new Map<number, DroneRuntime>();

// Module scratch. `stepDrone` runs once per drone per tick and must not
// allocate — 20 drones at 30 Hz is 600 vectors a second straight to the GC.
const dirScratch = { x: 0, y: 0, z: -1 };
const facingScratch = { x: 0, y: 0, z: -1 };

export interface DroneTargetInfo {
  eid: number;
  x: number;
  y: number;
  z: number;
  flags: number;
  alive: boolean;
}

/** Register a drone and give it a patrol route. Seeded — never `Math.random`. */
export function spawnDroneRuntime(
  eid: number,
  cfg: EnemyConfig,
  seed: number,
  bounds: { minX: number; maxX: number; minZ: number; maxZ: number },
  waypointCount = 4,
): void {
  const rng = new Rng(seed);
  const waypoints: { x: number; z: number }[] = [];
  for (let i = 0; i < waypointCount; i++) {
    waypoints.push({
      x: rng.range(bounds.minX, bounds.maxX),
      z: rng.range(bounds.minZ, bounds.maxZ),
    });
  }
  runtimes.set(eid, {
    cfg,
    rng,
    waypoints,
    waypointIndex: 0,
    burstLeft: 0,
    nextShotTick: 0,
    readyTick: 0,
    lastSeenTick: -100000,
    lastSeenX: 0,
    lastSeenY: 0,
    lastSeenZ: 0,
  });
}

export function removeDroneRuntime(eid: number): void {
  runtimes.delete(eid);
}

export function resetDroneRuntimes(): void {
  runtimes.clear();
}

export function droneConfigOf(eid: number): EnemyConfig | undefined {
  return runtimes.get(eid)?.cfg;
}

/**
 * Advance one drone by a tick. Returns the number of shots it fired into `out`.
 *
 * The caller resolves those shots through the same `resolveShot` players use —
 * one implementation of "what did this ray hit", which is the rule that stops
 * AI accuracy and player accuracy from drifting apart.
 */
export function stepDrone(
  eid: number,
  world: CollisionWorld,
  targets: readonly DroneTargetInfo[],
  tick: number,
  out: FiredShot[],
): number {
  const rt = runtimes.get(eid);
  if (rt === undefined) return 0;
  if (Health.current[eid]! === 0) return 0;

  const cfg = rt.cfg;
  const x = Position.x[eid]!;
  const y = Position.y[eid]!;
  const z = Position.z[eid]!;
  const eyeY = y + cfg.hitbox.referenceHeight * 0.55;

  // --- perception -----------------------------------------------------------
  const target = acquire(rt, world, x, eyeY, z, Rotation.yaw[eid]!, targets, tick);
  if (target !== null) {
    rt.lastSeenTick = tick;
    rt.lastSeenX = target.x;
    rt.lastSeenY = target.y;
    rt.lastSeenZ = target.z;
    if (AIState.behaviour[eid] !== DroneBehaviour.Engage) {
      // Wind-up on acquisition. Without it a drone that rounds a corner kills
      // you before you have seen it, which reads as unfair rather than as hard.
      rt.readyTick = tick + cfg.weapon.windUpTicks;
      AIState.behaviour[eid] = DroneBehaviour.Engage;
    }
    AIState.targetEid[eid] = target.eid;
  } else if (AIState.behaviour[eid] === DroneBehaviour.Engage) {
    AIState.behaviour[eid] =
      tick - rt.lastSeenTick > cfg.loseTargetTicks ? DroneBehaviour.Patrol : DroneBehaviour.Search;
  } else if (
    AIState.behaviour[eid] === DroneBehaviour.Search &&
    tick - rt.lastSeenTick > cfg.loseTargetTicks
  ) {
    AIState.behaviour[eid] = DroneBehaviour.Patrol;
    AIState.targetEid[eid] = 0;
  }

  // --- steering -------------------------------------------------------------
  const behaviour = AIState.behaviour[eid]!;
  let desiredX = 0;
  let desiredZ = 0;
  let speed = cfg.patrolSpeed;
  let faceX = 0;
  let faceZ = 0;

  if (behaviour === DroneBehaviour.Engage && target !== null) {
    speed = cfg.engageSpeed;
    const dx = target.x - x;
    const dz = target.z - z;
    const dist = Math.sqrt(dx * dx + dz * dz);
    faceX = dx;
    faceZ = dz;
    if (dist > 1e-4) {
      // Close to the standoff ring, back off inside it, strafe on it. The
      // strafe is what stops a drone from being a stationary target once it has
      // arrived, and it is the cheapest thing that makes one feel alive.
      let along = 0;
      if (dist > STANDOFF_M) along = 1;
      else if (dist < TOO_CLOSE_M) along = -1;
      const strafe = along === 0 ? 1 : 0.35;
      desiredX = (dx / dist) * along + (-dz / dist) * strafe;
      desiredZ = (dz / dist) * along + (dx / dist) * strafe;
    }
  } else if (behaviour === DroneBehaviour.Search) {
    const dx = rt.lastSeenX - x;
    const dz = rt.lastSeenZ - z;
    const dist = Math.sqrt(dx * dx + dz * dz);
    faceX = dx;
    faceZ = dz;
    if (dist > WAYPOINT_EPS_M) {
      desiredX = dx / dist;
      desiredZ = dz / dist;
    }
  } else {
    const wp = rt.waypoints[rt.waypointIndex % rt.waypoints.length]!;
    const dx = wp.x - x;
    const dz = wp.z - z;
    const dist = Math.sqrt(dx * dx + dz * dz);
    faceX = dx;
    faceZ = dz;
    if (dist <= WAYPOINT_EPS_M) {
      rt.waypointIndex = (rt.waypointIndex + 1) % rt.waypoints.length;
    } else {
      desiredX = dx / dist;
      desiredZ = dz / dist;
    }
  }

  // Normalise the steering vector so combining "close" and "strafe" cannot
  // produce a drone that moves faster diagonally than it does straight.
  const dlen = Math.sqrt(desiredX * desiredX + desiredZ * desiredZ);
  if (dlen > 1) {
    desiredX /= dlen;
    desiredZ /= dlen;
  }

  const wantVx = desiredX * speed;
  const wantVz = desiredZ * speed;
  const k = Math.min(1, cfg.accel * TICK_DT);
  let vx = Velocity.x[eid]! + (wantVx - Velocity.x[eid]!) * k;
  let vz = Velocity.z[eid]! + (wantVz - Velocity.z[eid]!) * k;

  // --- hover ---------------------------------------------------------------
  // A drone holds a height above whatever is under it rather than above y=0, so
  // it rises over crates instead of clipping through them. One downward cast.
  const groundT = raycastWorld(world, x, y, z, 0, -1, 0, 12);
  const floorY = groundT >= 0 ? y - groundT : 0;
  const wantY = floorY + cfg.hoverHeight;
  const vy = (wantY - y) * 6;

  const move = moveAndSlide(x, y, z, vx, vy, vz, TICK_DT, DRONE_HULL, world);
  Position.x[eid] = move.x;
  Position.y[eid] = move.y;
  Position.z[eid] = move.z;
  Velocity.x[eid] = move.vx;
  Velocity.y[eid] = move.vy;
  Velocity.z[eid] = move.vz;

  // Face the way it is going, or the target if it has one. Snapped rather than
  // smoothed: yaw is replicated and a lerp here would be a second opinion about
  // where the drone is looking.
  if (faceX !== 0 || faceZ !== 0) {
    Rotation.yaw[eid] = Math.atan2(-faceX, -faceZ);
  }
  if (behaviour === DroneBehaviour.Engage && target !== null) {
    const dy = target.y + eyeHeight(target.flags) * 0.85 - eyeY;
    const flat = Math.sqrt(faceX * faceX + faceZ * faceZ);
    Rotation.pitch[eid] = Math.atan2(dy, flat);
  } else {
    Rotation.pitch[eid] = 0;
  }

  // --- firing ---------------------------------------------------------------
  if (behaviour !== DroneBehaviour.Engage || target === null) {
    rt.burstLeft = 0;
    return 0;
  }
  if (tick < rt.readyTick || tick < rt.nextShotTick) return 0;

  if (rt.burstLeft === 0) rt.burstLeft = cfg.weapon.burst;

  const shot = out[0]!;
  const aimX = target.x - move.x;
  const aimY = target.y + eyeHeight(target.flags) * 0.75 - eyeY;
  const aimZ = target.z - move.z;
  const yaw = Math.atan2(-aimX, -aimZ);
  const pitch = Math.atan2(aimY, Math.sqrt(aimX * aimX + aimZ * aimZ));

  // Spread is drawn from the drone's own seeded stream. Nothing predicts a
  // drone's shot, so a stateful RNG is safe here in a way it never is for a
  // player's weapon — but it is still seeded, because "no Math.random in sim
  // code" is not a rule with exceptions for the easy cases.
  const spread = cfg.weapon.spreadRad;
  const dir = aimDirection(
    yaw + rt.rng.range(-spread, spread),
    pitch + rt.rng.range(-spread, spread),
    dirScratch,
  );

  shot.shotIndex = 0;
  shot.originX = move.x;
  shot.originY = eyeY;
  shot.originZ = move.z;
  shot.dirX = dir.x;
  shot.dirY = dir.y;
  shot.dirZ = dir.z;
  shot.subtick = 0;

  rt.burstLeft--;
  rt.nextShotTick =
    tick + (rt.burstLeft > 0 ? cfg.weapon.burstGapTicks : cfg.weapon.intervalTicks);
  return 1;
}

/**
 * Nearest visible living target, or null.
 *
 * Range, then field of view, then line of sight — cheapest test first, and the
 * raycast last because it is the only one that touches the world.
 */
function acquire(
  rt: DroneRuntime,
  world: CollisionWorld,
  x: number,
  eyeY: number,
  z: number,
  yaw: number,
  targets: readonly DroneTargetInfo[],
  _tick: number,
): DroneTargetInfo | null {
  const cfg = rt.cfg;
  const rangeSq = cfg.rangeM * cfg.rangeM;
  const facing = aimDirection(yaw, 0, facingScratch);

  let best: DroneTargetInfo | null = null;
  let bestDistSq = rangeSq;

  for (let i = 0; i < targets.length; i++) {
    const t = targets[i]!;
    if (!t.alive) continue;
    const dx = t.x - x;
    const dz = t.z - z;
    const distSq = dx * dx + dz * dz;
    if (distSq > bestDistSq) continue;

    const dist = Math.sqrt(distSq);
    if (dist > 1e-4 && (dx / dist) * facing.x + (dz / dist) * facing.z < cfg.fovCos) continue;

    // Line of sight to the chest, not the feet — a player behind a waist-high
    // crate is visible and shootable, and testing the feet would say otherwise.
    const ty = t.y + MOVE.hullHeight * 0.55 * ((t.flags & STATE.Crouched) !== 0 ? 0.67 : 1);
    const dy = ty - eyeY;
    const len = Math.sqrt(distSq + dy * dy);
    if (len < 1e-4) continue;
    const wall = raycastWorld(world, x, eyeY, z, dx / len, dy / len, dz / len, len);
    if (wall >= 0 && wall < len) continue;

    best = t;
    bestDistSq = distSq;
  }
  return best;
}

export function createDroneShotBuffer(): FiredShot[] {
  return [createFiredShot()];
}
