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

/**
 * An extraction point: a volume you stand in for eight seconds.
 *
 * ── Why a zone is map data and not a replicated entity ───────────────────────
 *
 * Same argument as `MapWeaponRack`, and it is worth restating because a zone
 * looks much more dynamic than a rack: it opens, it closes, and one of them is
 * chosen at random. But WHERE they are never changes, and where they are is the
 * only thing a client needs to draw one or a server needs to test against.
 * Which are OPEN is a single byte of raid state, sent at 1 Hz in `S_RAID_STATE`
 * — a bitmask, not eight entities' worth of position and health every tick.
 *
 * The one rule that follows is the rack's rule: the containment test has ONE
 * implementation (`sim/extraction.ts`), called by the client to draw the pad lit
 * and by the server to run the channel. A zone you appear to be standing in
 * while the server disagrees is the crosshair-that-lies bug in another costume.
 */
export interface MapExtractZone {
  /**
   * Index into `GameMap.extractZones`, and the bit it occupies in the open
   * mask. Assigned by position in the array and asserted by `maps.test.ts`,
   * because the mask is on the wire and an id derived from anything reorderable
   * is an id that repoints itself.
   */
  id: number;
  /** Shown on the HUD, and said out loud when the fourth one opens. */
  name: string;
  /** Centre of the pad, on the floor it sits on. */
  x: number;
  y: number;
  z: number;
  /** Half-extents on the floor plane, metres. Rectangular: pads are rooms. */
  halfX: number;
  halfZ: number;
  /**
   * How far above the pad still counts, metres.
   *
   * A height rather than a sphere, for the rack's reason and one more: a zone
   * under a gallery must not extract the player standing on the gallery.
   */
  height: number;
  /**
   * A candidate for the FOURTH zone rather than one of the three known at
   * insert. Exactly one candidate opens, chosen from the raid seed at T-4:00.
   */
  late?: boolean;
}

/**
 * A vault: the thing data cores come out of.
 *
 * Replicated, unlike a zone and a rack, and for the pickup's reason — it can be
 * emptied, and two players must not disagree about whether it still has
 * anything in it. `Health` carries that, exactly as it does for a pickup.
 */
export interface MapVault {
  id: number;
  name: string;
  x: number;
  y: number;
  z: number;
  /** Which way the door faces, radians. You crack it from the front. */
  yaw: number;
  /** Data cores inside. The whole reason anybody came. */
  cores: number;
}

/**
 * A patrol route: an ordered ring of points a drone flies.
 *
 * M1's drones picked random points inside a rectangle, which is fine for a
 * shooting range and wrong for a raid — the rectangle is not the room, so a
 * random point is inside a wall often enough that `STUCK_TICKS` became load
 * bearing, and a patrol nobody authored cannot be designed against. A route is
 * level design: it decides which corridors are dangerous.
 *
 * A route of ONE node is a guard post, and that is not a special case — a drone
 * that has arrived at its only waypoint holds station there.
 */
export interface MapPatrolRoute {
  /** For the console and the logs. */
  name: string;
  /** Enemy config key. A route names what flies it. */
  enemy: string;
  nodes: { x: number; y: number; z: number }[];
  /**
   * Metres it may stray from `nodes[0]` while chasing, or 0 for no leash.
   *
   * A vault guard leaves its vault to shoot you and comes back; a patrol does
   * not care. This is what makes "guard" a data value rather than a behaviour.
   */
  leashMetres?: number;
}

/**
 * What a map IS, for the rules that differ between a raid and a range.
 *
 * ── Why this is a map property ───────────────────────────────────────────────
 *
 * The alternative is a server flag, and the server flag is wrong: `map dev_room`
 * in the console has to stop the raid timer and turn respawning back on, and
 * both maps are alive in the same process within one keystroke of each other.
 * Tying the rules to the geometry means the console command cannot get them out
 * of step, and the client — which is told the map id and nothing else — knows
 * which HUD to draw without being told twice.
 */
