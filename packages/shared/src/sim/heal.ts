/**
 * The health-pack channel — one implementation, run by prediction and by
 * authority.
 *
 * CLAUDE.md: "Any gameplay rule implemented twice will diverge. Movement, fire
 * timing, spray evaluation, damage, and ray-vs-hitbox live in `shared/sim/` and
 * have exactly one implementation, called by both prediction and authority."
 * A one-second channel that decides whether you are alive is that kind of rule.
 *
 * ── What each side owns ─────────────────────────────────────────────────────
 *
 * The client predicts the CHANNEL: pressing `Q` with a pack in hand starts it,
 * `STATE.Healing` goes up, the viewmodel animates, and the pack count drops —
 * all on the frame the key went down, because every input to that decision is
 * already in the command stream and the local block.
 *
 * The client does NOT predict the HEALTH. `applyHealIfComplete` is called by
 * the server alone. This is the same split as a hitscan round: the client draws
 * the tracer immediately and waits for `HIT_CONFIRM` to say whether it landed.
 * Health is server-owned state (`SERVER_OWNED_STATE`), and a client that
 * granted itself 45 hit points and then had them taken away would be a
 * correction on the one tick a player is looking hardest at the number.
 *
 * ── Why the pack is spent at the START ──────────────────────────────────────
 *
 * At the start, not on completion. Otherwise a player can start the channel,
 * be killed at 0.9 s, and respawn with the pack still in hand — the second was
 * never paid for. Spending it up front makes the channel a real commitment,
 * which is the only reason it is interesting.
 */

import { PICKUP, STATE } from "./constants.ts";
import type { CharacterState, Command } from "./movement.ts";
import { BUTTON } from "./constants.ts";

/**
 * Advance the heal channel by one tick.
 *
 * Called from inside `stepCharacter`, so both sides get it without either
 * having to remember to call it — the same reasoning as folding gravity into
 * the movement step rather than leaving it to the caller.
 *
 * Returns true on the tick the channel COMPLETES, which is the only tick the
 * server has anything to do.
 */
export function stepHeal(state: CharacterState, command: Command): boolean {
  const usePressed = (command.buttons & (1 << BUTTON.Use)) !== 0 ? 1 : 0;
  const rising = usePressed === 1 && state.lastUse === 0;
  state.lastUse = usePressed;

  // Death cancels the channel and does NOT refund the pack. Being interrupted
  // by dying is the risk the commitment buys.
  if ((state.flags & STATE.Downed) !== 0) {
    state.healTicks = 0;
    state.flags &= ~STATE.Healing;
    return false;
  }

  if (state.healTicks > 0) {
    state.healTicks--;
    if (state.healTicks === 0) {
      state.flags &= ~STATE.Healing;
      return true;
    }
    state.flags |= STATE.Healing;
    return false;
  }

  // Edge-triggered. A fabricated command repeats the last button state, so a
  // level trigger would start a fresh channel every tick the key was held and
  // empty the inventory in three frames.
  if (rising && state.healthPacks > 0) {
    state.healthPacks--;
    state.healTicks = PICKUP.healTicks;
    state.flags |= STATE.Healing;
    return false;
  }

  state.flags &= ~STATE.Healing;
  return false;
}

/** Whether a pickup at `(px, py, pz)` is close enough to be taken. */
export function withinPickupRange(
  state: CharacterState,
  px: number,
  py: number,
  pz: number,
): boolean {
  const dx = state.x - px;
  // Measured to the player's CHEST rather than their feet, so a pickup on a
  // crate and a pickup on the floor are equally reachable from the same
  // standing position.
  const dy = state.y + 0.9 - py;
  const dz = state.z - pz;
  return dx * dx + dy * dy + dz * dz <= PICKUP.radiusMetres * PICKUP.radiusMetres;
}
