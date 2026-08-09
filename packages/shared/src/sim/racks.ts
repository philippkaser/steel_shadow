/**
 * Weapon racks: which one you are standing at.
 *
 * THE ONE IMPLEMENTATION, and it matters here for the same reason it matters
 * for the cone. The client uses this to decide whether to draw "F — TAKE", and
 * the server uses it to decide whether to honour the key. Two copies of "close
 * enough" would drift, and the symptom would be a prompt that appears and a key
 * that does nothing — which reads as an input bug and is not one.
 *
 * Nothing here is replicated: a rack is map data, it never moves and it never
 * runs out. See `MapWeaponRack` for why that is a different case from a pickup.
 */

import type { GameMap, MapWeaponRack } from "../map/types.ts";

/**
 * How close you have to stand, metres, measured on the floor plane.
 *
 * Horizontal distance and a separate vertical bound rather than a sphere,
 * because a rack sits on the ground and a player standing on a crate two metres
 * above one is not at it. Deliberately more generous than `PICKUP.radiusMetres`:
 * a pickup is taken by walking over it and a rack is used by walking UP to it,
 * so the player stops in front rather than on top.
 */
export const RACK = {
  radiusMetres: 1.9,
  /** Metres above and below the rack's own height that still count. */
  heightMetres: 2.2,
} as const;

/**
 * The rack a player at this position is at, or null.
 *
 * Nearest wins, so racks placed shoulder to shoulder each dispense their own
 * weapon rather than whichever the array happened to list first — which is what
 * lets the dev room stand five of them in a row.
 */
export function rackAt(
  map: GameMap,
  x: number,
  y: number,
  z: number,
): MapWeaponRack | null {
  const racks = map.weaponRacks;
  if (racks === undefined || racks.length === 0) return null;

  let best: MapWeaponRack | null = null;
  let bestSq = RACK.radiusMetres * RACK.radiusMetres;
  for (let i = 0; i < racks.length; i++) {
    const r = racks[i]!;
    const dy = y - r.y;
    if (dy > RACK.heightMetres || dy < -RACK.heightMetres) continue;
    const dx = x - r.x;
    const dz = z - r.z;
    const sq = dx * dx + dz * dz;
    if (sq >= bestSq) continue;
    bestSq = sq;
    best = r;
  }
  return best;
}