export const MAP_MODE = {
  /** M1's shooting range: respawn, no timer, no extraction. */
  Sandbox: 0,
  /** The brief's raid: one life, twelve minutes, extract or lose it. */
  Raid: 1,
} as const;
export type MapMode = (typeof MAP_MODE)[keyof typeof MAP_MODE];

export interface GameMap {
  /** From `config/ids.lock.json`. Goes on the wire in S_WELCOME. */
  id: number;
  name: string;
  /** Defaults to `Sandbox`. The raid rules are opt-in, like dev mode. */
  mode?: MapMode;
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
   *
   * Superseded by `routes` where a map authors them: a rectangle is what you
   * use when nobody has decided where the enemies should be.
   */
  patrol?: { minX: number; maxX: number; minZ: number; maxZ: number };
  /** Authored patrol routes and guard posts. See `MapPatrolRoute`. */
  routes?: MapPatrolRoute[];
  /** Extraction points. A raid map needs at least three plus a late candidate. */
  extractZones?: MapExtractZone[];
  /** Vaults, and therefore data cores. */
  vaults?: MapVault[];
}

/**
 * A flight of steps as axis-aligned boxes, because the solver only has those.
 *
 * Written once for the reason `shell` was: a staircase is N boxes that all have
 * to agree about where the next one starts, and the first thing that happens
 * when they do not is a step you cannot walk up. `rise` must stay under the
 * solver's step height or the flight is a wall with decoration.
 *
 * `from` is the floor position of the FIRST tread's near edge; the flight climbs
 * along `axis` in the direction of its sign.
 */
export function stairs(opts: {
  x: number;
  z: number;
  /** Which way it climbs. The sign is the direction. */
  axis: "+x" | "-x" | "+z" | "-z";
  /** Height gained per step, metres. Keep at or below `MOVE` step height. */
  rise: number;
  /** Depth of one tread, metres. */
  run: number;
  /** Number of treads. `rise × steps` is the total climb. */
  steps: number;
  /** Full width across the flight, metres. */
  width: number;
  /** Floor the flight starts from. */
  baseY?: number;
}): Aabb[] {
  const { x, z, axis, rise, run, steps, width } = opts;
  const baseY = opts.baseY ?? 0;
  const half = width / 2;
  const out: Aabb[] = [];
  for (let i = 0; i < steps; i++) {
    const top = baseY + rise * (i + 1);
    // Each tread is a solid block from the base to its own top rather than a
    // slab floating at its height: a floating tread is a gap you fall into and
    // a ramp you can shoot through.
    if (axis === "+x" || axis === "-x") {
      const sign = axis === "+x" ? 1 : -1;
      const a = x + sign * run * i;
      const b = a + sign * run;
      out.push(box(Math.min(a, b), baseY, z - half, Math.max(a, b), top, z + half));
    } else {
      const sign = axis === "+z" ? 1 : -1;
      const a = z + sign * run * i;
      const b = a + sign * run;
      out.push(box(x - half, baseY, Math.min(a, b), x + half, top, Math.max(a, b)));
    }
  }
  return out;
}

/**
 * A floor slab with a rectangular hole in it, as four boxes.
 *
 * A vertical map is mostly this: a level with a void where the atrium comes
 * through. Doing it by hand is four boxes whose edges have to line up exactly,
 * and a one-centimetre disagreement is a crack the player falls through.
 */
export function slabWithHole(
  minX: number,
  minZ: number,
  maxX: number,
  maxZ: number,
  y: number,
  thickness: number,
  hole: { minX: number; minZ: number; maxX: number; maxZ: number },
): Aabb[] {
  const y0 = y - thickness;
  return [
    box(minX, y0, minZ, maxX, y, hole.minZ),
    box(minX, y0, hole.maxZ, maxX, y, maxZ),
    box(minX, y0, hole.minZ, hole.minX, y, hole.maxZ),
    box(hole.maxX, y0, hole.minZ, maxX, y, hole.maxZ),
  ];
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
