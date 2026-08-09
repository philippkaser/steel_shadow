/**
 * Named queries, defined once.
 *
 * bitECS queries cache their result arrays, so defining a query inline in a
 * system re-creates that cache every call. Every query the game runs is here.
 */

import { defineQuery } from "bitecs";
import {
  DroneTag,
  Health,
  MoveState,
  NetworkId,
  PlayerTag,
  Position,
  Predicted,
  Replicated,
  RenderRef,
  Rotation,
  Velocity,
} from "./components.ts";

/** Everything that moves under the character step. */
export const characterQuery = defineQuery([Position, Rotation, Velocity, MoveState]);

/** Everything that goes on the wire. */
export const replicatedQuery = defineQuery([Position, NetworkId, Replicated]);

export const playerQuery = defineQuery([PlayerTag, Position, Health]);

export const droneQuery = defineQuery([DroneTag, Position, Health]);

/** Client: entities with a scene-graph object to mutate in the frame. */
export const renderableQuery = defineQuery([Position, Rotation, RenderRef]);

/** Client: the local player. Exactly one. */
export const predictedQuery = defineQuery([Predicted, Position, Rotation, Velocity, MoveState]);
