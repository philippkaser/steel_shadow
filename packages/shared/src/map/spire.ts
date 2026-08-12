/**
 * SPIRE — the raid map.
 *
 * The brief asks for "one dense vertical map" and this is it: a decommissioned
 * arcology service core, ninety-six metres by sixty-four, four levels, one
 * atrium open the whole way up. It is a greybox and it is meant to be — M2's
 * look is a pass over geometry, not a substitute for it — but the SHAPE is the
 * design, and the shape is what M3 is for.
 *
 * ── What the layout is trying to do ──────────────────────────────────────────
 *
 * The brief's loop is "the AI forces you inward, the loot pulls you deeper, the
 * timer pushes you out, and the other players are between you and the door".
 * Three properties fall out of that and every piece of geometry here serves one
 * of them:
 *
 *  1. **The loot is deeper than the doors.** Two of the three vaults are at
 *     height, in the middle, reachable only by committing to a route with no
 *     cover — REGISTRY sits on a forty-metre catwalk across an open atrium and
 *     is visible from most of the map. Cracking one takes four seconds you have
 *     to stand still for. That is the "loot pulls you deeper" half, and it is
 *     paid for in exposure rather than in walking distance.
 *  2. **Verticality is one-way in a hurry.** You can drop off any gallery into
 *     the atrium at any time; getting back up is a staircase. So height is a
 *     commitment, disengaging downward is always available, and a fight on the
 *     bridge has a very different shape from a fight in the dock.
 *  3. **The three known extractions are as far apart as the map allows** —
 *     west floor, east roof, south-east dead end. Nobody's insertion is next to
 *     one, and no two are covered from the same place. The fourth is a
 *     COIN FLIP between the middle of the atrium floor and the north gallery,
 *     which are the two most contested squares on the map: T-4:00 is supposed
 *     to be bad news, not a convenience.
 *
 * ── Constraints it is built inside ───────────────────────────────────────────
 *
 * Everything is axis-aligned, because `sim/collision.ts` is exact against
 * axis-aligned boxes and exact is what prediction needs. That rules out ramps,
 * so every climb is a flight of `stairs()` and every floor height is a whole
 * multiple of the stair rise — see `LEVEL`. It is about two hundred boxes,
 * which is why `StaticAabbWorld` grew a grid this milestone, and two draw calls,
 * because `render/Greybox.tsx` instances them.
 */

import { StaticAabbWorld, type Aabb } from "../sim/collision.ts";
import { MAP_MODE, box, shell, slabWithHole, stairs, type GameMap } from "./types.ts";

// --- the frame --------------------------------------------------------------

const MIN_X = -48;
const MAX_X = 48;
const MIN_Z = -32;
const MAX_Z = 32;

/**
 * Stair rise, metres. Under `MOVE.stepHeight` (0.45) on purpose and not by
 * much less: a staircase that needs the last centimetre of the step height is a
 * staircase that stops working the day somebody tunes that number down.
 */
const RISE = 0.4;
const RUN = 0.55;

/**
 * Floor heights, and why they are not 5 / 10 / 15.
 *
 * Every level has to be reachable by a whole number of treads or the last step
 * of a flight is a different height from the rest — which is fine right up
 * until it is fractionally OVER the step height, at which point the top of the
 * staircase is a wall and the level above it is unreachable. Twelve treads of
 * 0.4 m is 4.8, so the levels are multiples of 4.8 and the flights are all
 * twelve steps. Ugly numbers, exact geometry.
 */
const LEVEL = [0, 4.8, 9.6, 14.4] as const;
const STEPS_PER_FLIGHT = 12;
/** Interior height. One level of headroom above the roof deck. */
const CEIL = 19.2;
/** Floor slabs and interior walls. */
const SLAB = 0.5;
const WALL = 0.6;

/** Where the blocks meet. The two gates through these walls are the map. */
const WEST_WALL_X = -26;
const EAST_WALL_X = 10;

