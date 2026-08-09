/**
 * The M0 greybox room.
 *
 * It lives in `shared` because client prediction and server authority must
 * collide against byte-identical geometry. A map defined on one side and
 * approximated on the other is the classic desync, and it looks exactly like a
 * netcode bug.
 *
 * Everything is axis-aligned — see the scope note in sim/collision.ts. M1
 * replaces this with real geometry behind the same `CollisionWorld` interface.
 */

import { StaticAabbWorld } from "../sim/collision.ts";
import { box, type GameMap } from "./types.ts";

const HALF_X = 20;
const HALF_Z = 14;
const WALL = 1;
const CEIL = 6;

export const GREYBOX_M0: GameMap = {
  id: 1,
  name: "m0_room",
  boxes: [
    // floor
    box(-HALF_X, -1, -HALF_Z, HALF_X, 0, HALF_Z),
    // walls
    box(-HALF_X - WALL, 0, -HALF_Z - WALL, -HALF_X, CEIL, HALF_Z + WALL),
    box(HALF_X, 0, -HALF_Z - WALL, HALF_X + WALL, CEIL, HALF_Z + WALL),
    box(-HALF_X - WALL, 0, -HALF_Z - WALL, HALF_X + WALL, CEIL, -HALF_Z),
    box(-HALF_X - WALL, 0, HALF_Z, HALF_X + WALL, CEIL, HALF_Z + WALL),
    // ceiling — closes the box so a jump can't leave the room
    box(-HALF_X - WALL, CEIL, -HALF_Z - WALL, HALF_X + WALL, CEIL + WALL, HALF_Z + WALL),

    // A central divider with a doorway either side of it, so there is something
    // to break line of sight against while watching interpolation.
    box(-1, 0, -HALF_Z, 1, 3.2, -4),
    box(-1, 0, 4, 1, 3.2, HALF_Z),

    // Crates. 1.1m — tall enough to vault later, short enough to shoot over.
    box(-12, 0, -8, -10, 1.1, -6),
    box(-12, 0, 6, -10, 1.1, 8),
    box(10, 0, -8, 12, 1.1, -6),
    box(10, 0, 6, 12, 1.1, 8),
    box(-2.4, 0, -1.2, 2.4, 1.1, 1.2),

    // A platform with stacked steps up to it — vertical space to test the
    // grounded/coyote logic and to make the interpolation buffer visible.
    box(14, 0, -4, HALF_X, 2.4, 4),
    box(12.6, 0, -4, 14, 1.6, 4),
    box(11.2, 0, -4, 12.6, 0.8, 4),
  ],
  // Staggered edge spawns, each facing the middle of the room — you insert
  // looking at the map, not at the wall behind you.
  //
  // yaw convention: forward = (−sin yaw, −cos yaw), so yaw 0 looks down −Z.
  // These are literals rather than an atan2 call because this module is shared
  // by client and server, and nothing engine-dependent belongs in it.
  // The open floor, inset from the walls by more than a drone's hull.
  patrol: { minX: -17, maxX: 17, minZ: -11, maxZ: 11 },
  /**
   * Pickups sit AWAY from the spawns and near the contested middle, so
   * resupplying is a decision to move towards the fight rather than a lap of
   * the safe edge. The two health packs flank the central divider, which is the
   * one piece of cover worth fighting over.
   *
   * The first pass put four of these inside that divider and inside the raised
   * platform — exactly the failure the spawns had before `maps.test.ts` started
   * asserting clearance. A pickup inside a wall is worse than invisible:
   * `withinPickupRange` is a sphere test with no line of sight in it, so it
   * would still be taken by someone walking past the far side.
   */
  pickups: [
    { x: -6, y: 0.5, z: -6, kind: "ammo" },
    { x: 6, y: 0.5, z: 6, kind: "ammo" },
    { x: -6, y: 0.5, z: 6, kind: "ammo" },
    { x: 6, y: 0.5, z: -6, kind: "ammo" },
    { x: -4, y: 0.5, z: 0, kind: "health" },
    { x: 4, y: 0.5, z: 0, kind: "health" },
  ],
  spawns: [
    { x: -17, y: 0.05, z: -11, yaw: -2.1446 },
    { x: -17, y: 0.05, z: 11, yaw: -0.997 },
    { x: 17, y: 0.05, z: -11, yaw: 2.1446 },
    { x: 17, y: 0.05, z: 11, yaw: 0.997 },
    // These three used to sit at (0,−12), (0,12) and (17,0), which are inside
    // the central divider and inside the platform respectively. Nobody noticed
    // because depenetration shoves you out — at 5 cm a tick, so three of the
    // eight spawns began every match by squeezing the player sideways out of a
    // wall. `maps.test.ts` now asserts every spawn is clear.
    { x: -6, y: 0.05, z: -12, yaw: 3.1415926 },
    { x: 6, y: 0.05, z: 12, yaw: 0 },
    { x: -17, y: 0.05, z: 0, yaw: -1.5707963 },
    { x: 17, y: 0.05, z: 8, yaw: 1.13 },
  ],
};

export const GREYBOX_M0_WORLD = new StaticAabbWorld(GREYBOX_M0.boxes);


