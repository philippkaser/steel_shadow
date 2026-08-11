/**
 * Extraction zones: which one you are standing in.
 *
 * THE ONE IMPLEMENTATION, for the reason `sim/racks.ts` gives about racks and
 * `sim/weapons.ts` gives about the cone. The client uses this to light the pad
 * and start drawing the channel; the server uses it to decide whether the
 * channel advances. Two copies of "inside the zone" would drift at the edge,
 * and the symptom would be a progress bar that resets when you have not moved.
 *
 * Nothing here is replicated. Where the zones ARE is map data (see
 * `MapExtractZone`); which are OPEN is one byte in `S_RAID_STATE`.
 */

import type { GameMap, MapExtractZone } from "../map/types.ts";
import { zoneIsOpen, zonesOf } from "./raid.ts";

/**
 * The open zone this position is inside, or null.
 *
 * A rectangular prism rather than a sphere, and the height matters as much as
 * the footprint: SPIRE's DOCK pad sits under a mezzanine, and a sphere would
 * extract the player standing on the mezzanine above it — who is not in the
 * zone, is not exposed, and has not earned it.
 *
 * Measured against the player's FEET. The whole hull is not required to be
 * inside: standing on the edge of the pad is standing on the pad, and a rule
 * that said otherwise would be invisible and would only ever be discovered by
 * losing a raid to it.
 */
export function zoneAt(
  map: GameMap,
  openMask: number,
  x: number,
  y: number,
  z: number,
): MapExtractZone | null {
  const zones = zonesOf(map);
  for (let i = 0; i < zones.length; i++) {
    const zone = zones[i]!;
    if (!zoneIsOpen(openMask, zone.id)) continue;
    if (x < zone.x - zone.halfX || x > zone.x + zone.halfX) continue;
    if (z < zone.z - zone.halfZ || z > zone.z + zone.halfZ) continue;
    // A small tolerance below, because the pad is at floor height and a player
    // standing on it is at floor height plus or minus the solver's skin.
    if (y < zone.y - 0.5 || y > zone.y + zone.height) continue;
    return zone;
  }
  return null;
}

/** The zone with this id, whether open or not. For labelling an announcement. */
export function zoneById(map: GameMap, id: number): MapExtractZone | undefined {
  return zonesOf(map).find((z) => z.id === id);
}
