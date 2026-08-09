import { createWorld, type IWorld } from "bitecs";
import { MAX_ENTITIES } from "../sim/constants.ts";

/**
 * The game world. `tick` on the world is the one clock sim systems read; there
 * is no wall-clock time inside the sim.
 */
export interface GameWorld extends IWorld {
  tick: number;
  /** Deterministic seed issued by the meta service for this raid. */
  seed: number;
}

export function createGameWorld(seed = 1): GameWorld {
  const world = createWorld({ tick: 0, seed }, MAX_ENTITIES) as GameWorld;
  return world;
}
