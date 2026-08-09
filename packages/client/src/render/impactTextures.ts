/**
 * Textures for the things a round does when it arrives.
 *
 * ── Why these are generated rather than authored ─────────────────────────────
 *
 * Every one of them is a radial or linear ramp a few dozen pixels across, and
 * at the internal resolution art-direction §7 settles on — 640×360 — a bullet
 * chip is about six pixels. An authored PNG would be a download, a decode, a
 * colour-space decision and a file for something that is four lines of maths,
 * and it would still be resampled to nothing. `accentTextures.ts` makes the
 * same argument for the muzzle flash.
 *
 * They are also the reason this file exists at all rather than the effects
 * being drawn with flat materials. Before this, an impact was a single
 * untextured 22 cm quad of `#E8E6E0`: a hard-edged pale SQUARE stuck on the
 * wall. It read as a placeholder because it was one.
 *
 * ── Everything here is LUMINANCE, except the blood ───────────────────────────
 *
 * art-direction §4 lists the five places colour is allowed to be, and an
 * impact is not one of them. A spark is near-white by physics anyway, which is
 * convenient: the budget metric is saturation AND value (S>0.45 ∧ V>0.45), so
 * white-hot debris is free. It is dust and rock that would be a sixth colour if
 * anyone tinted them, and nothing here does.
 *
 * Blood is the exception, and it is an explicit one — entry 2 on that list of
 * five. §4 is also blunt about what it can and cannot carry: at 1.13:1 against
 * a mid-grey wall it is "invisible in value, carried only by hue", so the spray
 * is "sold by motion", never by colour, and never as the only signal that you
 * hit someone. The hitmarker still carries that.
 */

import { ACCENT, hexToRgb } from "@steel/shared";
import { ClampToEdgeWrapping, DataTexture, LinearFilter, RGBAFormat, SRGBColorSpace } from "three";

function makeTexture(data: Uint8Array, width: number, height: number): DataTexture {
  const texture = new DataTexture(data, width, height, RGBAFormat);
  // Linear on every one of these. The pixel-art discipline in CLAUDE.md is
  // about the WORLD — the NEAREST upscale at the end of the pipeline is what
  // makes the frame read as pixel art, and it applies to these too because they
  // are drawn into the same low-res target. Point-sampling a 32-pixel ramp on
  // top of that just makes the ramp itself blocky, which is a second, smaller
  // grid fighting the real one.
  texture.minFilter = LinearFilter;
  texture.magFilter = LinearFilter;
  texture.wrapS = ClampToEdgeWrapping;
  texture.wrapT = ClampToEdgeWrapping;
  texture.colorSpace = SRGBColorSpace;
  texture.needsUpdate = true;
  return texture;
}

/**
 * Deterministic value noise, so a chip looks like damage rather than like a
 * gradient.
 *
 * `hash32` rather than `Math.random`: CLAUDE.md bans the latter in sim code and
 * the habit is worth keeping here too, for a duller reason than determinism —
 * a generated texture that differs between runs cannot be asserted, and
 * `impact-textures.test.ts` asserts the alpha actually falls to zero at the
 * edge. A texture with a hard boundary is the single most common way a decal
 * reads as a sticker.
 */
function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function noise(x: number, y: number, seed: number): number {
  const h = Math.imul((x + 1) * 0x9e3779b9 ^ (y + 1) * 0x85ebca6b ^ seed, 0x21f0aaad) >>> 0;
  return ((h ^ (h >>> 15)) >>> 0) / 4294967295;
}

const CHIP_SIZE = 32;

/**
 * The chip a round leaves in a hard surface. This is the part that PERSISTS.
 *
 * An irregular bright rim with a dark centre, which is what a fresh impact
 * crater actually looks like: the fractured edge catches light and the hole
 * does not. Drawing it the other way round — bright middle, dark edge — is what
 * makes a decal look like a splodge of paint, and it is what the old flat quad
 * was doing by having no structure at all.
 */
