/**
 * The look store: every post-stack number, in one mutable object.
 *
 * The sibling of `feel/config.ts`, and it exists for the same reason. CLAUDE.md:
 * "Every gun-feel constant is a `leva`-exposed value in the feel lab. **Never
 * hardcode a feel number.**" The grade, the AO radius, the bloom strength and
 * the dither amount are feel numbers in exactly the sense that matters — they
 * are judged by eye, they will be argued about, and the argument is unwinnable
 * if changing one means editing a shader.
 *
 * The rule about disguised constants applies here with force: "a multiplier
 * bolted onto a config value to make its units work is a hardcoded feel number
 * wearing a disguise. Give the config number honest units instead." So the
 * units below are the units the shader uses. AO radius is in METRES of world
 * space, not a normalised fudge. Chromatic aberration is in INTERNAL PIXELS of
 * displacement at the frame edge, not a scale factor. Grain is in output
 * luminance. If a number here needed a magic multiplier in the shader to mean
 * anything, it is the wrong number.
 *
 * ── Why this is not in `render/` ────────────────────────────────────────────
 *
 * Same split as `feel/`: this is data, the renderer is the thing that reads it.
 * Nothing in here imports three, so the boundary check keeps it honest and the
 * feel lab can write it without dragging the engine into the UI layer.
 *
 * ── What is NOT signed off ──────────────────────────────────────────────────
 *
 * The defaults for the grade come from the measured references (art-direction
 * §3). The defaults for everything else are a starting point and nothing more,
 * because art-direction §11 asks for "one image that would be accepted as the
 * target frame" and there isn't one. This file is built so that answering that
 * question is a slider session rather than a rewrite. See README's M2 section.
 */

import { HIGH_TINT, SHADOW_TINT } from "@steel/shared";

/**
 * Internal resolution, as an integer divisor of the output.
 *
 * art-direction §7 is emphatic and it is arithmetic, not taste: "Internal
 * resolution must stay an **integer divisor** of the output. 640×360 is exact
 * for 720p/1080p/1440p/4K; 853×480 and 426×240 are not." A non-integer scale
 * resamples on upscale and shimmers, which is the one artefact this whole
 * pipeline exists to avoid.
 *
 * Storing the DIVISOR rather than a target width is what makes that
 * unbreakable. A width can be set to 853; a divisor cannot. At 1440p, 4 gives
 * exactly the 640×360 the document anchors on.
 */
export const RESOLUTION_DIVISORS = [1, 2, 3, 4, 5, 6, 8] as const;
export type ResolutionDivisor = (typeof RESOLUTION_DIVISORS)[number];

export interface GradeLook {
  /** Cool shadow tint, RGB multipliers. art-direction §3, measured. */
  shadowTint: [number, number, number];
  /** Warm highlight tint, RGB multipliers. art-direction §3, measured. */
  highTint: [number, number, number];
  /**
   * Linear exposure applied BEFORE the grade.
   *
   * Before, not after, because the grade's crossover is a function of luminance
   * — exposing after it would move the image's brightness without moving where
   * the split-tone changes over, and the warm highlights would drift off the
   * highlights.
   */
  exposure: number;
  /**
   * Black point, in linear luminance. Everything below is crushed to zero.
   *
   * art-direction §2: the references are crushed exactly this way, 70% of the
   * trailer is below V=0.10. The warning attached to it is the important half —
   * "If you find yourself lifting the black point so a player can see into a
   * corner, you have broken the look; put a motivated light there instead."
   */
  blackPoint: number;
  /** How much of the original chroma survives. 0 is the reference look. */
  chromaRetain: number;
}

export interface AoLook {
  enabled: boolean;
  /** Sample radius in METRES of world space. */
  radiusMetres: number;
  /** Strength of the darkening, 0..1. */
  intensity: number;
  /** Sample count. Spatial only — there is no temporal accumulation to hide behind. */
  samples: number;
  /** Contrast curve on the occlusion term. */
  power: number;
  /** Depth bias in metres, against self-occlusion on grazing surfaces. */
  biasMetres: number;
}