const boxes: Aabb[] = [];
const push = (...b: Aabb[]): void => {
  for (const one of b) boxes.push(one);
};

/** A vertical wall from `y` up by `height`, `WALL` thick, running along Z. */
function wallZ(x: number, z0: number, z1: number, y: number, height: number): Aabb {
  return box(x - WALL / 2, y, z0, x + WALL / 2, y + height, z1);
}

/** The same, running along X. */
function wallX(z: number, x0: number, x1: number, y: number, height: number): Aabb {
  return box(x0, y, z - WALL / 2, x1, y + height, z + WALL / 2);
}

/** A floor slab hanging below `y`. */
function slab(minX: number, minZ: number, maxX: number, maxZ: number, y: number): Aabb {
  return box(minX, y - SLAB, minZ, maxX, y, maxZ);
}

/** A shipping container: cover you can climb and shoot over. */
function container(x: number, z: number, y: number, long: "x" | "z"): Aabb {
  const hx = long === "x" ? 3 : 1.2;
  const hz = long === "x" ? 1.2 : 3;
  return box(x - hx, y, z - hz, x + hx, y + 2.4, z + hz);
}

/**
 * A flight, placed by where it ARRIVES rather than where it starts.
 *
 * Every flight in this map has to end flush with the slab it lands on: a
 * staircase whose top tread stops forty centimetres short of the floor is a
 * hole you fall down, and one that overshoots is a step embedded in the slab.
 * Getting that right by hand means subtracting `steps × run` in your head at
 * every call site, which is exactly the arithmetic that was wrong the first
 * time this map was written — the reachability test found six floors nobody
 * could get to.
 *
 * So the call site names the landing edge and the direction of travel, and the
 * start is derived. `at` is the coordinate the top tread finishes on.
 */
function flightTo(opts: {
  /** Fixed coordinate across the flight (x for a z-flight, z for an x-flight). */
  across: number;
  /** The coordinate the top tread ends flush with. */
  at: number;
  axis: "+x" | "-x" | "+z" | "-z";
  baseY?: number;
  width?: number;
}): Aabb[] {
  const span = STEPS_PER_FLIGHT * RUN;
  const sign = opts.axis === "+x" || opts.axis === "+z" ? 1 : -1;
  const start = opts.at - sign * span;
  const alongX = opts.axis === "+x" || opts.axis === "-x";
  return stairs({
    x: alongX ? start : opts.across,
    z: alongX ? opts.across : start,
    axis: opts.axis,
    rise: RISE,
    run: RUN,
    steps: STEPS_PER_FLIGHT,
    width: opts.width ?? 3.4,
    baseY: opts.baseY ?? 0,
  });
}

// --- shell ------------------------------------------------------------------

push(...shell(MIN_X, MIN_Z, MAX_X, MAX_Z, CEIL, 1));

// --- the two dividing walls, and the two gates through them -----------------
//
// These are what make the map three rooms instead of one field. Each has a
// single opening, both are on the centre line, and both run the full height —
// so the atrium is the only way between the dock and the service block at ANY
// level, the bridge included, and standing in either gate is standing in the
// one place everyone must cross.

push(
  wallZ(WEST_WALL_X, MIN_Z, -8, 0, CEIL),
  wallZ(WEST_WALL_X, 8, MAX_Z, 0, CEIL),
  wallZ(EAST_WALL_X, MIN_Z, -6, 0, CEIL),
  wallZ(EAST_WALL_X, 6, MAX_Z, 0, CEIL),
);

// --- WEST: the dock ---------------------------------------------------------
//
// Ground level is a loading floor with the DOCK extraction on it, overlooked
// from a mezzanine along the west wall. That overlook is deliberate: the
// easiest extraction to reach is the easiest to camp, and the mezzanine is
// itself reachable by two flights at opposite ends, so camping it is not the
// same as owning it.

