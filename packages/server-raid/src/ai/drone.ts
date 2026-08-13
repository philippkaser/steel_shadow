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
 *
 * ── Why it flies the way it does ─────────────────────────────────────────────
 *
 * The first version steered like a cursor: its facing snapped to the target, it
 * held a fixed height with a stiff proportional controller, and being shot did
 * nothing to it at all. That reads as a turret with a model attached, and it
 * reacts unfairly fast — it can acquire and fire in the same tick from any
 * angle, because pointing at you costs it nothing.
 *
 * Three changes make it read as a machine instead:
 *
 *  1. **It has to turn before it can shoot.** Yaw and pitch slew at a rate, and
 *     the trigger is gated on actually being pointed at the target within
 *     `aimToleranceRad`. Rounding a corner now costs it the half second a
 *     physical thing would take to swing round.
 *  2. **Height is a damped spring, not a clamp.** It settles, it overshoots
 *     slightly, and it can be knocked off its hover and have to recover.
 *  3. **Being shot destabilises it.** Hits knock it bodily off its line, add
 *     instability that widens its spread and blocks its trigger, and past a
 *     threshold make it break off and back away. Shooting first is therefore
 *     worth something, which is the entire point of shooting first.
 *
 * All of it is server-side and none of it is replicated beyond the position and
 * rotation that were already going out: the client sees a drone lurch, dip, and
 * stop firing, and infers the rest. That is also the anti-ESP position.
 */

