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

import { ACCENT, RAMP, hexToRgb } from "@steel/shared";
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
      // Along: flat, easing out at BOTH ends.
      //
      // The far end has always eased into the impact. The MUZZLE end did not,
      // and that is where the beam was giving itself away: alpha 1 at u=0 means
      // the column begins as a hard-edged rectangle, and for the shooter that
      // rectangle is 60 cm from the eye and nearly edge-on, so what you see is
      // not a beam starting but a plate starting. `beamMuzzleMetres` covers the
      // same seam from the other side.
      const tail = clamp01((1 - u - 0.5 / BEAM_W) / 0.1);
      // Measured from the first texel's CENTRE, not from u=0, which no texel
      // ever reaches: `(x+0.5)/W` starts at 0.008, and a ramp anchored at zero
      // therefore leaves the muzzle column at 11% alpha — an 11% hard-edged
      // rectangle is still a hard-edged rectangle. Same correction the spark's
      // tail needs, and `nothing has a hard edge` is what catches it.
      const head = clamp01((u - 0.5 / BEAM_W) / 0.07);
      const alpha = Math.max(0, width * tail * head);

      // Colour: hot at the muzzle AND hot along the centre line.
      //
      // The muzzle ramp alone left the beam a uniform amber wedge past the
      // first third — legible as light, not legible as something lethal. A
      // white-hot filament inside an amber sheath is what an arc actually looks
      // like, and it costs nothing: it is the same two palette stops the tracer
      // interpolates between, so no new colour enters the frame, and near-white
      // fails the budget metric's saturation test outright.
      const atMuzzle = Math.max(0, 1 - u / 0.33);
      const atCentre = across * across * across;
      const hot = Math.min(1, atMuzzle + atCentre * 0.85);
      const o = (y * BEAM_W + x) * 4;
      for (let c = 0; c < 3; c++) {
        data[o + c] = Math.round((body[c]! + (core[c]! - body[c]!) * hot) * 255);
      }
      data[o + 3] = Math.round(alpha * 255);
    }
  }
  return makeTexture(data, BEAM_W, BEAM_H);
}

const ARC_W = 48;
const ARC_H = 12;

/**
 * One electrical arc: a filament that wanders, thins to nothing at both ends,
 * and is white-hot in the middle.
 *
 * Deliberately NOT a straight streak — that is what `makeSparkTexture` already
 * is, and a straight arc reads as a spark that has been stretched. The wander
 * is deterministic noise on the centre line, which is enough at the sizes these
 * are drawn (a 50 cm filament at 640×360 is a handful of pixels across) and is
 * the difference between "current" and "debris".
 */
export function makeArcTexture(): DataTexture {
  const data = new Uint8Array(ARC_W * ARC_H * 4);
  const core = hexToRgb(ACCENT.muzzleCore);
  const body = hexToRgb(ACCENT.tracer);
  for (let x = 0; x < ARC_W; x++) {
    const u = (x + 0.5) / ARC_W;
    // Where the filament's centre sits on this column, in rows. Two octaves so
    // it kinks rather than undulating.
    const wander =
      (noise(x, 0, 0x2ad1) - 0.5) * 2.4 + (noise(x >> 2, 0, 0x77b3) - 0.5) * 3.4;
    const centre = (ARC_H - 1) / 2 + wander;
    // Both ends reach zero. An additive quad that does not is a rectangle.
    const along = Math.sin(Math.PI * u);
    for (let y = 0; y < ARC_H; y++) {
      const d = Math.abs(y - centre) / 1.6;
      const across = clamp01(1 - d * d);
      const alpha = clamp01(along * along * across);
      // The filament's own core is white; its halo takes the tracer stop.
      const hot = clamp01(across * across);
      const o = (y * ARC_W + x) * 4;
      for (let c = 0; c < 3; c++) {
        data[o + c] = Math.round((body[c]! + (core[c]! - body[c]!) * hot) * 255);
      }
      data[o + 3] = Math.round(alpha * 255);
    }
  }
  return makeTexture(data, ARC_W, ARC_H);
}

const SCORCH_SIZE = 48;

/**
 * What a beam leaves behind: a burn, not a bullet hole.
 *
 * The complaint this answers is exact — "objects it hits get bulletholes
 * instead of looking like they were charred". A chip is a bright fractured rim
 * around a dark hole, because a bullet REMOVES material and the fresh edge
 * catches the light. A burn is the opposite shape: a black core that eats light,
 * a ring of ash that is darker than the wall, and a thin ember edge where the
 * heat has not finished. So this texture is mostly opaque BLACK, which is a
 * thing the impact meshes could not previously draw at all — `makeChipTexture`
 * has no pixel darker than the surface it lands on.
 *
 * It is still luminance. art-direction §4 lists the five places colour is
 * allowed to be, and "a scorch mark" is not one of them; the ember ring is
 * near-white, which is bright without being a hue and costs nothing against a
 * budget metric that tests saturation first.
 */
