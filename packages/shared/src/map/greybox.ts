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

import type { Aabb } from "../sim/collision.ts";
import { StaticAabbWorld } from "../sim/collision.ts";

export interface GreyboxMap {
  id: number;
  name: string;
  boxes: Aabb[];
  /** Staggered edge spawns, as the brief's insertion is. Feet position. */
  spawns: { x: number; y: number; z: number; yaw: number }[];
}

function box(
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
): Aabb {
  return { minX, minY, minZ, maxX, maxY, maxZ };
}

const HALF_X = 20;
const HALF_Z = 14;
const WALL = 1;
const CEIL = 6;

export const GREYBOX_M0: GreyboxMap = {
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
  spawns: [
    { x: -17, y: 0.05, z: -11, yaw: -2.1446 },
    { x: -17, y: 0.05, z: 11, yaw: -0.997 },
    { x: 17, y: 0.05, z: -11, yaw: 2.1446 },
    { x: 17, y: 0.05, z: 11, yaw: 0.997 },
    { x: 0, y: 0.05, z: -12, yaw: 3.1415926 },
    { x: 0, y: 0.05, z: 12, yaw: 0 },
    { x: -17, y: 0.05, z: 0, yaw: -1.5707963 },
    { x: 17, y: 0.05, z: 0, yaw: 1.5707963 },
  ],
};

export const GREYBOX_M0_WORLD = new StaticAabbWorld(GREYBOX_M0.boxes);

export function mapById(id: number): GreyboxMap {
  if (id !== GREYBOX_M0.id) throw new Error(`unknown map id ${id}`);
  return GREYBOX_M0;
}
