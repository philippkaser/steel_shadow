/**
 * The dev room.
 *
 * One open hall with four stations around it and a 90 m range lane running
 * north, built so that every question you might ask about the game has a place
 * to ask it and a number to compare the answer against.
 *
 * ── Why the dimensions are what they are ─────────────────────────────────────
 *
 * Everything measurable here is derived from `MOVE` and the weapon config
 * rather than picked, so the room stays correct when those change:
 *
 *  - Jump apex is `jumpSpeed² / (2 · gravity)` = 6.4² / 44 = **0.93 m**. The
 *    step blocks bracket it at 0.5 / 0.75 / 0.9 / 1.05, so one of them is
 *    always just out of reach and you can see which.
 *  - Jump distance is `maxGroundSpeed · 2 · jumpSpeed / gravity` = 6.2 × 0.582
 *    = **3.6 m**. The gaps bracket that at 2 / 3 / 3.6 / 4.2.
 *  - The crouch tunnel is 1.3 m: above `hullCrouchHeight` (1.2) and below
 *    `hullHeight` (1.8), so it is passable crouched and only crouched.
 *  - Range markers sit at the VK-9's falloff breakpoints — 25 m where damage
 *    starts dropping and 55 m where it stops — plus 10, 40 and 90 (its maximum
 *    range) so the curve can be felt at both ends.
 *  - The spray wall is exactly 20 m from its firing line, so a 30-round burst
 *    paints the pattern at a known scale: 1° of spray is 35 cm on that wall.
 *
 * ── What is deliberately NOT here ────────────────────────────────────────────
 *
 * Ramps and anything at an angle. `sim/collision.ts` is exact against
 * axis-aligned boxes and only against those; a slope would silently make the
 * movement solver approximate, which is a netcode decision, not a level design
 * one. Stairs do the same job with none of that.
 */

import { MOVE } from "../sim/constants.ts";
import { idOf } from "../config/registry.ts";
import { ALL_WEAPONS } from "../config/content.ts";
import { StaticAabbWorld } from "../sim/collision.ts";
import {
  box,
  type GameMap,
  type MapStation,
  type MapTarget,
  type MapWeaponRack,
} from "./types.ts";

const HALF_PI = 1.5707963267948966;
const PI = 3.141592653589793;

/** Derived, not chosen — see the header. */
export const JUMP_APEX_M = (MOVE.jumpSpeed * MOVE.jumpSpeed) / (2 * MOVE.gravity);
export const JUMP_REACH_M = MOVE.maxGroundSpeed * ((2 * MOVE.jumpSpeed) / MOVE.gravity);

/** Where the range lane starts. Every marked distance is measured from here. */
const FIRING_LINE_Z = -16;
/** Distances marked in the lane, metres. The middle three are the falloff table. */
export const RANGE_MARKS = [10, 25, 40, 55, 90] as const;
/** Distance from the spray firing line to the flat wall. */
export const SPRAY_DISTANCE_M = 20;

const SPRAY_WALL_Z = -13;
const SPRAY_LINE_Z = SPRAY_WALL_Z + SPRAY_DISTANCE_M;
const SPRAY_X = 28;

