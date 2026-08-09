/**
 * The bridge between ECS storage and the sim's `CharacterState` struct.
 *
 * Why the sim doesn't just read the component arrays directly: prediction has to
 * snapshot a character, replay N commands over it, and compare — and the feel
 * lab and the unit tests have to call the movement step with no ECS world at
 * all. A struct makes those free. The component arrays stay the storage of
 * record; this file is the only place that copies between the two, so there is
 * still exactly one definition of what a character's state *is*.
 */

import type { CharacterState } from "../sim/movement.ts";
import { MoveState, Position, Rotation, Velocity } from "./components.ts";
import type { GameWorld } from "./world.ts";

export function readCharacter(eid: number, out: CharacterState): CharacterState {
  out.x = Position.x[eid]!;
  out.y = Position.y[eid]!;
  out.z = Position.z[eid]!;
  out.vx = Velocity.x[eid]!;
  out.vy = Velocity.y[eid]!;
  out.vz = Velocity.z[eid]!;
  out.yaw = Rotation.yaw[eid]!;
  out.pitch = Rotation.pitch[eid]!;
  out.flags = MoveState.flags[eid]!;
  out.coyoteTicks = MoveState.coyoteTicks[eid]!;
  return out;
}

export function writeCharacter(world: GameWorld, eid: number, src: CharacterState): void {
  Position.x[eid] = src.x;
  Position.y[eid] = src.y;
  Position.z[eid] = src.z;
  Velocity.x[eid] = src.vx;
  Velocity.y[eid] = src.vy;
  Velocity.z[eid] = src.vz;
  Rotation.yaw[eid] = src.yaw;
  Rotation.pitch[eid] = src.pitch;
  MoveState.flags[eid] = src.flags;
  MoveState.coyoteTicks[eid] = src.coyoteTicks;
  MoveState.lastGroundTick[eid] = world.tick;
}
