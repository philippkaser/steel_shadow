/**
 * World pickups: ammunition and health packs.
 *
 * Modelled on the dev room's shooting dummies, deliberately. A target is a
 * replicated entity with a `Health` of zero-or-not and a respawn timer, and the
 * client already renders "this thing is spent" from that — a pickup is the same
 * shape, so it reuses the same replication path and costs no new protocol
 * beyond two `ARCHETYPE` values.
 *
 * `Health` carries availability: 1 is on the floor, 0 is taken. That is a
 * slightly odd use of the field and it is the right trade — the alternative is
 * a new per-entity replicated byte for a boolean, on a snapshot budget where
 * velocity was cut for costing 30%.
 *
 * ── Everything here is server-side ──────────────────────────────────────────
 *
 * A pickup is NOT predicted. The client cannot know whether the other player
 * reached it first, and a client that granted itself 60 rounds and had them
 * removed would be a correction on the tick a player is looking at the ammo
 * counter. This is the same call the hitmarker makes: the flash is immediate,
 * the confirmation waits.
 */

import {
  ARCHETYPE,
  type CharacterState,
  type GameMap,
  type MapPickup,
  PICKUP,
  withinPickupRange,
} from "@steel/shared";

export interface PickupRuntime {
  eid: number;
  def: MapPickup;
  /** Tick it comes back, or 0 while it is available. */
  respawnAt: number;
}

/** What a player's step should be credited with after touching pickups. */
export interface PickupGrant {
  ammoRounds: number;
  packs: number;
}

/**
 * Try to take every available pickup the player is standing on.
 *
 * Returns what to credit. Nothing is applied here: the caller owns the weapon
 * state and the character state, and reaching into either from a second place
 * is how two systems end up disagreeing about how much ammo somebody has.
 *
 * A pickup is only consumed if it will actually do something — walking over
 * ammunition with a full reserve leaves it on the floor for a teammate, and
 * walking over a health pack while carrying the maximum does the same. This is
 * the one rule here worth stating out loud, because the alternative silently
 * destroys resources and reads as a bug the first time it happens in a fight.
 */
export function takePickups(
  pickups: readonly PickupRuntime[],
  state: CharacterState,
  ammoReserve: number,
  ammoReserveMax: number,
  tick: number,
  out: PickupGrant,
): PickupGrant {
  out.ammoRounds = 0;
  out.packs = 0;

  for (const p of pickups) {
    if (p.respawnAt !== 0) continue;
    if (!withinPickupRange(state, p.def.x, p.def.y, p.def.z)) continue;

    if (p.def.kind === "ammo") {
      const room = ammoReserveMax - (ammoReserve + out.ammoRounds);
      if (room <= 0) continue;
      out.ammoRounds += Math.min(PICKUP.ammoRounds, room);
    } else {
      if (state.healthPacks + out.packs >= PICKUP.maxPacks) continue;
      out.packs += PICKUP.packsPerPickup;
    }
    p.respawnAt = tick + PICKUP.respawnTicks;
  }
  return out;
}

/** Bring back anything whose timer has come due. */
export function stepPickups(pickups: readonly PickupRuntime[], tick: number): void {
  for (const p of pickups) {
    if (p.respawnAt !== 0 && tick >= p.respawnAt) p.respawnAt = 0;
  }
}

export function pickupArchetype(def: MapPickup): number {
  return def.kind === "ammo" ? ARCHETYPE.AmmoPickup : ARCHETYPE.HealthPickup;
}

export function pickupsOf(map: GameMap): readonly MapPickup[] {
  return map.pickups ?? [];
}