export function makeChipTexture(): DataTexture {
  const data = new Uint8Array(CHIP_SIZE * CHIP_SIZE * 4);
  for (let y = 0; y < CHIP_SIZE; y++) {
    for (let x = 0; x < CHIP_SIZE; x++) {
      const dx = (x + 0.5) / CHIP_SIZE - 0.5;
      const dy = (y + 0.5) / CHIP_SIZE - 0.5;
      // ×2.2, not ×2: the disc terminates at 91% of the half-width, leaving a
      // margin of empty texels all the way round. A radial shape that reaches
      // the image edge cannot fade out there — the edge MIDPOINT sits at
      // radius 0.97 while the CORNER sits at 1.41, so any window that clears
      // the midpoint has already eaten most of the circle. Cheaper to give up
      // 9% of the resolution than to fight it.
      const rBase = Math.sqrt(dx * dx + dy * dy) * 2.2;
      // Ragged outline: push the radius around by up to 18%. A perfectly round
      // decal reads as a decal.
      const r = rBase * (0.82 + noise(x >> 1, y >> 1, 0x1234) * 0.36);

      let value = 0;
      let alpha = 0;
      if (r < 1) {
        // Bright fractured rim, peaking around 60% of the radius.
        const rim = Math.exp(-((r - 0.6) * (r - 0.6)) / 0.045);
        // Dark core, deepest at the centre.
        const core = Math.exp(-(r * r) / 0.05);
        value = Math.min(1, rim * 0.95);
        alpha = Math.min(1, rim * 0.9 + core * 0.85);
        // Grain, so the rim is not a smooth ring.
        alpha *= 0.65 + noise(x, y, 0x99) * 0.35;
        // And the outer edge fades out completely — see the note on `noise`.
        //
        // Windowed on the UNRAGGED radius, not the ragged one. Raggedness
        // scales the radius DOWN by up to 18%, so a texel at the very edge of
        // the image can land at r=0.82 and keep 72% of its alpha — which is a
        // hard-edged square of decal, exactly what this line is here to
        // prevent. `nothing has a hard edge` caught it at alpha 56.
        // Both windows CLAMPED AT ZERO. A corner texel has `rBase` of 1.41, so
        // `(1 - rBase) * 4` is -1.6, and multiplying by a negative flipped the
        // alpha negative — which `Math.round` then wrote into a `Uint8Array`,
        // where it wrapped to 255. The corners of the decal came out fully
        // opaque, i.e. the exact hard-edged square this line exists to remove,
        // only brighter. Unsigned wraparound is a good reason to clamp before
        // the cast rather than after.
        alpha *= clamp01((1 - r) * 4) * clamp01((1 - rBase) * 4);
        // The core is dark, not bright: value goes to nearly nothing there
        // while alpha stays high, which is what makes it read as a hole.
        value *= Math.min(1, r * 2.2);
      }

      const o = (y * CHIP_SIZE + x) * 4;
      const v = Math.round(value * 255);
      data[o] = v;
      data[o + 1] = v;
      data[o + 2] = v;
      data[o + 3] = Math.round(alpha * 255);
    }
  }
  return makeTexture(data, CHIP_SIZE, CHIP_SIZE);
}

const PUFF_SIZE = 32;

/**
 * The dust cloud, and the burst flash — one texture, two uses.
 *
 * A soft radial falloff with a little grain. Additive it is a flash; alpha
 * blended and dim it is dust. They differ in material and lifetime, not in
 * shape, and one 4 KB upload is cheaper than two.
 */
export function makePuffTexture(): DataTexture {
  const data = new Uint8Array(PUFF_SIZE * PUFF_SIZE * 4);
  for (let y = 0; y < PUFF_SIZE; y++) {
    for (let x = 0; x < PUFF_SIZE; x++) {
      const dx = (x + 0.5) / PUFF_SIZE - 0.5;
      const dy = (y + 0.5) / PUFF_SIZE - 0.5;
      const r = Math.min(1, Math.sqrt(dx * dx + dy * dy) * 2);
      // Gaussian-ish, and squared at the tail so there is no visible disc edge.
      let alpha = (1 - r) * (1 - r);
      alpha *= 0.7 + noise(x, y, 0x5150) * 0.3;
      const o = (y * PUFF_SIZE + x) * 4;
      data[o] = 255;
      data[o + 1] = 255;
      data[o + 2] = 255;
      data[o + 3] = Math.round(Math.max(0, alpha) * 255);
    }
  }
  return makeTexture(data, PUFF_SIZE, PUFF_SIZE);
}

const BEAM_W = 64;
const BEAM_H = 8;

/**
 * The tracer beam: hot head, fading tail, soft edges along its length.
 *
 * The tracer used to be an untextured box, which meant a uniform bar of colour
 * with hard edges that appeared and vanished whole. Three problems, all fixed
 * by having a gradient at all:
 *
 *  - A round is brightest at the front. A uniform streak reads as a stick.
 *  - A hard-edged additive quad shows its silhouette. Anything additive needs
 *    to fall to zero at its own boundary or you are drawing the geometry.
 *  - With the head at u=1 the beam can be scaled along its length without the
 *    ramp stretching in a way anyone notices, which is what lets one instanced
 *    mesh draw tracers of every length.
 *
 * `u` runs tail → head. `v` is the cross-section.
 */
