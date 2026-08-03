/**
 * Hitbox volumes, and the layout the lag-compensation history stores them in.
 *
 * Three volumes per entity, in a fixed order, so a zone is an array index and
 * never a lookup. The layout is the one `docs/architecture.md` §4 specifies:
 *
 *   per volume: [ ax, ay, az, bx, by, bz, radius, flags ]
 *     head  → sphere  (a == b)
 *     torso → capsule
 *     legs  → capsule
 *
 * Two deliberate simplifications, both worth stating because they are the kind
 * of thing that gets silently "fixed" later:
 *
 *  - **Volumes are yaw-invariant.** Every one is a vertical capsule or a sphere
 *    about the entity's own axis, so rotating the entity does not change them.
 *    That means the history buffer never stores a rotation, a rewound volume is
 *    a straight lerp of two positions, and a player who spins on the spot cannot
 *    dodge a bullet by doing it. Anatomical hitboxes need per-bone history and
 *    an animation system; neither exists, and neither is an M1 problem.
 *  - **Hitboxes are narrower than the collision hull.** The hull is an AABB of
 *    half-extent `MOVE.hullRadius`; the widest volume here is smaller than that
 *    in every direction. If a hitbox poked outside the hull you could be shot
 *    through a corner you are visibly flush against, which reads as a netcode
 *    fault and is not one.
 */

import { MOVE, STATE } from "./constants.ts";

/**
 * Wire-visible in `HIT_CONFIRM`. Append-only.
 *
 * The names are humanoid because players are the reference case; a drone maps
 * its core onto `Head` and its chassis onto `Torso` rather than inventing new
 * zones, so the damage-multiplier path has exactly one shape.
 */
export const HITZONE = {
  Head: 0,
  Torso: 1,
  Legs: 2,
} as const;
export type HITZONE = (typeof HITZONE)[keyof typeof HITZONE];

/** Volumes per entity, and floats per volume. Both fixed — see the layout above. */
export const HITBOX_VOLUMES = 3;
export const VOLUME_FLOATS = 8;
export const ENTITY_FLOATS = HITBOX_VOLUMES * VOLUME_FLOATS;

/** `flags` bit: this volume is present and may be hit. */
export const VOLUME_ACTIVE = 1;

/** One zone, in metres above the entity origin at the entity's reference height. */
export interface HitboxZone {
  /** Bottom of the capsule segment. Equal to `y1` for a sphere. */
  y0: number;
  y1: number;
  radius: number;
  /** Damage multiplier for this zone. Lives on the TARGET, not the weapon. */
  damageMult: number;
  /** Absent zones (a drone has no legs) are written inactive. */
  present: boolean;
}

export interface HitboxConfig {
  name: string;
  /** Height these zones were authored at. Crouching scales everything by ratio. */
  referenceHeight: number;
  /** Indexed by `HITZONE`. */
  zones: readonly [HitboxZone, HitboxZone, HitboxZone];
}

/**
 * Standing humanoid. Numbers are metres from the feet, against `MOVE.hullHeight`
 * of 1.8: legs to mid-thigh, torso to the collarbone, head a sphere on top.
 */
export const HUMANOID_STD: HitboxConfig = {
  name: "humanoid_std",
  referenceHeight: MOVE.hullHeight,
  zones: [
    { y0: 1.62, y1: 1.62, radius: 0.135, damageMult: 2.1, present: true },
    { y0: 0.86, y1: 1.5, radius: 0.26, damageMult: 1.0, present: true },
    { y0: 0.1, y1: 0.86, radius: 0.2, damageMult: 0.75, present: true },
  ],
};

/**
 * Sentry drone. The exposed core is the crit zone and it is small — a drone dies
 * fast to a placed shot and slowly to a sprayed one, which is the whole design
 * of the thing. `Legs` is absent rather than zero-sized so a miss is a miss and
 * not a degenerate capsule test.
 */
export const DRONE_STD: HitboxConfig = {
  name: "drone_std",
  referenceHeight: 0.8,
  zones: [
    { y0: 0.44, y1: 0.44, radius: 0.11, damageMult: 3.0, present: true },
    { y0: 0.24, y1: 0.6, radius: 0.3, damageMult: 1.0, present: true },
    { y0: 0, y1: 0, radius: 0, damageMult: 0, present: false },
  ],
};

const BY_NAME = new Map<string, HitboxConfig>([
  [HUMANOID_STD.name, HUMANOID_STD],
  [DRONE_STD.name, DRONE_STD],
]);

/** Throws — a config naming a hitbox that does not exist is never a soft failure. */
export function hitboxByName(name: string): HitboxConfig {
  const cfg = BY_NAME.get(name);
  if (cfg === undefined) throw new Error(`no hitbox config named "${name}"`);
  return cfg;
}

/**
 * Write an entity's three volumes into `out` at `offset`, in world space.
 *
 * `heightScale` is how tall the entity currently is relative to the height its
 * zones were authored at — 1 standing, `hullCrouchHeight / hullHeight` crouched.
 * Scaling the radius too is deliberate: a crouched player is a smaller target in
 * every axis, not a squashed one.
 */
export function writeHitboxVolumes(
  cfg: HitboxConfig,
  x: number,
  y: number,
  z: number,
  heightScale: number,
  out: Float32Array,
  offset: number,
): void {
  for (let zone = 0; zone < HITBOX_VOLUMES; zone++) {
    const v = cfg.zones[zone]!;
    const o = offset + zone * VOLUME_FLOATS;
    if (!v.present) {
      out[o + 7] = 0;
      continue;
    }
    out[o] = x;
    out[o + 1] = y + v.y0 * heightScale;
    out[o + 2] = z;
    out[o + 3] = x;
    out[o + 4] = y + v.y1 * heightScale;
    out[o + 5] = z;
    out[o + 6] = v.radius * heightScale;
    out[o + 7] = VOLUME_ACTIVE;
  }
}

/** Height scale for a player, from their replicated move flags. */
export function playerHeightScale(flags: number): number {
  return (flags & STATE.Crouched) !== 0 ? MOVE.hullCrouchHeight / MOVE.hullHeight : 1;
}
