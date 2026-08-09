/**
 * Dev-room shooting dummies.
 *
 * A target is an ENTITY, not a decal on a wall, and that is the whole point: it
 * is tracked in the lag-compensation history, it is resolved by the same
 * `resolveShot` a player is, and it reports the same zones. A painted target
 * would tell you your crosshair was in the right place; this tells you the
 * server agreed.
 *
 * Railed targets slide on a sine so they are always moving and always inside
 * their span — no waypoints to overshoot and no direction flip to get wrong. At
 * 6 m/s a target covers 1.5 m during a 250 ms rewind, which is three body
 * widths: aiming at where it looks and aiming at where it is are visibly
 * different acts, which is exactly what the netcode bay exists to show.
 */

import {
  HUMANOID_STD,
  Health,
  PLAYER_HEALTH,
  Position,
  Rotation,
  TICK_DT,
  Velocity,
  dsin,
  type MapTarget,
} from "@steel/shared";

/** How long a killed target stays down. Short — the range should stay busy. */
export const TARGET_RESPAWN_TICKS = 45;

/** Targets are player-shaped, so what you learn on them transfers. */
export const TARGET_HITBOX = HUMANOID_STD;
export const TARGET_HEALTH = PLAYER_HEALTH;

export interface TargetRuntime {
  eid: number;
  def: MapTarget;
  /** Server tick it comes back, or 0 if it is up. */
  respawnAt: number;
}

/**
 * Place one target for the current tick.
 *
 * Position is a pure function of `tick` and the definition — no integration, no
 * accumulated state — so a target is in the same place after a server restart
 * and cannot drift. That also makes the lag-comp history for a target exactly
 * reproducible, which matters when the thing being debugged IS the history.
 */
export function placeTarget(rt: TargetRuntime, tick: number): void {
  const def = rt.def;
  let x = def.x;
  let z = def.z;
  let vx = 0;
  let vz = 0;

  if (def.rail !== undefined) {
    const { axis, span, speed } = def.rail;
    // x = span·sin(ωt) has peak speed span·ω, so ω = speed / span puts the
    // fastest part of the sweep at exactly the configured metres per second.
    const omega = span === 0 ? 0 : speed / span;
    const t = tick * TICK_DT;
    const offset = span * dsin(omega * t);
    const velocity = speed * Math.cos(omega * t);
    if (axis === "x") {
      x += offset;
      vx = velocity;
    } else {
      z += offset;
      vz = velocity;
    }
  }

  Position.x[rt.eid] = x;
  Position.y[rt.eid] = def.y;
  Position.z[rt.eid] = z;
  Velocity.x[rt.eid] = vx;
  Velocity.y[rt.eid] = 0;
  Velocity.z[rt.eid] = vz;
  // Face the way it is travelling, or south towards the firing lines.
  Rotation.yaw[rt.eid] = vx === 0 && vz === 0 ? Math.PI : Math.atan2(-vx, -vz);
  Rotation.pitch[rt.eid] = 0;
}

/** Bring a downed target back. */
export function reviveTarget(rt: TargetRuntime): void {
  Health.current[rt.eid] = TARGET_HEALTH;
  Health.max[rt.eid] = TARGET_HEALTH;
  rt.respawnAt = 0;
}