export function makeTracerTexture(): DataTexture {
  const data = new Uint8Array(BEAM_W * BEAM_H * 4);
  const core = hexToRgb(ACCENT.muzzleCore);
  const body = hexToRgb(ACCENT.tracer);
  for (let y = 0; y < BEAM_H; y++) {
    for (let x = 0; x < BEAM_W; x++) {
      const u = (x + 0.5) / BEAM_W;
      // Normalised so the outermost ROW is exactly 1, not 1 - 1/H.
      //
      // `(y + 0.5)/H` never reaches 0 or 1 — texel centres sit half a texel
      // inside — so the obvious form leaves the top and bottom rows at 23% of
      // full alpha, which is a visible hard edge down the whole length of every
      // tracer. Dividing by `(H-1)/2` instead puts the zero on the row that
      // actually exists.
      const v = Math.abs(y - (BEAM_H - 1) / 2) / ((BEAM_H - 1) / 2);

      // Along the length: nothing at the tail, rising steeply into the head.
      const along = u * u * u;
      // Across: soft-edged, and TIGHTER at the head so the round tapers.
      const width = 1 - v * v;
      const alpha = Math.max(0, along * width);

      // The leading 12% goes near-white — the same three-stop logic as the
      // muzzle flash, because it is the same fire. `ACCENT.tracer` is
      // documented in the palette as "interpolated core↔mid", so this is
      // putting the interpolation back where it came from rather than
      // inventing a second one.
      const hot = Math.max(0, (u - 0.88) / 0.12);
      const o = (y * BEAM_W + x) * 4;
      for (let c = 0; c < 3; c++) {
        data[o + c] = Math.round((body[c]! + (core[c]! - body[c]!) * hot) * 255);
      }
      data[o + 3] = Math.round(alpha * 255);
    }
  }
  return makeTexture(data, BEAM_W, BEAM_H);
}

/**
 * The discharge beam: a continuous column, hottest where it leaves the barrel.
 *
 * Its own texture rather than the tracer's, because the two ramps are opposite
 * and the beam was borrowing the wrong one. A tracer is a round in flight —
 * bright at the head, fading behind it, `u³`. A beam is not in flight; it is a
 * standing column, and `u³` on a standing column puts every scrap of its
 * opacity at the FAR end, which for the local player is the point on the
 * crosshair where the whole thing converges to nothing. Twenty-seven metres of
 * beam rendered as a few pixels at the far tip, which is one of the two reasons
 * the death ray could not be seen.
 *
 * So: opaque along its whole length, with the muzzle end (u=0) running hotter
 * and slightly wider in value, and the far end easing off over the last tenth
 * so the column does not end in a hard edge where it meets the wall — the
 * impact burst is what covers that seam.
 *
 * `u` runs muzzle → impact. `v` is the cross-section, and it reaches zero on
 * the outermost ROW rather than near it; see the note in `makeTracerTexture`.
 */
export function makeDischargeTexture(): DataTexture {
  const data = new Uint8Array(BEAM_W * BEAM_H * 4);
  const core = hexToRgb(ACCENT.muzzleCore);
  const body = hexToRgb(ACCENT.tracer);
  for (let y = 0; y < BEAM_H; y++) {
    for (let x = 0; x < BEAM_W; x++) {
      const u = (x + 0.5) / BEAM_W;
      const v = Math.abs(y - (BEAM_H - 1) / 2) / ((BEAM_H - 1) / 2);

      // Across: the same soft edge, taken to the fourth power so the column has
      // a definite core inside a falloff rather than being a uniform slab.
      const across = 1 - v * v;
      const width = across * across;
      // Along: flat, easing out over the last 10% into the impact.
      const tail = Math.min(1, (1 - u) / 0.1);
      const alpha = Math.max(0, width * tail);

      // Hot at the muzzle and cooling over the first third — the visual claim
      // that this end is the source. Same two palette stops the tracer uses, so
      // no new colour enters the frame.
      const hot = Math.max(0, 1 - u / 0.33);
      const o = (y * BEAM_W + x) * 4;
      for (let c = 0; c < 3; c++) {
        data[o + c] = Math.round((body[c]! + (core[c]! - body[c]!) * hot) * 255);
      }
      data[o + 3] = Math.round(alpha * 255);
    }
  }
  return makeTexture(data, BEAM_W, BEAM_H);
}

const SPARK_W = 16;
const SPARK_H = 6;

/**
 * A single piece of debris: a short streak, bright at one end.
 *
 * Stretched along its own velocity by the render layer, which is the cheap
 * version of motion blur and the thing that makes a spark read as moving fast
 * rather than as a dot that happens to be somewhere else next frame.
 */
export function makeSparkTexture(): DataTexture {
  const data = new Uint8Array(SPARK_W * SPARK_H * 4);
  for (let y = 0; y < SPARK_H; y++) {
    for (let x = 0; x < SPARK_W; x++) {
      const u = (x + 0.5) / SPARK_W;
      // Same normalisation as the beam — see the note there. At 4 rows the
      // naive form left the outer rows at 41% alpha, so every spark was drawn
      // as a hard-edged rectangle.
      const v = Math.abs(y - (SPARK_H - 1) / 2) / ((SPARK_H - 1) / 2);
      // The tail must reach zero too: `u` starts at 0.031, and `u²` at 0.001 is
      // not zero once it is multiplied by an additive white.
      const along = Math.max(0, (u - 1 / SPARK_W) / (1 - 1 / SPARK_W));
      const alpha = Math.max(0, along * along * (1 - v * v));
      const o = (y * SPARK_W + x) * 4;
      data[o] = 255;
      data[o + 1] = 255;
      data[o + 2] = 255;
      data[o + 3] = Math.round(alpha * 255);
    }
  }
  return makeTexture(data, SPARK_W, SPARK_H);
}