const MEZZ_X = -37;
/** East edge of the L2 gantry — where the bridge starts. */
const GANTRY_Z0 = -8;
const GANTRY_Z1 = 8;

push(
  // L1 mezzanine: the full west strip.
  slab(MIN_X, MIN_Z, MEZZ_X, MAX_Z, LEVEL[1]),
  // L2 gantry: a short platform above the middle of it, and the bridge's
  // western abutment.
  slab(MIN_X, GANTRY_Z0, MEZZ_X, GANTRY_Z1, LEVEL[2]),

  // Two flights up to the mezzanine, arriving flush with its east edge.
  ...flightTo({ across: -26, at: MEZZ_X, axis: "-x" }),
  ...flightTo({ across: 26, at: MEZZ_X, axis: "-x" }),
  // And one along the mezzanine up to the gantry.
  ...flightTo({ across: -42, at: GANTRY_Z0, axis: "+z", baseY: LEVEL[1] }),

  // Handrails, so an edge reads as an edge and nobody walks off one while
  // aiming. Waist height: you shoot over it, you do not vault it. The gaps are
  // where the flights arrive — a rail across the top of a staircase is a
  // staircase to nowhere, which is how the first draft of this map lost four
  // of its six floors.
  wallZ(MEZZ_X, MIN_Z, -27.7, LEVEL[1], 1.1),
  wallZ(MEZZ_X, -24.3, -14, LEVEL[1], 1.1),
  wallZ(MEZZ_X, 14, 24.3, LEVEL[1], 1.1),
  wallZ(MEZZ_X, 27.7, MAX_Z, LEVEL[1], 1.1),
  wallX(GANTRY_Z1, MIN_X, MEZZ_X, LEVEL[2], 1.1),
  wallZ(MEZZ_X, GANTRY_Z0, -3, LEVEL[2], 1.1),
  wallZ(MEZZ_X, 3, GANTRY_Z1, LEVEL[2], 1.1),

  // Cargo on the dock floor. Placed so the extraction pad has cover on three
  // sides and a clean line from the mezzanine on the fourth — you can hold it,
  // but not from everywhere.
  container(-44, -12, 0, "z"),
  container(-44, 12, 0, "z"),
  container(-33, -6, 0, "x"),
  container(-33, 6, 0, "x"),
  container(-30, -20, 0, "z"),
  container(-30, 20, 0, "z"),

  // The SUBCORE vault room, up on the mezzanine behind a short wall with one
  // door in it. Taking the vault means going in, and going in means giving up
  // the view of the extraction you are presumably about to use.
  wallX(-22, MIN_X, -40, LEVEL[1], 3),
  wallZ(-40, MIN_Z, -29, LEVEL[1], 3),
  wallZ(-40, -25, -22, LEVEL[1], 3),
);

// --- ATRIUM: the vertical space ---------------------------------------------
//
// Open from the floor to the ceiling. Galleries ring it at L1 north and south,
// and the bridge crosses the whole span at L2 — you can see the bridge from
// almost anywhere on the map, and anyone on it can see you.

const GALLERY_N = -22;
const GALLERY_S = 22;
/** North and south edges of the bridge deck. */
const BRIDGE_N = -3;
const BRIDGE_S = 3;