export interface BloomLook {
  enabled: boolean;
  /**
   * Luminance above which a pixel blooms.
   *
   * Note this only ever sees the ACCENT target — the brief says "bloom reads
   * only from the colour target's emissive channel", and the pipeline enforces
   * that by never handing it the base pass at all. A bright grey wall cannot
   * bloom, which is what stops the whole frame from glowing.
   */
  threshold: number;
  strength: number;
  /** Blur radius in internal pixels. */
  radiusPixels: number;
}

export interface FilmLook {
  /**
   * Ordered-dither amplitude, in units of the output's quantisation step.
   *
   * 1.0 means the dither spans exactly one 8-bit step, which is the amount that
   * removes banding without being visible as a pattern. Above ~2 it reads as
   * texture, which art-direction §2 actively wants at the dark end: "after
   * dither and grain they are the same colour" is the mechanism that makes the
   * bottom of the ramp inseparable on purpose.
   */
  ditherSteps: number;
  /** Grain amplitude in output luminance, 0..1. */
  grainAmount: number;
  /** Grain resample rate, Hz. Zero is static grain, which is a still-frame look. */
  grainHz: number;
  /** Vignette strength, 0..1. */
  vignette: number;
}

export interface HazeLook {
  /**
   * art-direction §6: "Haze is mandatory, not decoration. Every reference uses
   * volumetric depth to separate planes. With no colour and a compressed dark
   * end, atmospheric perspective is the primary depth cue. Budget for it as a
   * feature, not a polish item."
   */
  enabled: boolean;
  /** Metres at which haze starts. */
  nearMetres: number;
  /** Metres at which haze is at full strength. */
  farMetres: number;
  /** Maximum haze contribution, 0..1 — below 1 so distance never goes pure flat. */
  maxDensity: number;
}

/**
 * The greybox lighting rig — art-direction §6.
 *
 * §6's rules are unusually specific and they are all about SEPARATION rather
 * than about illumination:
 *
 *   "Rim light is the separation mechanism, not fill. Hard, narrow,
 *    high-contrast. It is what makes a `pitch`-value figure legible against a
 *    `slate` wall when the two are 1.12:1 apart."
 *
 * So `ambient` is deliberately tiny and the rims are deliberately strong. A rig
 * tuned the usual way — lift the ambient until you can see — produces a frame
 * where every figure is the same value as the wall behind it, which §2 proves
 * is unreadable no matter how bright it gets. If something is invisible, the
 * fix is a rim or a motivated source, never the ambient.
 *
 * "Few lights, all motivated. The press kit runs three practical sources for
 * the whole shot." Three is what this is: a key and two rims.
 *
 * Colour is not exposed. The grade discards chroma (§3), so a coloured light
 * would be a control that does nothing — which is worse than no control.
 */
export interface LightsLook {
  /** Hemisphere fill. Small on purpose — see above. */
  ambient: number;
  /** The motivated key. */
  key: number;
  /** Key direction, degrees. Azimuth is around Y, elevation above horizon. */
  keyAzimuth: number;
  keyElevation: number;
  /** The separation rims, opposing the key. */
  rim: number;
  rimAzimuth: number;
  rimElevation: number;
  backRim: number;
}

export interface BudgetLook {
  /**
   * The live colour-budget readout (art-direction §5).
   *
   * Off by default and NOT free: it reads the composited frame back from the
   * GPU, which stalls the pipeline. `everyFrames` is what keeps that affordable
   * — at 30 it costs one stall every half second, which is invisible in a dev
   * session and would not be acceptable in a shipping frame.
   */
  enabled: boolean;
  everyFrames: number;
}

export interface LookStore {
  resolutionDivisor: ResolutionDivisor;
  /**
   * Snap the low-res target to the pixel grid.
   *
   * art-direction §7 is honest that this is a smaller win than it sounds: "A
   * first-person camera spends most of its time *rotating*, and rotation
   * resamples every pixel regardless of snap. Implement it ... but do not
   * expect it to solve shimmer." It is here because it does help while walking.
   */
  pixelSnap: boolean;
  grade: GradeLook;
  lights: LightsLook;
  ao: AoLook;
  bloom: BloomLook;
  film: FilmLook;
  haze: HazeLook;
  budget: BudgetLook;
  /** Bypass the whole stack. The only honest way to judge what it is doing. */
  bypass: boolean;
}

