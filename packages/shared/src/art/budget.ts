/**
 * The colour budget, as something that actually counts.
 *
 * art-direction §5: "Budget: accent pixels ≤ 3.0% of frame. Fail the frame above
 * 5%. This is testable and should be tested. Add a debug readout to the perf HUD
 * that counts colour-target coverage per frame, and a CI check ... The palette
 * discipline in the brief is the entire look, and 'a sixth colour is a bug' is
 * only enforceable if something is actually counting."
 *
 * This is the something. One implementation, three callers:
 *
 *   1. `client/src/render/post/budgetMeter.ts` reads back the composited frame
 *      and feeds it here for the live HUD readout.
 *   2. `shared/test/budget.test.ts` feeds it the reference images, via a
 *      fixture, and asserts it reproduces the shares in art-direction §5.
 *   3. `tools/measure_reference.py` implements the identical metric in Python
 *      for the document itself.
 *
 * (3) is the uncomfortable one: it IS the same rule implemented twice, which
 * CLAUDE.md says will diverge. It cannot be avoided — Bun has no JPEG decoder
 * and the document has to be checkable against the source images — so the
 * mitigation is that `--fixtures` exports what Python measured and the
 * TypeScript test asserts this file lands on the same number for the same
 * pixels. The two implementations are pinned to each other by a test rather
 * than by good intentions.
 */

/**
 * A pixel counts as accent if it is BOTH saturated and bright.
 *
 * Not saturation alone: a dark red pixel is not colour pop, it is a shadow with
 * a hue, and counting it would fail frames for blood pooled in the dark — which
 * art-direction §4 measures at luminance 0.021 and expects to be invisible.
 * These are the thresholds every number in §5's table was computed at; changing
 * them invalidates the table and `tools/measure_reference.py --verify` will say so.
 */
export const POP_SATURATION = 0.45;
export const POP_VALUE = 0.45;

/** ≤3% is the budget. */
export const ACCENT_BUDGET = 0.03;

/** >5% is a failed frame — the measured value of the counterexample is 7.62%. */
export const ACCENT_HARD_FAIL = 0.05;

export type BudgetVerdict = "within" | "over" | "fail";

/**
 * HSV saturation and value for one 0..255 RGB triple.
 *
 * Hue is deliberately not computed: the budget does not care WHICH colour a
 * pixel is, only that it is one. Skipping hue removes the branchy part of the
 * conversion from a loop that runs over every pixel of a readback.
 */
function saturationValue(r: number, g: number, b: number): [number, number] {
  const mx = r > g ? (r > b ? r : b) : g > b ? g : b;
  if (mx === 0) return [0, 0];
  const mn = r < g ? (r < b ? r : b) : g < b ? g : b;
  return [(mx - mn) / mx, mx / 255];
}

/**
 * The share of a frame that is accent, in 0..1.
 *
 * `rgb` is tightly packed 8-bit RGB or RGBA — a `readRenderTargetPixels` result
 * or a decoded image. `stride` is 3 or 4; anything else is a caller bug rather
 * than something to guess at, because guessing wrong silently halves the
 * measurement and the budget would read as passing.
 */
export function accentShare(rgb: Uint8Array | Uint8ClampedArray, stride: 3 | 4 = 4): number {
  if (stride !== 3 && stride !== 4) throw new Error(`accentShare: stride must be 3 or 4`);
  const n = Math.floor(rgb.length / stride);
  if (n === 0) return 0;
  let pop = 0;
  for (let i = 0; i < n; i++) {
    const o = i * stride;
    const [s, v] = saturationValue(rgb[o]!, rgb[o + 1]!, rgb[o + 2]!);
    if (s > POP_SATURATION && v > POP_VALUE) pop++;
  }
  return pop / n;
}

/**
 * Where a measured share sits against the budget.
 *
 * Three states rather than a boolean because §5 specifies two thresholds, and
 * the gap between them is the useful part: "over" is a frame to look at, "fail"
 * is a frame that is not this game. The HUD colours the readout from this.
 */
export function budgetVerdict(share: number): BudgetVerdict {
  if (share > ACCENT_HARD_FAIL) return "fail";
  if (share > ACCENT_BUDGET) return "over";
  return "within";
}
