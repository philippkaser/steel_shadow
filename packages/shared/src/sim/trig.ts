/**
 * Deterministic sine and cosine.
 *
 * WHY THIS FILE EXISTS: client prediction and server authority must produce
 * bit-identical results from identical inputs, and they run on *different JS
 * engines* — JavaScriptCore in Bun on the server, V8 / SpiderMonkey / JSC in
 * whichever browser the player is using. IEEE-754 guarantees `+ - * / sqrt` are
 * exactly reproducible. It guarantees nothing about `Math.sin` / `Math.cos`,
 * which are library routines and differ in the last ulp between engines.
 *
 * A last-ulp difference in the yaw→direction conversion is a per-tick position
 * divergence, which is a reconciliation correction every tick, which is jitter
 * that would take a week to trace back to `Math.cos`. So: our own polynomial,
 * built from arithmetic only, evaluated in a fixed order.
 *
 * Accuracy vs the true sine is ~1e-11 over the reduced range, which is many
 * orders of magnitude below the 7.81mm position quantisation on the wire.
 * Accuracy is not the point; agreement is.
 */

const PI = 3.141592653589793;
const TWO_PI = 6.283185307179586;
const HALF_PI = 1.5707963267948966;
const INV_TWO_PI = 0.15915494309189535;

// fdlibm __kernel_sin coefficients. Only + and * are used to evaluate them, and
// always in this association order, so every engine produces the same bits.
const S1 = -1.66666666666666324348e-1;
const S2 = 8.33333333332248946124e-3;
const S3 = -1.98412698298579493134e-4;
const S4 = 2.75573137070700676789e-6;
const S5 = -2.50507602534068634195e-8;
const S6 = 1.58969099521155010221e-10;

/** Deterministic sin. Argument in radians, any magnitude. */
export function dsin(x: number): number {
  // Range-reduce to [-PI, PI]. Math.floor is exact and therefore safe.
  let y = x - TWO_PI * Math.floor(x * INV_TWO_PI + 0.5);
  // Fold to [-PI/2, PI/2], where the polynomial is accurate.
  if (y > HALF_PI) y = PI - y;
  else if (y < -HALF_PI) y = -PI - y;

  const z = y * y;
  const r = S2 + z * (S3 + z * (S4 + z * (S5 + z * S6)));
  return y + y * z * (S1 + z * r);
}

/** Deterministic cos. Argument in radians, any magnitude. */
export function dcos(x: number): number {
  return dsin(x + HALF_PI);
}
