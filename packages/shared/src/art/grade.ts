/**
 * The grade, as maths — art-direction §3.
 *
 * "Do not author the tint per-asset. The base pass is graded once." The entire
 * "black-and-white photograph developed slightly wrong" effect is the six
 * numbers below and one crossover curve.
 *
 * This file is the CPU reference for the shader in
 * `client/src/render/post/shaders.ts`. It exists so the grade can be asserted
 * rather than eyeballed: `art.test.ts` checks that it is monotonic in
 * luminance, that shadows come out cooler than highlights (which is the whole
 * claim of the split-tone), and that it does not push anything out of range.
 * The GLSL is a transliteration of `grade()` below and the test that pins them
 * to each other is the reason it is safe to tune one and trust the other.
 *
 * §11.8 of docs/architecture.md flags the split-tone itself as a PROPOSED
 * change to the brief — the brief says "cool desaturated base", and `ui.jpg`'s
 * ink measuring H=60.0° is the evidence that its highlights are warm. It is
 * still unaccepted. Both tints are live sliders, so rejecting it costs setting
 * `HIGH_TINT` to the shadow tint and nothing else.
 */

/** Cool — measured from `138165.webp`, whose mids sit at H=190–195°. */
export const SHADOW_TINT: readonly [number, number, number] = [0.82, 0.98, 1.12];

/** Warm — measured from `ui.jpg`'s ink at H=60.0°. */
export const HIGH_TINT: readonly [number, number, number] = [1.06, 1.03, 0.88];

/** Rec.709 luminance weights. The same ones `relativeLuminance` uses. */
const LUMA = [0.2126, 0.7152, 0.0722] as const;

/**
 * Luminance of a LINEAR rgb triple.
 *
 * Note the difference from `relativeLuminance` in palette.ts: that one takes
 * sRGB and linearises first, this one is already downstream of the lighting and
 * is linear. Mixing them up desaturates twice and is the sort of thing that
 * reads as "the grade is too flat".
 */
export function linearLuma(r: number, g: number, b: number): number {
  return LUMA[0] * r + LUMA[1] * g + LUMA[2] * b;
}

/**
 * The crossover. §3's `smoothstep(0, 1, pow(luma, 1/2.2))`.
 *
 * The `pow` is doing real work: without it the crossover happens in linear
 * space, where almost the entire visible range is compressed into the bottom
 * of the curve, and the warm highlight tint would only ever appear on specular
 * hits. Perceptual space puts the crossover where the eye thinks the midpoint is.
 */
export function gradeMix(luma: number): number {
  const t = Math.max(0, Math.min(1, luma)) ** (1 / 2.2);
  return t * t * (3 - 2 * t);
}

/**
 * Grade one linear rgb triple.
 *
 * Note that the input's chroma is DISCARDED — the output is a function of
 * `luma` alone. art-direction §3: "albedo is thrown away here. Author flat
 * mid-grey albedos and put the budget in normal and roughness ... A texture
 * artist who spends a week on albedo variation has wasted a week." This line is
 * where that becomes true, and it is why the accent layer has to bypass the
 * grade entirely rather than being tinted brightly and hoping.
 */
export function grade(
  r: number,
  g: number,
  b: number,
  shadowTint: readonly [number, number, number] = SHADOW_TINT,
  highTint: readonly [number, number, number] = HIGH_TINT,
): [number, number, number] {
  const luma = linearLuma(r, g, b);
  const t = gradeMix(luma);
  return [
    luma * (shadowTint[0] + (highTint[0] - shadowTint[0]) * t),
    luma * (shadowTint[1] + (highTint[1] - shadowTint[1]) * t),
    luma * (shadowTint[2] + (highTint[2] - shadowTint[2]) * t),
  ];
}