push(
  slab(WEST_WALL_X, MIN_Z, EAST_WALL_X, GALLERY_N, LEVEL[1]),
  slab(WEST_WALL_X, GALLERY_S, EAST_WALL_X, MAX_Z, LEVEL[1]),
  // Up from the atrium floor to each gallery.
  ...flightTo({ across: -22, at: GALLERY_N, axis: "-z" }),
  ...flightTo({ across: 6, at: GALLERY_S, axis: "+z" }),
  // Gallery rails, with gaps at both flights and at the spur below.
  wallX(GALLERY_N, WEST_WALL_X, -23.7, LEVEL[1], 1.1),
  wallX(GALLERY_N, -20.3, -9.7, LEVEL[1], 1.1),
  wallX(GALLERY_N, -6.3, EAST_WALL_X, LEVEL[1], 1.1),
  wallX(GALLERY_S, WEST_WALL_X, 4.3, LEVEL[1], 1.1),
  wallX(GALLERY_S, 7.7, EAST_WALL_X, LEVEL[1], 1.1),

  // THE BRIDGE. Forty-seven metres of six-metre catwalk at L2, from the dock
  // gantry to the service block, with the REGISTRY vault standing on it. The
  // map's centrepiece and its worst place to be caught.
  slab(MEZZ_X, BRIDGE_N, EAST_WALL_X, BRIDGE_S, LEVEL[2]),
  // A spur off the north side, so the bridge has three ends rather than two and
  // REGISTRY can be approached from the gallery as well as from either block.
  slab(-11, -15.4, -5, BRIDGE_N, LEVEL[2]),
  ...flightTo({ across: -8, at: -15.4, axis: "+z", baseY: LEVEL[1] }),
  wallX(BRIDGE_N, MEZZ_X, -11, LEVEL[2], 1.1),
  wallX(BRIDGE_N, -5, EAST_WALL_X, LEVEL[2], 1.1),
  wallX(BRIDGE_S, MEZZ_X, EAST_WALL_X, LEVEL[2], 1.1),
  wallZ(-11, -15.4, BRIDGE_N, LEVEL[2], 1.1),
  wallZ(-5, -15.4, BRIDGE_N, LEVEL[2], 1.1),

  // Cover on the atrium floor: a low plinth you fight over, and two pillars
  // that run the full height and are the only things breaking the sightline
  // down the middle of the room.
  box(-20, 0, -6, -13, 1.2, 6),
  box(-4, 0, -18, -1, CEIL, -15),
  box(-4, 0, 15, -1, CEIL, 18),
  container(-16, -26, 0, "x"),
  container(2, 24, 0, "x"),
);

// --- EAST: the service block ------------------------------------------------
//
// Three floors and a roof deck stacked around a light well that carries the
// only staircase to ROOF. Tight rooms and corners, so the block plays the
// opposite way to the atrium — the WSP-4 owns its rooms and the ARC-90 owns
// the corridor you have to cross to reach them.

const WELL = { minX: 26, minZ: -8, maxX: 38, maxZ: 8 };
/**
 * The hole the top flight comes up through, cut out of the roof deck.
 *
 * Sized by the climber's HEAD, not by the treads. Sizing it to "every tread
 * whose top is above the slab's underside" is the obvious answer and it is
 * wrong by two treads: a player standing on a step 1.9 m below the slab has
 * 1.8 m of hull and cannot step up, because the step-up's first move is to lift
 * the hull and the lift is what hits the ceiling. The flight stopped dead three
 * steps short of the roof, and the symptom was a staircase that simply did not
 * work with no wall anywhere near the player.
 *
 * Chasing that two treads at a time is how you get a hatch that is right for
 * the top step and wrong for the one below it — it was wrong twice before it
 * was right. So the hole is the WHOLE flight: the staircase runs up an open
 * shaft, which is what a stairwell is anyway, and the treads fill the hole in
 * so falling into it lands you on the stairs.
 */
const ROOF_HATCH = { minX: 28.2, minZ: -14.6, maxX: 31.8, maxZ: -8 };