const boxes = [
  // --- the hall ------------------------------------------------------------
  // Built explicitly rather than from `shell`, because the north wall needs a
  // gap for the lane mouth and filtering a helper's output to punch a hole in
  // it is the kind of cleverness that silently opens the wrong wall.
  box(-51, -1, -17, 51, 0, 51), // floor
  box(-51, 10, -17, 51, 11, 51), // ceiling
  box(-51, 0, -17, -50, 10, 51), // west
  box(50, 0, -17, 51, 10, 51), // east
  box(-51, 0, 50, 51, 10, 51), // south
  box(-51, 0, -17, -6, 10, -16), // north, west of the lane mouth
  box(6, 0, -17, 51, 10, -16), // north, east of the lane mouth

  // --- the range lane, 90 m of it ------------------------------------------
  box(-7, -1, -111, 7, 0, -16), // floor
  box(-7, 6, -111, 7, 7, -16), // ceiling
  box(-7, 0, -111, -6, 6, -16), // west
  box(6, 0, -111, 7, 6, -16), // east
  box(-7, 0, -111, 7, 6, -110), // back stop
  // Distance markers: a low kerb across the lane, readable from the line.
  //
  // Split either side of centre rather than run across, because the target for
  // that distance stands at exactly that z — a continuous kerb would put the
  // dummy's feet inside 12 cm of solid geometry, and it would then be shot
  // while standing in the floor.
  ...RANGE_MARKS.flatMap((d) => [
    box(-6, 0, FIRING_LINE_Z - d - 0.15, -0.6, 0.12, FIRING_LINE_Z - d + 0.15),
    box(0.6, 0, FIRING_LINE_Z - d - 0.15, 6, 0.12, FIRING_LINE_Z - d + 0.15),
  ]),
  // Waist-high cover at 25 m, either side of a firing slot.
  box(-6, 0, FIRING_LINE_Z - 25.6, -2.5, 1.05, FIRING_LINE_Z - 25.2),
  box(2.5, 0, FIRING_LINE_Z - 25.6, 6, 1.05, FIRING_LINE_Z - 25.2),

  // --- spray wall ----------------------------------------------------------
  // A flat slab exactly 20 m from its line. Turn `impactSeconds` up in the feel
  // lab and a burst paints its own pattern in bullet holes.
  box(SPRAY_X - 6, 0, SPRAY_WALL_Z - 1, SPRAY_X + 6, 7, SPRAY_WALL_Z),
  box(SPRAY_X - 6, 0, SPRAY_LINE_Z - 0.15, SPRAY_X + 6, 0.12, SPRAY_LINE_Z + 0.15),

  // --- movement gym, east --------------------------------------------------
  // Step blocks bracketing the computed jump apex. One of these is always just
  // out of reach, and which one tells you whether the numbers still hold.
  box(18, 0, -10, 21, 0.5, -7),
  box(23, 0, -10, 26, 0.75, -7),
  box(28, 0, -10, 31, 0.9, -7),
  box(33, 0, -10, 36, 1.05, -7),

  // A staircase with 0.3 m risers.
  //
  // It is here as EVIDENCE, not as furniture: `sim/collision.ts` has no
  // step-up, so every riser — however small — has to be jumped. Real stairs are
  // currently unwalkable and this is where you see that. See the station note.
  box(18, 0, -4, 21, 0.3, -2),
  box(21, 0, -4, 24, 0.6, -2),
  box(24, 0, -4, 27, 0.9, -2),
  box(27, 0, -4, 30, 1.2, -2),
  box(30, 0, -4, 36, 1.5, -2),
  // Run off the end of this for coyote time. Level with the top of the stairs.
  box(36, 0, -4, 44, 1.5, -2),

  // Gap jumps, bracketing the computed 3.6 m reach. Platforms are 0.9 m — the
  // apex — so you can get onto them at all, and a failed jump is a short drop.
  box(18, 0, 2, 24, 0.9, 5),
  box(26, 0, 2, 30, 0.9, 5), // 2.0 m
  box(33, 0, 2, 37, 0.9, 5), // 3.0 m
  box(40.6, 0, 2, 44, 0.9, 5), // 3.6 m — exactly the computed reach
  box(18, 0, 8, 24, 0.9, 11),
  box(28.2, 0, 8, 34, 0.9, 11), // 4.2 m — should not be makeable

  // Crouch tunnel, traversed along X. 1.3 m of headroom: above
  // `hullCrouchHeight` (1.2), below `hullHeight` (1.8).
  box(38, 1.3, 8, 46, 3.2, 14), // roof
  box(38, 0, 7.6, 46, 3.2, 8), // side
  box(38, 0, 14, 46, 3.2, 14.4), // side

  // --- physics pit, west ---------------------------------------------------
  // A walled bay, so a shoved crate stays where it was shoved.
  box(-46, 0, -12, -45.6, 2, 14),
  box(-46, 0, -12.4, -16, 2, -12),
  box(-46, 0, 14, -16, 2, 14.4),
  box(-16, 0, -12.4, -15.6, 2, 2), // partial east wall, gap at z > 2 to walk in
  // Something to shove crates off, and a shelf to stack them on.
  box(-40, 0, -6, -34, 1.2, 0),
  box(-28, 0, 4, -22, 0.6, 10),

  // --- netcode bay, south --------------------------------------------------
  // Peek corners: pillars with a gap either side, for peeker's advantage.
  box(-10, 0, 24, -6, 4, 25),
  box(6, 0, 24, 10, 4, 25),
  box(-2, 0, 30, 2, 4, 31),
  // A back stop, so a miss does not travel the length of the hall.
  box(-14, 0, 44, 14, 5, 44.4),
];