function defaults(): LookStore {
  return {
    /**
     * 4 → 2. At the 1280×720 the frame check drives, that is 320×180 → 640×360.
     *
     * ── Why not 480p ────────────────────────────────────────────────────────
     *
     * "Up the resolution a bit, maybe 480p" is the ask, and 480p is the one
     * number the rules forbid. art-direction §7 and CLAUDE.md both say the
     * internal target must be an INTEGER DIVISOR of the output, and name the
     * exact case: "640×360 is exact for 720p/1080p/1440p/4K; 853×480 and
     * 426×240 are not." A non-divisor means the NEAREST upscale samples some
     * output pixels from one source texel and their neighbours from two, so
     * the pixel grid beats against itself and crawls under any camera motion —
     * on a look whose whole premise is that pixels stay pixels.
     *
     * 640×360 is the legal step and it is a real one: four times the pixels,
     * and it is the resolution art-direction anchors its own numbers on. If
     * 480p specifically is wanted, the honest way there is to change the OUTPUT
     * to something 480 divides into (960×540 at divisor 2 is 480×270), not to
     * break the divisor rule.
     */
    resolutionDivisor: 2,
    pixelSnap: true,
    grade: {
      shadowTint: [...SHADOW_TINT] as [number, number, number],
      highTint: [...HIGH_TINT] as [number, number, number],
      exposure: 1,
      blackPoint: 0.025,
      chromaRetain: 0,
    },
    lights: {
      ambient: 0.05,
      key: 1.2,
      keyAzimuth: 34,
      keyElevation: 52,
      rim: 3.2,
      rimAzimuth: 205,
      rimElevation: 8,
      backRim: 1.3,
    },
    ao: {
      enabled: true,
      radiusMetres: 0.75,
      intensity: 0.72,
      samples: 8,
      power: 1.35,
      biasMetres: 0.02,
    },
    bloom: {
      enabled: true,
      threshold: 0.35,
      strength: 0.85,
      radiusPixels: 2.5,
    },
    film: {
      ditherSteps: 1.1,
      grainAmount: 0.022,
      grainHz: 12,
      vignette: 0.28,
    },
    haze: {
      enabled: true,
      nearMetres: 8,
      farMetres: 70,
      maxDensity: 0.72,
    },
    budget: {
      enabled: false,
      everyFrames: 30,
    },
    bypass: false,
  };
}

/**
 * The live store. Mutated in place — never replaced — so the pipeline reads the
 * current values every frame without a subscription, exactly as `feel` does.
 */
export const look: LookStore = defaults();

/** Reset to the measured defaults. The lab's "revert" button. */
export function resetLook(): void {
  const d = defaults();
  look.resolutionDivisor = d.resolutionDivisor;
  look.pixelSnap = d.pixelSnap;
  look.bypass = d.bypass;
  Object.assign(look.grade, d.grade);
  Object.assign(look.ao, d.ao);
  Object.assign(look.bloom, d.bloom);
  Object.assign(look.film, d.film);
  Object.assign(look.haze, d.haze);
  Object.assign(look.budget, d.budget);
}

/**
 * Serialise the current look, for pasting back into this file's defaults.
 *
 * The same bridge `exportFeelJson` provides for the weapon: the numbers a
 * session produces have to end up somewhere other than in someone's notes.
 */
export function exportLookJson(): string {
  return JSON.stringify(
    {
      resolutionDivisor: look.resolutionDivisor,
      pixelSnap: look.pixelSnap,
      grade: look.grade,
      lights: look.lights,
      ao: look.ao,
      bloom: look.bloom,
      film: look.film,
      haze: look.haze,
    },
    null,
    2,
  );
}

/**
 * The internal render size for a given output size and divisor.
 *
 * Returns the size AND whether the division was exact, because §7's rule is
 * about exactness and a silent rounding is the failure it warns about. The
 * caller surfaces `exact: false` rather than quietly shimmering.
 */
export function internalSize(
  outWidth: number,
  outHeight: number,
  divisor: number,
): { width: number; height: number; exact: boolean } {
  const width = Math.max(1, Math.floor(outWidth / divisor));
  const height = Math.max(1, Math.floor(outHeight / divisor));
  return {
    width,
    height,
    exact: outWidth % divisor === 0 && outHeight % divisor === 0,
  };
}