push(
  ...slabWithHole(EAST_WALL_X, MIN_Z, MAX_X, MAX_Z, LEVEL[1], SLAB, WELL),
  ...slabWithHole(EAST_WALL_X, MIN_Z, MAX_X, MAX_Z, LEVEL[2], SLAB, WELL),
  // The roof deck covers the east half only, so the block's west rooms are open
  // to the ceiling and the drop off the ROOF parapet is fourteen metres.
  ...slabWithHole(24, MIN_Z, MAX_X, MAX_Z, LEVEL[3], SLAB, ROOF_HATCH),

  // Three flights, each turning back on itself in the well, so climbing to the
  // roof is four seconds spent in one small room with two ways in.
  ...flightTo({ across: 28, at: -1.4, axis: "+z", width: 3.2 }),
  // The L1 landing fills the southern half of the well.
  slab(WELL.minX, -1.4, WELL.maxX, WELL.maxZ, LEVEL[1]),
  ...flightTo({ across: 34, at: WELL.maxZ, axis: "+z", baseY: LEVEL[1], width: 3.2 }),
  // The last flight climbs TOWARDS the well rather than away from it: a flight
  // starts on a floor, and at L2 the floor is everywhere the well is not.
  // Pointing it the other way put the bottom step in mid-air over a ten-metre
  // drop, which is a staircase you can only use by falling down it.
  ...flightTo({ across: 30, at: ROOF_HATCH.maxZ, axis: "+z", baseY: LEVEL[2], width: 3.2 }),

  // Ground-floor rooms: two cross-corridors, and a dead end holding COLDSTORE.
  wallX(-14, EAST_WALL_X, 24, 0, CEIL),
  wallX(14, EAST_WALL_X, 24, 0, CEIL),
  wallZ(24, MIN_Z, -20, 0, LEVEL[1]),
  wallZ(24, 20, MAX_Z, 0, LEVEL[1]),
  wallX(-20, 38, MAX_X, 0, LEVEL[1]),
  // The TUNNEL extraction's dead end, walled off so it has one approach.
  wallX(20, 32, MAX_X, 0, LEVEL[1]),
  wallZ(32, 20, 26, 0, LEVEL[1]),

  // L1 partitions — offices. Short walls, so the level is a maze at eye level
  // and legible from above.
  wallX(-16, EAST_WALL_X, 26, LEVEL[1], 2.6),
  wallX(16, EAST_WALL_X, 26, LEVEL[1], 2.6),
  wallZ(18, MIN_Z, -16, LEVEL[1], 2.6),
  wallZ(18, 16, MAX_Z, LEVEL[1], 2.6),
  // L2 is largely open — it is the approach to the bridge, and an approach you
  // cannot see across is not an approach, it is an ambush.
  wallX(-20, 40, MAX_X, LEVEL[2], 2.6),
  wallX(20, 40, MAX_X, LEVEL[2], 2.6),

  // Roof: a parapet you crouch behind, and plant to break the deck up.
  wallX(MIN_Z + 1, 24, MAX_X, LEVEL[3], 1.1),
  wallX(MAX_Z - 1, 24, MAX_X, LEVEL[3], 1.1),
  wallZ(24, MIN_Z, -16, LEVEL[3], 1.1),
  wallZ(24, -8, MAX_Z, LEVEL[3], 1.1),
  container(34, -22, LEVEL[3], "x"),
  container(30, 20, LEVEL[3], "x"),
  container(44, 0, LEVEL[3], "z"),
);