/** Everything you can teleport to. Dev builds only. */
/**
 * The armoury: one rack per weapon, in a row you walk along.
 *
 * Placed on the hub's near wall, facing the spawn, in the order a player would
 * think about them — workhorse, then the two specialists, then the siege
 * weapon, then the sidearm. Two metres apart, which is comfortably wider than
 * `RACK.radiusMetres` so that standing at one is never ambiguous.
 *
 * DERIVED from the weapon registry rather than typed out, so a sixth weapon
 * dropped into `config/weapons/` grows a sixth rack without anyone editing a
 * map. That is the same promise architecture §8 makes about the sim, applied to
 * the room you test the sim in — and it is the reason the row is centred on the
 * spawn rather than starting at a fixed x.
 */
const RACK_ORDER = ["kr7", "wsp4", "plr3", "arc90", "vk9"];
const RACK_SPACING_M = 2;
const RACK_Z = 14.5;

const WEAPON_RACKS: MapWeaponRack[] = rackRow();

function rackRow(): MapWeaponRack[] {
  // Anything in the registry that the order above does not mention goes on the
  // end, so a new weapon is never silently missing from the armoury.
  const keys = [
    ...RACK_ORDER.filter((k) => ALL_WEAPONS.some((w) => w.key === k)),
    ...ALL_WEAPONS.map((w) => w.key).filter((k) => !RACK_ORDER.includes(k)),
  ];
  const span = (keys.length - 1) * RACK_SPACING_M;
  return keys.map((weapon, i) => ({
    x: -span / 2 + i * RACK_SPACING_M,
    y: 0,
    z: RACK_Z,
    // Facing −Z, back down the hall towards the range: you walk up to the row
    // with your back to where you are about to go and shoot.
    yaw: 0,
    weapon,
  }));
}

const stations: MapStation[] = [
  {
    name: "hub",
    x: 0,
    y: 0.05,
    z: 10,
    yaw: 0,
    note: "Spawn. Faces the range lane; the armoury is behind you.",
  },
  {
    name: "armoury",
    x: 0,
    y: 0.05,
    z: RACK_Z - 2.6,
    // Facing +Z, at the row. Turned to look AT the racks rather than past
    // them, because the point of the station is to be able to see what you are
    // choosing between.
    yaw: Math.PI,
    note: "The weapon racks. Walk up to one and press F to take it.",
  },
  {
    name: "range",
    x: 0,
    y: 0.05,
    z: FIRING_LINE_Z + 1.5,
    yaw: 0,
    note: `Firing line. Targets at ${RANGE_MARKS.join(", ")} m; the middle three are the falloff breakpoints.`,
  },
  {
    name: "spray",
    x: SPRAY_X,
    y: 0.05,
    z: SPRAY_LINE_Z,
    yaw: 0,
    note: `Flat wall at ${SPRAY_DISTANCE_M} m. 1° of spray is 35 cm there. Raise impactSeconds in the feel lab to leave the pattern up.`,
  },
  {
    name: "movement",
    x: 16,
    y: 0.05,
    z: -8,
    yaw: -HALF_PI,
    note:
      `Jump apex ${JUMP_APEX_M.toFixed(2)} m, reach ${JUMP_REACH_M.toFixed(2)} m; the blocks and gaps bracket both. ` +
      "The staircase has 0.3 m risers and still has to be jumped — there is no step-up in the collision solver.",
  },
  {
    // Aimed at where the crates actually settle, not at the bay in general.
    // Measured: the pile centres on (-32.5, 2.0), 14.6 m from here.
    name: "physics",
    x: -22,
    y: 0.05,
    z: 1,
    yaw: 1.71,
    note:
      "Crate bay. Walk into a crate and it yields; lean on it and it keeps going. " +
      "Shoot one and it moves — a round carries 12 N·s into a 6.1 kg crate.",
  },
  {
    name: "netcode",
    x: 0,
    y: 0.05,
    z: 20,
    yaw: PI,
    note: "Strafing targets and peek corners. Run the client with ?loss= and watch the rewind.",
  },
];

