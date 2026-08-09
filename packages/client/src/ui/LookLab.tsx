/**
 * The look lab — the feel lab's sibling, for the post stack.
 *
 * CLAUDE.md: "Every gun-feel constant is a `leva`-exposed value in the feel
 * lab. **Never hardcode a feel number.**" The grade, the AO radius, the bloom
 * strength and the dither amount are feel numbers in the sense that matters:
 * they are judged by eye and they will be argued about. Every one of them is
 * here, and every one writes into `feel/look.ts`, which the pipeline reads on
 * the next frame — no reload, no rebuild.
 *
 * It shares a panel with the feel lab because leva merges `useControls` across
 * components into one store, and because "how the gun feels" and "how the frame
 * looks" get judged in the same sitting.
 *
 * ── Nothing here is authoritative ───────────────────────────────────────────
 *
 * The feel lab has to POST its sim numbers to the server, because rate of fire
 * and cone are authoritative and a client that changes them alone is measuring
 * its own desync. Nothing in this file has that problem: the post stack is a
 * view, the server has no opinion about any of it, and the worst case for a
 * bad slider is an ugly frame. That asymmetry is why there is no probe here and
 * no disabled group.
 *
 * ── The one control that is not a slider ────────────────────────────────────
 *
 * `resolutionDivisor` is a SELECT over whole numbers, and that is deliberate.
 * art-direction §7: "Internal resolution must stay an integer divisor of the
 * output ... Put the internal resolution behind a `leva` control that only
 * offers integer divisors." A slider would let someone land on 3.5 and get a
 * resampled, shimmering frame — the one artefact this pipeline exists to avoid.
 * The type system says the same thing (`ResolutionDivisor`), but the control is
 * what stops it happening at 2am.
 */

import { button, folder, useControls } from "leva";
import {
  RESOLUTION_DIVISORS,
  type ResolutionDivisor,
  exportLookJson,
  look,
  resetLook,
} from "../feel/look.ts";

/** See the note in FeelLab.tsx — leva fires onChange on mount too, harmlessly. */
function slider(
  value: number,
  min: number,
  max: number,
  step: number,
  onChange: (v: number) => void,
) {
  return { value, min, max, step, onChange };
}