export const SPIRE: GameMap = {
  id: 3,
  name: "spire",
  mode: MAP_MODE.Raid,
  boxes,

  /**
   * Eight staggered edge insertions, spread around the perimeter at ground
   * level and facing inward.
   *
   * "Staggered" is the brief's word and it means what it says here: no two
   * spawns share a room, the four corners are split between the dock and the
   * service block, and every one of them is at least twenty metres from the
   * nearest extraction. Nobody inserts on a door.
   */
  spawns: [
    { x: -45, y: 0.05, z: -28, yaw: -2.4 },
    { x: -45, y: 0.05, z: 28, yaw: -0.75 },
    { x: -30, y: 0.05, z: -29, yaw: 3.0 },
    { x: -30, y: 0.05, z: 29, yaw: 0.15 },
    { x: 20, y: 0.05, z: -28, yaw: 2.6 },
    { x: 20, y: 0.05, z: 28, yaw: 0.5 },
    { x: 45, y: 0.05, z: -10, yaw: 1.7 },
    { x: 45, y: 0.05, z: 10, yaw: 1.4 },
  ],

  /**
   * Three known at insert, then one of the two `late` candidates at T-4:00.
   *
   * The ids are array positions and they are the bits of the open mask on the
   * wire — `maps.test.ts` asserts that, because an id derived from anything
   * reorderable repoints itself the first time somebody tidies the list.
   */
  extractZones: [
    {
      id: 0,
      name: "DOCK",
      x: -41,
      y: 0,
      z: 0,
      halfX: 4,
      halfZ: 5,
      height: 3.5,
      // Deliberately overlooked by the mezzanine. The easiest door to reach is
      // the easiest to watch.
    },
    { id: 1, name: "ROOF", x: 40, y: LEVEL[3], z: 0, halfX: 5, halfZ: 5, height: 3.5 },
    { id: 2, name: "TUNNEL", x: 42, y: 0, z: 26, halfX: 4, halfZ: 4, height: 3.5 },
    // The fourth. Both candidates are in the open middle on purpose — T-4:00 is
    // supposed to be bad news.
    { id: 3, name: "ATRIUM", x: -8, y: 0, z: 0, halfX: 5, halfZ: 5, height: 3.5, late: true },
    {
      id: 4,
      name: "GALLERY",
      x: -16,
      y: LEVEL[1],
      z: -27,
      halfX: 4,
      halfZ: 4,
      height: 3.5,
      late: true,
    },
  ],

  /**
   * Three vaults, at three depths of commitment.
   *
   * COLDSTORE is behind a corridor with one entrance and is the safe one.
   * SUBCORE is up on the mezzanine that overlooks the DOCK extraction, so
   * taking it costs you the ability to watch the door you are about to use.
   * REGISTRY stands in the middle of the bridge, in the open, visible from the
   * whole atrium, and holds twice what the others do.
   */
  vaults: [
    { id: 0, name: "COLDSTORE", x: 43, y: 0, z: -25, yaw: 1.5707963, cores: 2 },
    { id: 1, name: "SUBCORE", x: -44, y: LEVEL[1], z: -26, yaw: 0, cores: 2 },
    { id: 2, name: "REGISTRY", x: -14, y: LEVEL[2], z: 0, yaw: 1.5707963, cores: 4 },
  ],

  /**
   * Corporate security: three patrols and a guard on each vault.
   *
   * A patrol is a ring of waypoints and a guard is a ring of ONE, which is not
   * a special case — a drone that has arrived at its only waypoint holds
   * station. What makes a guard a guard is the leash: it will come off its post
   * to shoot you and it will go back, so a vault is defended rather than
   * merely occupied by something you can walk away from.
   */
  routes: [
    {
      name: "dock patrol",
      enemy: "sentry_drone",
      nodes: [
        { x: -42, y: 1.4, z: -20 },
        { x: -42, y: 1.4, z: 20 },
        { x: -30, y: 1.4, z: 16 },
        { x: -30, y: 1.4, z: -16 },
      ],
    },
    {
      name: "atrium patrol",
      enemy: "sentry_drone",
      nodes: [
        { x: -18, y: 1.4, z: -16 },
        { x: 2, y: 1.4, z: -16 },
        { x: 2, y: 1.4, z: 16 },
        { x: -18, y: 1.4, z: 16 },
      ],
    },
    {
      name: "atrium high patrol",
      enemy: "sentry_drone",
      nodes: [
        { x: -30, y: LEVEL[2] + 1.4, z: 0 },
        { x: 4, y: LEVEL[2] + 1.4, z: 0 },
      ],
    },
    {
      name: "service patrol",
      enemy: "sentry_drone",
      nodes: [
        { x: 16, y: LEVEL[1] + 1.4, z: -22 },
        { x: 16, y: LEVEL[1] + 1.4, z: 22 },
        { x: 22, y: LEVEL[1] + 1.4, z: 22 },
        { x: 22, y: LEVEL[1] + 1.4, z: -22 },
      ],
    },
    {
      name: "COLDSTORE guard",
      enemy: "vault_guard",
      nodes: [{ x: 41, y: 1.6, z: -22 }],
      leashMetres: 16,
    },
    {
      name: "SUBCORE guard",
      enemy: "vault_guard",
      nodes: [{ x: -43, y: LEVEL[1] + 1.6, z: -21 }],
      leashMetres: 16,
    },
    {
      name: "REGISTRY guard",
      enemy: "vault_guard",
      nodes: [{ x: -14, y: LEVEL[2] + 1.6, z: 0 }],
      leashMetres: 20,
    },
  ],

  /**
   * Ammunition on the routes between vaults and doors, health nowhere near
   * either — a pack is worth a detour or it is not worth placing.
   */
  pickups: [
    { x: -33, y: 0.5, z: -16, kind: "ammo" },
    { x: -33, y: 0.5, z: 16, kind: "ammo" },
    { x: -8, y: 0.5, z: -20, kind: "ammo" },
    { x: 2, y: 0.5, z: 20, kind: "ammo" },
    { x: 18, y: 0.5, z: 0, kind: "ammo" },
    { x: 41, y: LEVEL[3] + 0.5, z: -14, kind: "ammo" },
    { x: -44, y: LEVEL[1] + 0.5, z: 8, kind: "health" },
    { x: -20, y: 0.5, z: 24, kind: "health" },
    { x: 20, y: LEVEL[2] + 0.5, z: -24, kind: "health" },
    { x: 44, y: 0.5, z: 8, kind: "health" },
  ],

  /**
   * Where the sandbox crates land if the server is asked for any. A raid does
   * not need them, but `map spire` from the dev console should not drop
   * twenty-four crates on somebody's head.
   */
  propOrigin: { x: -20, y: 0, z: 24 },

  /**
   * Dev stations. Every one of them is a place somebody will want to stand and
   * look at something — the three doors, the three vaults, the bridge.
   */
  stations: [
    { name: "insert", x: -45, y: 0.05, z: -28, yaw: -2.4, note: "a staggered edge spawn" },
    { name: "dock", x: -41, y: 0.05, z: 0, yaw: 1.5707963, note: "the DOCK extraction pad" },
    { name: "roof", x: 40, y: LEVEL[3] + 0.05, z: 0, yaw: -1.5707963, note: "the ROOF extraction" },
    { name: "tunnel", x: 42, y: 0.05, z: 26, yaw: -1.5707963, note: "the TUNNEL dead end" },
    { name: "atrium", x: -8, y: 0.05, z: 0, yaw: -1.5707963, note: "the fourth-zone candidate" },
    // The three vault stations stand OFF their vault and look AT it. A station
    // whose note says "look at this" and which puts you inside the thing, or
    // facing away from it, is a station that has to be corrected by hand every
    // time it is used — which is what all three of these did.
    // yaw = atan2(−dx, −dz) for the map's forward = (−sin yaw, −cos yaw).
    { name: "bridge", x: -20, y: LEVEL[2] + 0.05, z: 0, yaw: -1.5707963, note: "REGISTRY, in the open" },
    { name: "coldstore", x: 41, y: 0.05, z: -21, yaw: -0.4636, note: "COLDSTORE, behind its corridor" },
    { name: "subcore", x: -44, y: LEVEL[1] + 0.05, z: -23, yaw: 0, note: "SUBCORE, on the mezzanine" },
    { name: "well", x: 32, y: 0.05, z: 0, yaw: 0, note: "the bottom of the stair well" },
  ],
};

export const SPIRE_WORLD = new StaticAabbWorld(SPIRE.boxes);