/**
 * Targets.
 *
 * The static ones are the range; the railed ones are the point of the netcode
 * bay. A target moving at 6 m/s covers 1.5 m during a 250 ms rewind, which is
 * three body widths — enough that aiming at where it looks and aiming at where
 * it is are visibly different acts.
 */
const targets: MapTarget[] = [
  ...RANGE_MARKS.map((d) => ({ x: 0, y: 0, z: FIRING_LINE_Z - d, label: `${d}m` })),
  // Behind the waist-high wall at 25 m, so shooting over cover is testable.
  { x: -4, y: 0, z: FIRING_LINE_Z - 26, label: "25m cover" },
  { x: 4, y: 0, z: FIRING_LINE_Z - 26, label: "25m cover" },
  // The netcode bay.
  { x: 0, y: 0, z: 34, rail: { axis: "x", span: 8, speed: 3 }, label: "rail 3m/s" },
  { x: 0, y: 0, z: 39, rail: { axis: "x", span: 10, speed: 6 }, label: "rail 6m/s" },
  { x: -8, y: 0, z: 27, label: "peek left" },
  { x: 8, y: 0, z: 27, label: "peek right" },
];

export const DEV_ROOM: GameMap = {
  id: idOf("map", "dev_room"),
  name: "dev_room",
  boxes,
  // Four spawns spread across the hall, so two clients do not land inside
  // each other while testing.
  spawns: [
    { x: 0, y: 0.05, z: 10, yaw: 0 },
    { x: -8, y: 0.05, z: 12, yaw: 0 },
    { x: 8, y: 0.05, z: 12, yaw: 0 },
    { x: 0, y: 0.05, z: 16, yaw: 0 },
  ],
  stations,
  targets,
  /** Crates spawn in the physics bay rather than on top of the spawn point. */
  propOrigin: { x: -31, y: 0, z: 2 },
  /**
   * The central hall only — deliberately not the whole map.
   *
   * Clear of the movement gym (x > 17), the physics bay (x < −15), the range
   * lane mouth (z < −15) and the netcode bay's pillars (z > 22). A patrol area
   * that overlaps geometry is a drone pinned against a wall.
   */
  patrol: { minX: -13, maxX: 15, minZ: -13, maxZ: 21 },
  /**
   * Two of each, on the hub floor where they are trivially reachable. The dev
   * room is a measuring instrument, not a level — these exist so the pickup and
   * the heal channel can be exercised without playing a match for them.
   */
  pickups: [
    { x: -2, y: 0.5, z: -2, kind: "ammo" },
    { x: 2, y: 0.5, z: -2, kind: "ammo" },
    { x: -2, y: 0.5, z: 2, kind: "health" },
    { x: 2, y: 0.5, z: 2, kind: "health" },
  ],
  weaponRacks: WEAPON_RACKS,
};

export const DEV_ROOM_WORLD = new StaticAabbWorld(DEV_ROOM.boxes);