export function LookLab() {
  useControls({
    "look — pipeline": folder(
      {
        bypass: {
          value: look.bypass,
          onChange: (v: boolean) => {
            look.bypass = v;
          },
        },
        resolutionDivisor: {
          value: look.resolutionDivisor,
          options: [...RESOLUTION_DIVISORS],
          onChange: (v: ResolutionDivisor) => {
            look.resolutionDivisor = v;
          },
        },
      },
      { collapsed: false },
    ),

    /**
     * The six numbers art-direction §3 says the whole "developed slightly
     * wrong" effect is, plus the two that decide how far it is pushed.
     *
     * The tints default to the MEASURED values and the split-tone itself is
     * still an unaccepted proposal (architecture §11.8) — so rejecting it is
     * dragging `highTint` onto `shadowTint`, not a code change.
     */
    "look — grade": folder(
      {
        exposure: slider(look.grade.exposure, 0, 3, 0.01, (v) => {
          look.grade.exposure = v;
        }),
        blackPoint: slider(look.grade.blackPoint, 0, 0.15, 0.001, (v) => {
          look.grade.blackPoint = v;
        }),
        chromaRetain: slider(look.grade.chromaRetain, 0, 1, 0.01, (v) => {
          look.grade.chromaRetain = v;
        }),
        shadowR: slider(look.grade.shadowTint[0], 0.5, 1.5, 0.01, (v) => {
          look.grade.shadowTint[0] = v;
        }),
        shadowG: slider(look.grade.shadowTint[1], 0.5, 1.5, 0.01, (v) => {
          look.grade.shadowTint[1] = v;
        }),
        shadowB: slider(look.grade.shadowTint[2], 0.5, 1.5, 0.01, (v) => {
          look.grade.shadowTint[2] = v;
        }),
        highR: slider(look.grade.highTint[0], 0.5, 1.5, 0.01, (v) => {
          look.grade.highTint[0] = v;
        }),
        highG: slider(look.grade.highTint[1], 0.5, 1.5, 0.01, (v) => {
          look.grade.highTint[1] = v;
        }),
        highB: slider(look.grade.highTint[2], 0.5, 1.5, 0.01, (v) => {
          look.grade.highTint[2] = v;
        }),
      },
      { collapsed: true },
    ),

    /**
     * Three sources, per art-direction §6's "the press kit runs three practical
     * sources for the whole shot". `ambient` is deliberately near zero and the
     * rims are deliberately loud — if something is invisible, the fix is a rim,
     * never the fill. Colour is not exposed because the grade discards it.
     */
    "look — lights": folder(
      {
        ambient: slider(look.lights.ambient, 0, 1.5, 0.01, (v) => {
          look.lights.ambient = v;
        }),
        key: slider(look.lights.key, 0, 6, 0.05, (v) => {
          look.lights.key = v;
        }),
        keyAzimuth: slider(look.lights.keyAzimuth, 0, 360, 1, (v) => {
          look.lights.keyAzimuth = v;
        }),
        keyElevation: slider(look.lights.keyElevation, -20, 90, 1, (v) => {
          look.lights.keyElevation = v;
        }),
        rim: slider(look.lights.rim, 0, 8, 0.05, (v) => {
          look.lights.rim = v;
        }),
        rimAzimuth: slider(look.lights.rimAzimuth, 0, 360, 1, (v) => {
          look.lights.rimAzimuth = v;
        }),
        rimElevation: slider(look.lights.rimElevation, -20, 90, 1, (v) => {
          look.lights.rimElevation = v;
        }),
        backRim: slider(look.lights.backRim, 0, 8, 0.05, (v) => {
          look.lights.backRim = v;
        }),
      },
      { collapsed: true },
    ),

    /** Spatial only, fixed rotation — architecture §11.2. Radius is in metres. */
    "look — ao": folder(
      {
        aoEnabled: {
          value: look.ao.enabled,
          onChange: (v: boolean) => {
            look.ao.enabled = v;
          },
        },
        aoRadiusMetres: slider(look.ao.radiusMetres, 0.05, 3, 0.01, (v) => {
          look.ao.radiusMetres = v;
        }),
        aoIntensity: slider(look.ao.intensity, 0, 2, 0.01, (v) => {
          look.ao.intensity = v;
        }),
        aoSamples: slider(look.ao.samples, 1, 32, 1, (v) => {
          look.ao.samples = v;
        }),
        aoPower: slider(look.ao.power, 0.25, 4, 0.05, (v) => {
          look.ao.power = v;
        }),
        aoBiasMetres: slider(look.ao.biasMetres, 0, 0.2, 0.001, (v) => {
          look.ao.biasMetres = v;
        }),
      },
      { collapsed: true },
    ),

    /** Reads the accent target and nothing else — a grey wall cannot bloom. */
    "look — bloom": folder(
      {
        bloomEnabled: {
          value: look.bloom.enabled,
          onChange: (v: boolean) => {
            look.bloom.enabled = v;
          },
        },
        bloomThreshold: slider(look.bloom.threshold, 0, 2, 0.01, (v) => {
          look.bloom.threshold = v;
        }),
        bloomStrength: slider(look.bloom.strength, 0, 4, 0.01, (v) => {
          look.bloom.strength = v;
        }),
        bloomRadiusPixels: slider(look.bloom.radiusPixels, 0.5, 12, 0.1, (v) => {
          look.bloom.radiusPixels = v;
        }),
      },
      { collapsed: true },
    ),

    "look — film": folder(
      {
        // In units of the output's quantisation step: 1.0 spans exactly one
        // 8-bit code, which is the amount that kills banding without reading
        // as a pattern.
        ditherSteps: slider(look.film.ditherSteps, 0, 4, 0.05, (v) => {
          look.film.ditherSteps = v;
        }),
        grainAmount: slider(look.film.grainAmount, 0, 0.15, 0.001, (v) => {
          look.film.grainAmount = v;
        }),
        grainHz: slider(look.film.grainHz, 0, 60, 1, (v) => {
          look.film.grainHz = v;
        }),
        vignette: slider(look.film.vignette, 0, 1, 0.01, (v) => {
          look.film.vignette = v;
        }),
      },
      { collapsed: true },
    ),

    /** "Haze is mandatory, not decoration" — art-direction §6. */
    "look — haze": folder(
      {
        hazeEnabled: {
          value: look.haze.enabled,
          onChange: (v: boolean) => {
            look.haze.enabled = v;
          },
        },
        hazeNearMetres: slider(look.haze.nearMetres, 0, 60, 0.5, (v) => {
          look.haze.nearMetres = v;
        }),
        hazeFarMetres: slider(look.haze.farMetres, 5, 200, 1, (v) => {
          look.haze.farMetres = v;
        }),
        hazeMaxDensity: slider(look.haze.maxDensity, 0, 1, 0.01, (v) => {
          look.haze.maxDensity = v;
        }),
      },
      { collapsed: true },
    ),

    /**
     * The colour-budget meter (art-direction §5).
     *
     * Off by default and rate-limited because it reads the composited frame
     * back from the GPU, which stalls the pipeline. The readout itself is in
     * the net HUD; this is the switch.
     */
    "look — budget meter": folder(
      {
        budgetEnabled: {
          value: look.budget.enabled,
          onChange: (v: boolean) => {
            look.budget.enabled = v;
          },
        },
        budgetEveryFrames: slider(look.budget.everyFrames, 1, 120, 1, (v) => {
          look.budget.everyFrames = v;
        }),
      },
      { collapsed: true },
    ),

    "export look": button(() => {
      const json = exportLookJson();
      // Same bridge the feel lab provides: the numbers a session produces have
      // to end up in the defaults rather than in someone's notes.
      void navigator.clipboard?.writeText(json);
      console.log(json);
    }),
    "revert look": button(() => {
      resetLook();
      window.location.reload();
    }),
  });

  return null;
}
