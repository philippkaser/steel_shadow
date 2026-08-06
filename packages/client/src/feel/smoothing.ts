/**
 * The one smoothing primitive, so every transition in the game is the same
 * shape and the same kind of wrong when it is wrong.
 *
 * ── Why this is a file and not four copies of one line ──────────────────────
 *
 * `1 - Math.exp(-rate * dt)` had appeared in four places by the time anyone
 * counted, and the version it replaced — `Math.min(1, rate * dt)` — was still
 * in two others. They are not interchangeable:
 *
 *   `min(1, rate*dt)` reaches 1 on any frame longer than `1/rate`, which means
 *   "snap straight to the target". At 9/s that is any frame over 111 ms, so on
 *   a machine having a bad time the easing silently stops existing — the FOV
 *   punch vanished entirely under software rendering for exactly this reason,
 *   and it looked like the feature had never been wired up.
 *
 *   `1 - exp(-rate*dt)` removes the same FRACTION of the remaining distance per
 *   unit of time at any frame rate. It is the only form where the config number
 *   means one thing on every machine.
 *
 * Having it named once also makes the rate honest. `approachRate(8, dt)` reads
 * as "eight" and `halfLife` says what eight buys you: the value covers half the
 * remaining distance every `ln(2)/8` seconds, which is 87 ms.
 */

/**
 * Fraction of the remaining distance to cover this frame.
 *
 * Frame-rate independent. Multiply it by `(target - current)` and add.
 */
export function approachRate(perSecond: number, dt: number): number {
  if (perSecond <= 0 || dt <= 0) return 0;
  return 1 - Math.exp(-perSecond * dt);
}

/** Move `current` toward `target`. The whole of the easing, in one call. */
export function approach(current: number, target: number, perSecond: number, dt: number): number {
  return current + (target - current) * approachRate(perSecond, dt);
}

/**
 * Seconds to cover half the remaining distance at a given rate.
 *
 * Exists so a rate can be sanity-checked against something a person can feel.
 * A stance change wants a half-life around 60–120 ms; anything under 20 ms is
 * a snap wearing a spring's clothing, and anything over 400 ms reads as the
 * gun being on a different clock from the player.
 */
export function halfLifeSeconds(perSecond: number): number {
  return perSecond <= 0 ? Number.POSITIVE_INFINITY : Math.LN2 / perSecond;
}