export function makeScorchTexture(): DataTexture {
  const data = new Uint8Array(SCORCH_SIZE * SCORCH_SIZE * 4);
  for (let y = 0; y < SCORCH_SIZE; y++) {
    for (let x = 0; x < SCORCH_SIZE; x++) {
      const dx = (x + 0.5) / SCORCH_SIZE - 0.5;
      const dy = (y + 0.5) / SCORCH_SIZE - 0.5;
      // ×2.2 for the same reason `makeChipTexture` uses it: leave a margin of
      // empty texels so the shape can actually terminate inside the image.
      const rBase = Math.sqrt(dx * dx + dy * dy) * 2.2;
      const r = rBase * (0.78 + noise(x >> 1, y >> 1, 0x40f1) * 0.44);

      let value = 0;
      let alpha = 0;
      if (r < 1) {
        // The char: opaque and black across most of the disc, thinning outward.
        const char = clamp01(1 - r * r * 0.85);
        // The ember rim: a narrow hot ring right at the boundary of the burn.
        const ember = Math.exp(-((r - 0.82) * (r - 0.82)) / 0.006);
        alpha = clamp01(char * 0.92 + ember);
        value = clamp01(ember * 1.1);
        // Grain, so the edge of the burn is ragged rather than a printed circle.
        alpha *= 0.7 + noise(x, y, 0xc3) * 0.3;
        alpha *= clamp01((1 - r) * 4) * clamp01((1 - rBase) * 4);
      }

      const o = (y * SCORCH_SIZE + x) * 4;
      const val = Math.round(clamp01(value) * 255);
      data[o] = val;
      data[o + 1] = val;
      data[o + 2] = val;
      data[o + 3] = Math.round(clamp01(alpha) * 255);
    }
  }
  return makeTexture(data, SCORCH_SIZE, SCORCH_SIZE);
}

const RING_SIZE = 64;

/**
 * An expanding ring — a shockwave, and a charge closing in.
 *
 * NOT CURRENTLY DRAWN. Both meshes that used it refused to rasterise (§28.5)
 * and were removed rather than shipped invisible. Kept because the texture is
 * right and the effect is worth having the day somebody works out why: a
 * shockwave is the only part of an explosion that says how BIG it was.
 *
 * One texture for two effects that are the same shape run in opposite
 * directions: an explosion's front widens and thins, and an amp's intake
 * narrows and brightens. Both want a thin bright annulus with nothing inside it
 * and nothing outside it, which is a thing neither the puff (solid) nor the
 * chip (rimmed but opaque in the middle) can draw.
 *
 * Deliberately blank in the CENTRE. A shockwave with a filled middle is a
 * flash, and the frame already has a flash — the ring's whole job is to give
 * the eye an edge to track outward, which is what makes an explosion read as
 * having a size rather than as a bright moment.
 *
 * LUMINANCE, like everything else in this file. It used to be built out of the
 * muzzle ramp, which was wrong twice over: an explosion's fireball is drawn out
 * of the burst pool and that pool is luminance, so an accent ring around a
 * luminance flash is one effect in two colour spaces — and a 6.5 m annulus at
 * close range is a large fraction of the frame, against a budget of 3%. A
 * pressure front is not fire.
 */
export function makeRingTexture(): DataTexture {
  const data = new Uint8Array(RING_SIZE * RING_SIZE * 4);
  const core = hexToRgb(RAMP.bone);
  const body = hexToRgb(RAMP.ash);
  for (let y = 0; y < RING_SIZE; y++) {
    for (let x = 0; x < RING_SIZE; x++) {
      const dx = (x + 0.5) / RING_SIZE - 0.5;
      const dy = (y + 0.5) / RING_SIZE - 0.5;
      const rBase = Math.sqrt(dx * dx + dy * dy) * 2.2;
      // The ring sits at 82% of the usable radius, leaving the margin of empty
      // texels every radial shape in this file needs — see `makeChipTexture`.
      const ring = Math.exp(-((rBase - 0.82) * (rBase - 0.82)) / 0.004);
      // Ragged, so an expanding front is a front and not a hoop.
      const grain = 0.62 + noise(x >> 1, y >> 1, 0x7f21) * 0.38;
      const alpha = clamp01(ring * grain) * clamp01((1 - rBase) * 5);
      const hot = clamp01(ring);
      const o = (y * RING_SIZE + x) * 4;
      for (let c = 0; c < 3; c++) {
        data[o + c] = Math.round((body[c]! + (core[c]! - body[c]!) * hot) * 255);
      }
      data[o + 3] = Math.round(alpha * 255);
    }
  }
  return makeTexture(data, RING_SIZE, RING_SIZE);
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
