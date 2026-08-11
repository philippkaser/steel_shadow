/**
 * The map registry.
 *
 * `S_WELCOME` has carried a `mapId` since M0, and until now nothing read it:
 * the client hardcoded `GREYBOX_M0_WORLD`, the room hardcoded `GREYBOX_M0`, and
 * the scene graph hardcoded `GREYBOX_M0.boxes`. That was invisible while there
 * was one map and would have been a very confusing bug the moment there were
 * two — the server simulating one room and the client colliding against
 * another, presenting as prediction corrections in mid-air.
 *
 * So the id on the wire is now the only way either side learns what map it is
 * on, and this is the only place that turns one into geometry.
 *
 * The `CollisionWorld` per map is built ONCE, here, and shared. Building it per
 * connection would be wasted work; building it per tick would be a bug.
 */

import type { CollisionWorld } from "../sim/collision.ts";
import { DEV_ROOM, DEV_ROOM_WORLD } from "./devroom.ts";
import { GREYBOX_M0, GREYBOX_M0_WORLD } from "./greybox.ts";
import { SPIRE, SPIRE_WORLD } from "./spire.ts";
import type { GameMap } from "./types.ts";

interface Entry {
  map: GameMap;
  world: CollisionWorld;
}

const ENTRIES: Entry[] = [
  { map: GREYBOX_M0, world: GREYBOX_M0_WORLD },
  { map: DEV_ROOM, world: DEV_ROOM_WORLD },
  { map: SPIRE, world: SPIRE_WORLD },
];

const BY_ID = new Map<number, Entry>(ENTRIES.map((e) => [e.map.id, e]));
const BY_NAME = new Map<string, Entry>(ENTRIES.map((e) => [e.map.name, e]));

export const ALL_MAPS: readonly GameMap[] = ENTRIES.map((e) => e.map);

/**
 * Throws on an unknown id.
 *
 * Deliberately not a soft failure with a fallback to the greybox: a client that
 * quietly loaded the wrong map would collide against different geometry from
 * the server and produce corrections nobody could explain. Failing loudly at
 * the handshake is far cheaper than that.
 */
export function mapById(id: number): GameMap {
  const entry = BY_ID.get(id);
  if (entry === undefined) throw new Error(`unknown map id ${id}`);
  return entry.map;
}

export function mapWorldById(id: number): CollisionWorld {
  const entry = BY_ID.get(id);
  if (entry === undefined) throw new Error(`unknown map id ${id}`);
  return entry.world;
}

export function mapByName(name: string): GameMap {
  const entry = BY_NAME.get(name);
  if (entry === undefined) {
    throw new Error(`unknown map "${name}" — have ${[...BY_NAME.keys()].join(", ")}`);
  }
  return entry.map;
}

/** Undefined rather than a throw: this one takes user input. */
export function tryMapByName(name: string): GameMap | undefined {
  return BY_NAME.get(name)?.map;
}
