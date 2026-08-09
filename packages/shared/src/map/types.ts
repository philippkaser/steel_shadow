/**
 * ★ COUPLING POINT — what a map is.
 *
 * Maps live in `shared/` because client prediction and server authority must
 * collide against byte-identical geometry. A map defined on one side and
 * approximated on the other is the classic desync, and it looks exactly like a
 * netcode bug.
 *
 * Everything here stays **axis-aligned**. `sim/collision.ts` explains why: the
 * swept-AABB solver is exact against axis-aligned boxes, needs no wasm init on
 * either runtime, and is trivially bit-identical between the two sides. Rapier
 * becomes a second `CollisionWorld` implementation when the map stops being
 * axis-aligned, and that day is a deliberate decision rather than a side effect
 * of someone wanting a ramp.
 */

import type { Aabb } from "../sim/collision.ts";

/** A place the dev room can teleport you to. Dev builds only. */
export interface MapStation {
  /** Shown in the dev overlay, and what you type to jump there. */
  name: string;
  x: number;
  y: number;
  z: number;
  yaw: number;
  /** One line explaining what the station is for. */
  note: string;
}

/**
 * A shootable dummy placed by the map.
 *
 * Targets are entities, not geometry: they take damage through the same
 * lag-compensated resolver players do, which is the entire point of having them.
 * A target painted on a wall would prove nothing.
 */
export interface MapTarget {
  x: number;
  y: number;
  z: number;
  /**
   * Optional rail. The target slides back and forth along one axis, which is
   * what makes it useful for feeling the rewind — a static target cannot show
   * you a 250 ms compensation window.
   */
  rail?: {
    axis: "x" | "z";
    /** Half-length of the travel, metres. */
    span: number;
    /** Metres per second. Compare against MOVE.maxGroundSpeed of 6.2. */
    speed: number;
  };
  /** Shown in the dev overlay so a hit can be attributed to a distance. */
  label?: string;
}

/**
 * A world pickup: ammunition, or a health pack to carry.
 *
 * Map data rather than something the server scatters at random, for the same
 * reason spawns and the patrol area are: a pickup whose position differs
 * between two clients is a pickup two players disagree about having taken. It
 * is also a level-design decision — where the ammo is decides where the fights
 * are — and that belongs next to the geometry.
 */
export interface MapPickup {
  x: number;
  y: number;
  z: number;
  kind: "ammo" | "health";
}

/**
 * A weapon rack: a stand you walk up to and take a weapon off.
 *
 * ── Why this is map data and NOT a replicated entity ────────────────────────
 *
 * A rack never moves, never runs out and never disappears — taking from one is
 * a dispense, not a pickup, so there is nothing about it that can change during
 * a raid. Everything the client needs to draw one and everything the server
 * needs to answer "are you close enough" is therefore already on both sides the
 * moment `S_WELCOME` names the map.
 *
 * That is worth stating because the obvious implementation is the other one:
 * an archetype, a spawn record, a `configId` on the wire. It would work and it
 * would cost bytes per client per tick to replicate a fact neither side can
 * disagree about. Ammunition and health packs ARE replicated, and the
 * difference is exactly that they can be taken — `Health` carries whether one
 * is still there, and two clients must not disagree about it.
 *
 * The one rule that follows: the range check has ONE implementation
 * (`sim/racks.ts`), called by the client to draw the prompt and by the server
 * to honour the key. A prompt that says you can take a weapon while the server
 * thinks you are too far away is the same class of bug as a crosshair that
 * lies about where the bullet goes.
 */
export interface MapWeaponRack {
  x: number;
  y: number;
  z: number;
  /** Which way the rack faces, radians. The weapon is laid out along it. */
  yaw: number;
  /** Config key from `config/weapons/`. Validated on load by the map tests. */
  weapon: string;
}

export interface GameMap {
  /** From `config/ids.lock.json`. Goes on the wire in S_WELCOME. */
  id: number;
  name: string;
  boxes: Aabb[];
  /** Staggered edge spawns, as the brief's insertion is. Feet position. */
  spawns: { x: number; y: number; z: number; yaw: number }[];
  /** Dev-room furniture. Empty on a real map. */
  stations?: MapStation[];
  targets?: MapTarget[];
  /** Ammo and health pickups. A map with none simply has none. */
  pickups?: MapPickup[];
  /** Weapon racks. Dev-room furniture; a raid map has none. */
  weaponRacks?: MapWeaponRack[];
  /**
   * Where physics props spawn, if the map wants them somewhere specific.
   *
   * Without this the sandbox crates land wherever M0 put them, which on a
   * different map is "on top of the spawn point".
   */
  propOrigin?: { x: number; y: number; z: number };
  /**
   * Where drones may patrol, as an axis-aligned area.
   *
   * The room used to pass a hardcoded `{-17..17, -11..11}` — the greybox's
   * interior — for every map. On the dev room that put waypoints inside the
   * physics bay's wall, and a drone flew at one of them forever, pinned against
   * the geometry at zero speed. It reads as a drone sprinting in one direction
   * and never turning, which is exactly what it is.
   *
   * A map that omits this gets no patrol area and its drones hold station
   * instead of wandering into whatever the last map's dimensions were.
   */
  patrol?: { minX: number; maxX: number; minZ: number; maxZ: number };
}

/** Axis-aligned box, as every piece of map geometry is. */
export function box(
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
): Aabb {
  return { minX, minY, minZ, maxX, maxY, maxZ };
}

/**
 * Four walls, a floor and a ceiling around an interior volume.
 *
 * Written once because a hand-built room is six boxes that all have to agree
 * about where the corners are, and the first thing that happens when they do
 * not is a player falling out of the world through a seam.
 */
export function shell(
  minX: number,
  minZ: number,
  maxX: number,
  maxZ: number,
  height: number,
  thickness = 1,
): Aabb[] {
  const t = thickness;
  return [
    box(minX - t, -t, minZ - t, maxX + t, 0, maxZ + t),
    box(minX - t, height, minZ - t, maxX + t, height + t, maxZ + t),
    box(minX - t, 0, minZ - t, minX, height, maxZ + t),
    box(maxX, 0, minZ - t, maxX + t, height, maxZ + t),
    box(minX - t, 0, minZ - t, maxX + t, height, minZ),
    box(minX - t, 0, maxZ, maxX + t, height, maxZ + t),
  ];
}