import {
  AIState,
  DRONE_STATE,
  Health,
  MOVE,
  Position,
  Rng,
  Rotation,
  STATE,
  TICK_DT,
  Velocity,
  aimDirection,
  dsin,
  eyeHeight,
  hash32,
  moveAndSlide,
  raycastWorld,
  type Aabb,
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

/**
 * Ticks a drone holds one orbit direction before reconsidering. Jittered to
 * twice this, so the period is not learnable — see `DroneRuntime.strafeSign`.
 */
const STRAFE_HOLD_TICKS = 50;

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
  /**
   * The patrol ring. THREE-dimensional as of M3, and it has to be.
   *
   * M1's waypoints were `{x, z}` and the hover held the drone a fixed height
   * above whatever was under it, which is exactly right in a room with one
   * floor and useless in a map with four: a drone whose route crosses the
   * bridge would fly to the right coordinates on the atrium floor nine metres
   * below it and hold station under the catwalk it was meant to be guarding.
   */
  waypoints: { x: number; y: number; z: number }[];
  waypointIndex: number;
  /** Ticks left in the current burst, and the gap after it. */
  burstLeft: number;
  nextShotTick: number;
  /** Set when a target is first acquired; the drone cannot fire before it. */
  readyTick: number;
  /**
   * How badly it has been knocked about, 0..1.
   *
   * Rises with damage taken, sheds at `recoverPerSec`. Gates the trigger,
   * widens the spread, wobbles the attitude, and past `breakOffAbove` sends it
   * backwards. This is the whole of "you have to stabilise when you get shot".
   */
  instability: number;
  /** Phase offset for the idle bob, so a flight of drones does not pulse in unison. */
  bobPhase: number;
  lastSeenTick: number;
  lastSeenX: number;
  lastSeenY: number;
  lastSeenZ: number;
  /**
   * Closest this drone has got to its current waypoint, and when.
   *
   * Patrol used to be "fly at the waypoint until you are within 1.2 m of it",
   * with nothing checking that the waypoint could be reached. A point inside a
   * wall is a drone pressed against that wall at zero speed for the rest of the
   * raid — which is what "running in one direction and never turning" was.
   *
   * Rather than trying to prove a waypoint is reachable (which is pathfinding,
   * and is M3's problem), the drone gives up on one it is not making progress
   * towards. That is robust against geometry nobody thought about, including
   * geometry added later.
   */
  bestDistToWaypoint: number;
  progressTick: number;
  /**
   * How far it may stray from `waypoints[0]` while chasing, or 0 for no leash.
   *
   * This one number is the whole of what makes a vault GUARD a different thing
   * from a patrol, and it is map data rather than enemy config on purpose: what
   * a drone IS lives in `config/enemies/`, and where it belongs and how far it
   * may follow you is a level-design decision that belongs next to the vault.
   *
   * Without it a guard is decoration — you shoot at it from the doorway, it
   * chases you across the map, and the vault is unguarded for the rest of the
   * raid by anything except the walk back.
   */
  leashSq: number;
  /**
   * Which way round the standoff ring it is orbiting, +1 or −1, and when it
   * next reconsiders.
   *
   * The strafe was a hardcoded `+1`. That is one line and it made every drone
   * in the game orbit clockwise at a constant rate for the whole of its life,
   * which is not "alive" — it is a target on a turntable, and a player who
   * notices leads every drone the same way forever. A sign drawn per drone and
   * flipped on a jittered timer costs the same tick and cannot be solved once.
   *
   * It also flips when the drone is knocked about (`staggerDrone`), which is
   * the part that reads as a reaction rather than as noise: shoot it, and it
   * breaks the other way.
   */
  strafeSign: number;
  strafeFlipTick: number;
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

/** Ticks of no progress towards a waypoint before the drone gives up on it. */
const STUCK_TICKS = 45;
/** Progress smaller than this does not count as progress. */
const PROGRESS_EPS_M = 0.1;
/** Attempts to find a waypoint in open space before accepting whatever came out. */
const WAYPOINT_TRIES = 12;

const boxScratch: Aabb[] = [];

/**
 * Is there room for a drone at this point?
 *
 * Cheap and approximate on purpose: one box query at hover height. It rejects
 * waypoints inside walls, which is the case that pins a drone forever, and it
 * does not pretend to know whether a path exists — `STUCK_TICKS` handles that.
 */
function isClear(world: CollisionWorld, x: number, y: number, z: number): boolean {
  boxScratch.length = 0;
  const r = DRONE_HULL.radius + 0.25;
  world.query(x - r, y - r, z - r, x + r, y + r, z + r, boxScratch);
  return boxScratch.length === 0;
}

/**
 * Which way round the ring this drone starts orbiting, +1 or −1.
 *
 * Hashed rather than drawn from the runtime's `Rng`, so it is a pure function
 * of the drone's identity and can be asserted without standing a room up. It
 * is exported for that test and for nothing else.
 */
export function strafeSignFor(eid: number, seed: number): number {
  return (hash32(eid, seed, 0x57a1) & 1) === 0 ? -1 : 1;
}

/**
 * Register a drone with an AUTHORED route.
 *
 * A route of one node is a guard post, and that is not a special case: a drone
 * that has arrived at its only waypoint holds station on it. What makes a guard
 * a guard is `leashMetres` — see `DroneRuntime.leashSq`.
 *
 * M3 prefers this over `spawnDroneRuntimeInArea` everywhere a map has said
 * where its enemies belong. A rectangle of random points is what you use when
 * nobody has decided, and "nobody has decided" is not a thing a raid map is
 * allowed to be about its patrols: which corridors are dangerous IS the level
 * design.
 */
export function spawnDroneRuntime(
  eid: number,
  cfg: EnemyConfig,
  seed: number,
  route: readonly { x: number; y: number; z: number }[],
  leashMetres = 0,
): void {
  const rng = new Rng(seed);
  runtimes.set(eid, {
    cfg,
    rng,
    waypoints: route.map((n) => ({ x: n.x, y: n.y, z: n.z })),
    waypointIndex: 0,
    burstLeft: 0,
    nextShotTick: 0,
    readyTick: 0,
    instability: 0,
    bobPhase: rng.range(0, 6.283185307179586),
    lastSeenTick: -100000,
    lastSeenX: 0,
    lastSeenY: 0,
    lastSeenZ: 0,
    bestDistToWaypoint: Infinity,
    progressTick: 0,
    leashSq: leashMetres > 0 ? leashMetres * leashMetres : 0,
    strafeSign: strafeSignFor(eid, seed),
    strafeFlipTick: 0,
  });
}

/**
 * Register a drone with a route made of random points in a rectangle.
 *
 * M1's behaviour, kept for the sandbox maps, which have a `patrol` area and no
 * authored routes. Waypoints are rejected if they are inside geometry: a
 * rectangle is not a room, so some of it is always solid.
 */
export function spawnDroneRuntimeInArea(
  eid: number,
  cfg: EnemyConfig,
  seed: number,
  bounds: { minX: number; maxX: number; minZ: number; maxZ: number },
  world: CollisionWorld,
  waypointCount = 4,
): void {
  const rng = new Rng(seed);
  const waypoints: { x: number; y: number; z: number }[] = [];
  for (let i = 0; i < waypointCount; i++) {
    let x = 0;
    let z = 0;
    for (let attempt = 0; attempt < WAYPOINT_TRIES; attempt++) {
      x = rng.range(bounds.minX, bounds.maxX);
      z = rng.range(bounds.minZ, bounds.maxZ);
      if (isClear(world, x, cfg.hoverHeight, z)) break;
    }
    waypoints.push({ x, y: cfg.hoverHeight, z });
  }
  spawnDroneRuntime(eid, cfg, seed, waypoints, 0);
  // `spawnDroneRuntime` re-seeds its own Rng from the same seed, so the stream
  // above and the one the drone flies with are the same stream twice. That is
  // deliberate rather than sloppy: waypoint selection happens once and flight
  // wobble happens forever, and giving them the same seed keeps a drone's route
  // reproducible from its entity id alone.
  runtimes.get(eid)!.rng = rng;
}

/** A clear spot inside `bounds` for a drone to start at. */
export function droneSpawnPoint(
  seed: number,
  bounds: { minX: number; maxX: number; minZ: number; maxZ: number },
  hoverHeight: number,
  world: CollisionWorld,
): { x: number; z: number } {
  const rng = new Rng(seed ^ 0x51de);
  let x = (bounds.minX + bounds.maxX) / 2;
  let z = (bounds.minZ + bounds.maxZ) / 2;
  for (let attempt = 0; attempt < WAYPOINT_TRIES; attempt++) {
    const cx = rng.range(bounds.minX, bounds.maxX);
    const cz = rng.range(bounds.minZ, bounds.maxZ);
    if (isClear(world, cx, hoverHeight, cz)) return { x: cx, z: cz };
    x = cx;
    z = cz;
  }
  return { x, z };
}

export function removeDroneRuntime(eid: number): void {
  runtimes.delete(eid);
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

  // --- stability ------------------------------------------------------------
  // Sheds first, so everything below reads this tick's value and a drone that
  // took a hit last tick is already a little better off than it was.
  if (rt.instability > 0) {
    rt.instability -= cfg.stability.recoverPerSec * TICK_DT;
    if (rt.instability < 0) rt.instability = 0;
  }
  const shaken = rt.instability;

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

  // Height it wants to be at. Patrol takes it from the waypoint, so a route can
  // cross a bridge; everything else holds station over whatever is underneath.
  let wantNodeY = 0;

  // On a leash and past the end of it: go home, whatever it can see. It keeps
  // FACING the threat on the way back — a guard withdrawing to its post is not
  // a guard fleeing — but it stops closing, and that is what makes a vault
  // defended rather than merely occupied by something you can walk away from.
  const post = rt.waypoints[0];
  let leashed = false;
  if (rt.leashSq > 0 && post !== undefined) {
    const px = post.x - x;
    const pz = post.z - z;
    leashed = px * px + pz * pz > rt.leashSq;
  }

  if (leashed && post !== undefined) {
    speed = cfg.engageSpeed;
    const dx = post.x - x;
    const dz = post.z - z;
    const dist = Math.sqrt(dx * dx + dz * dz);
    wantNodeY = post.y;
    if (target !== null) {
      faceX = target.x - x;
      faceZ = target.z - z;
    } else {
      faceX = dx;
      faceZ = dz;
    }
    if (dist > 1e-4) {
      desiredX = dx / dist;
      desiredZ = dz / dist;
    }
  } else if (behaviour === DroneBehaviour.Engage && target !== null) {
    speed = cfg.engageSpeed;
    const dx = target.x - x;
    const dz = target.z - z;
    const dist = Math.sqrt(dx * dx + dz * dz);
    faceX = dx;
    faceZ = dz;
    // Climb to whoever it is chasing. Without this a drone holds its height
    // above the floor it happens to be over, so a player who walks up one
    // flight of stairs is permanently safe from it — which on a map whose
    // headline feature is four floors is most of the map.
    wantNodeY = target.y + cfg.hoverHeight;
    if (dist > 1e-4) {
      // Close to the standoff ring, back off inside it, strafe on it. The
      // strafe is what stops a drone from being a stationary target once it has
      // arrived, and it is the cheapest thing that makes one feel alive.
      let along = 0;
      if (dist > STANDOFF_M) along = 1;
      else if (dist < TOO_CLOSE_M) along = -1;
      // Badly shaken: break off. It keeps facing the threat — it is backing
      // away, not fleeing — but it stops closing and it stops being an easy
      // second target in the same place.
      if (shaken > cfg.stability.breakOffAbove) along = -1;
      // Reconsider which way round the ring it is going. On a jittered timer,
      // so two drones engaging the same player do not flip in lockstep and the
      // period is not something a player can count.
      if (tick >= rt.strafeFlipTick) {
        if (rt.strafeFlipTick !== 0) rt.strafeSign = -rt.strafeSign;
        rt.strafeFlipTick = tick + Math.round(rt.rng.range(STRAFE_HOLD_TICKS, STRAFE_HOLD_TICKS * 2));
      }
      const strafe = (along === 0 ? 1 : 0.35) * rt.strafeSign;
      desiredX = (dx / dist) * along + (-dz / dist) * strafe;
      desiredZ = (dz / dist) * along + (dx / dist) * strafe;
    }
  } else if (behaviour === DroneBehaviour.Search) {
    const dx = rt.lastSeenX - x;
    const dz = rt.lastSeenZ - z;
    const dist = Math.sqrt(dx * dx + dz * dz);
    faceX = dx;
    faceZ = dz;
    wantNodeY = rt.lastSeenY + cfg.hoverHeight;
    if (dist > WAYPOINT_EPS_M) {
      desiredX = dx / dist;
      desiredZ = dz / dist;
    }
  } else if (rt.waypoints.length > 0) {
    const wp = rt.waypoints[rt.waypointIndex % rt.waypoints.length]!;
    const dx = wp.x - x;
    const dz = wp.z - z;
    const dist = Math.sqrt(dx * dx + dz * dz);
    faceX = dx;
    faceZ = dz;
    wantNodeY = wp.y;

    // Arrived, or given up. A waypoint the drone cannot get closer to is
    // abandoned rather than flown at forever: the alternative needs a path
    // query the M1 sim does not have, and the failure mode of not doing this is
    // a drone pinned against a wall for the whole raid at zero speed.
    if (dist < rt.bestDistToWaypoint - PROGRESS_EPS_M) {
      rt.bestDistToWaypoint = dist;
      rt.progressTick = tick;
    }
    if (dist <= WAYPOINT_EPS_M || tick - rt.progressTick > STUCK_TICKS) {
      rt.waypointIndex = (rt.waypointIndex + 1) % rt.waypoints.length;
      rt.bestDistToWaypoint = Infinity;
      rt.progressTick = tick;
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
  //
  // A damped SPRING, not the stiff `(wantY - y) * k` this used to be. The old
  // form is a position clamp wearing a velocity's clothes: it cannot overshoot,
  // cannot settle, and — the part that matters — cannot be knocked off its
  // hover, because it recomputes the whole vertical velocity from scratch every
  // tick and throws away whatever a hit just did to it.
  const groundT = raycastWorld(world, x, y, z, 0, -1, 0, 12);
  const floorY = groundT >= 0 ? y - groundT : 0;
  const bob = cfg.flight.bobAmplitude * dsin(rt.bobPhase + tick * TICK_DT * cfg.flight.bobPerSec);
  // Whichever is HIGHER: the height its errand wants, or clearance over the
  // floor beneath it. The max is what stops a route node authored at bridge
  // height from driving the drone into the catwalk when it is underneath one,
  // and what stops a drone chasing somebody downstairs from trying to fly
  // through the floor it is standing over.
  const wantY = Math.max(floorY + cfg.hoverHeight, wantNodeY) + bob;
  const vy =
    Velocity.y[eid]! +
    ((wantY - y) * cfg.flight.hoverStiffness - Velocity.y[eid]! * cfg.flight.hoverDamping) *
      TICK_DT;

  const move = moveAndSlide(x, y, z, vx, vy, vz, TICK_DT, DRONE_HULL, world);
  Position.x[eid] = move.x;
  Position.y[eid] = move.y;
  Position.z[eid] = move.z;
  Velocity.x[eid] = move.vx;
  Velocity.y[eid] = move.vy;
  Velocity.z[eid] = move.vz;

  // --- attitude -------------------------------------------------------------
  // Slewed at a rate, not snapped. This is the single change that stops a drone
  // reacting faster than anything physical could: acquiring a target behind it
  // now costs the time to swing round, and the trigger below is gated on
  // actually being pointed at the thing.
  //
  // The wobble is deliberately folded into the REPLICATED angles rather than
  // left as a client-side effect: it has to move the drone's actual aim, or a
  // destabilised drone would look shaken and shoot straight.
  const wobble = shaken * cfg.stability.wobbleRad;
  if (faceX !== 0 || faceZ !== 0) {
    const wantYaw = Math.atan2(-faceX, -faceZ) + (wobble > 0 ? rt.rng.range(-wobble, wobble) : 0);
    Rotation.yaw[eid] = slew(Rotation.yaw[eid]!, wantYaw, cfg.flight.turnRateRad * TICK_DT);
  }
  let wantPitch = 0;
  if (behaviour === DroneBehaviour.Engage && target !== null) {
    const dy = target.y + eyeHeight(target.flags) * 0.85 - eyeY;
    const flat = Math.sqrt(faceX * faceX + faceZ * faceZ);
    wantPitch = Math.atan2(dy, flat);
  }
  if (wobble > 0) wantPitch += rt.rng.range(-wobble, wobble) * 0.5;
  Rotation.pitch[eid] = slewAngle(
    Rotation.pitch[eid]!,
    wantPitch,
    cfg.flight.pitchRateRad * TICK_DT,
  );

  // --- firing ---------------------------------------------------------------
  if (behaviour !== DroneBehaviour.Engage || target === null) {
    rt.burstLeft = 0;
    return 0;
  }
  if (tick < rt.readyTick || tick < rt.nextShotTick) return 0;

  // Too shaken to shoot. The burst is abandoned rather than paused: a drone
  // that soaks three rounds and then calmly resumes mid-burst is the turret
  // behaviour this is here to remove.
  if (shaken > cfg.stability.fireThreshold) {
    rt.burstLeft = 0;
    return 0;
  }

  const aimX = target.x - move.x;
  const aimY = target.y + eyeHeight(target.flags) * 0.75 - eyeY;
  const aimZ = target.z - move.z;
  const yaw = Math.atan2(-aimX, -aimZ);
  const pitch = Math.atan2(aimY, Math.sqrt(aimX * aimX + aimZ * aimZ));

  // It has to actually be pointed at you. Without this the turn rate above is
  // cosmetic — the drone would shoot down its aim line while its model was
  // still swinging round, which is the same instant reaction with extra steps.
  if (
    Math.abs(angleDelta(Rotation.yaw[eid]!, yaw)) > cfg.stability.aimToleranceRad ||
    Math.abs(angleDelta(Rotation.pitch[eid]!, pitch)) > cfg.stability.aimToleranceRad
  ) {
    return 0;
  }

  if (rt.burstLeft === 0) rt.burstLeft = cfg.weapon.burst;

  const shot = out[0]!;

  // Spread is drawn from the drone's own seeded stream. Nothing predicts a
  // drone's shot, so a stateful RNG is safe here in a way it never is for a
  // player's weapon — but it is still seeded, because "no Math.random in sim
  // code" is not a rule with exceptions for the easy cases.
  const spread = cfg.weapon.spreadRad + shaken * cfg.stability.spreadAddRad;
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
 * A drone took a hit: knock it off its line and destabilise it.
 *
 * Called from the shot resolver, so it lands AFTER this tick's flight step and
 * is felt on the next one — which is the right order, and the same one the
 * player's own damage takes.
 *
 * The knock goes into `Velocity` directly rather than into a separate impulse
 * field, because the hover spring integrates velocity now: a drone shoved
 * downward dips and climbs back rather than teleporting to its hover height.
 * That only works because the spring replaced the old position clamp.
 */
export function staggerDrone(
  eid: number,
  dirX: number,
  dirY: number,
  dirZ: number,
  damage: number,
): void {
  const rt = runtimes.get(eid);
  if (rt === undefined) return;
  const st = rt.cfg.stability;

  const knock = damage * st.knockPerDamage;
  Velocity.x[eid] = Velocity.x[eid]! + dirX * knock;
  Velocity.z[eid] = Velocity.z[eid]! + dirZ * knock;
  // Lifted as well as shoved: a round into a hovering machine unloads its
  // rotors, and a purely horizontal knock reads as a shopping trolley.
  Velocity.y[eid] = Velocity.y[eid]! + (Math.abs(dirY) + st.knockUpFrac) * knock;

  const wasStaggered = rt.instability > st.fireThreshold;
  rt.instability += damage * st.instabilityPerDamage;
  if (rt.instability > 1) rt.instability = 1;

  // Break the other way, ONCE, on the round that staggers it.
  //
  // This is the difference between a drone that is being shot and a drone that
  // has noticed: the orbit it was on is the one the shooter was leading, so the
  // burst that lands is what should invalidate the lead. Flipping on every hit
  // would be a drone vibrating in place — at 620 RPM that is ten reversals a
  // second, which averages to standing still. The threshold crossing happens
  // once per stagger, which is once per burst that actually connects.
  if (!wasStaggered && rt.instability > st.fireThreshold) {
    rt.strafeSign = -rt.strafeSign;
    // Cleared rather than extended, so the drone commits to the new direction
    // for a full jittered hold from the next tick it steers on.
    rt.strafeFlipTick = 0;
  }
}

/** Instability of a drone, 0..1. Diagnostics and tests; nothing replicates it. */
export function droneInstability(eid: number): number {
  return runtimes.get(eid)?.instability ?? 0;
}

/**
 * What this drone is visibly doing, as `DRONE_STATE` bits.
 *
 * Derived rather than stored, from the state the flight step already keeps, so
 * there is one source of truth for "is it winding up" and it is the same value
 * the trigger reads. A second copy updated alongside would be a lamp that lies
 * on exactly the ticks it matters.
 */
export function droneStateFlags(eid: number, tick: number): number {
  const rt = runtimes.get(eid);
  if (rt === undefined) return 0;
  if (Health.current[eid]! === 0) return 0;

  let flags = 0;
  const engaged = AIState.behaviour[eid] === DroneBehaviour.Engage && AIState.targetEid[eid] !== 0;
  if (engaged) flags |= DRONE_STATE.Alert;
  // Too shaken to shoot. Read from the same threshold the trigger uses below,
  // not from a number that looks like it.
  if (rt.instability > rt.cfg.stability.fireThreshold) flags |= DRONE_STATE.Staggered;
  else if (engaged) {
    // Winding up is the gap between acquiring and being allowed to fire. It is
    // the whole telegraph, and it was invisible until this bit existed.
    if (tick < rt.readyTick) flags |= DRONE_STATE.WindingUp;
    else if (rt.burstLeft > 0 || tick >= rt.nextShotTick) flags |= DRONE_STATE.Firing;
  }
  return flags;
}

/** Shortest signed difference between two angles, in (-π, π]. */
function angleDelta(from: number, to: number): number {
  let d = (to - from) % TWO_PI;
  if (d > Math.PI) d -= TWO_PI;
  else if (d < -Math.PI) d += TWO_PI;
  return d;
}

/** Move `from` towards `to` by at most `maxStep`, the short way round. */
function slew(from: number, to: number, maxStep: number): number {
  const d = angleDelta(from, to);
  if (d > maxStep) return from + maxStep;
  if (d < -maxStep) return from - maxStep;
  return to;
}

/** Same, for an angle that does not wrap — pitch is clamped, not cyclic. */
function slewAngle(from: number, to: number, maxStep: number): number {
  const d = to - from;
  if (d > maxStep) return from + maxStep;
  if (d < -maxStep) return from - maxStep;
  return to;
}

const TWO_PI = 6.283185307179586;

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
