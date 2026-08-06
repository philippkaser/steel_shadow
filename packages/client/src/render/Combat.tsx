/**
 * Combat visuals: muzzle flashes, tracers, impacts.
 *
 * Built once, mutated per frame from `game/effects.ts`. Three InstancedMeshes
 * for the whole thing, so the entire firefight costs three draw calls against
 * the 200-call budget however many people are shooting.
 *
 * ── Colour budget ────────────────────────────────────────────────────────────
 *
 * `docs/art-direction.md`: accent pixels ≤3% of the frame, hard-fail at 5%, and
 * colour exists in exactly five places — muzzle flash, blood, player names,
 * gear accents, data cores. Two of those five are in this file, so the sizes
 * here are a budget decision, not a taste one:
 *
 *  - The flash is small and very short (`flashSeconds`, ~45 ms). A big soft
 *    flash is the single easiest way to blow the accent budget, because it is
 *    on screen exactly when the player is looking hardest.
 *  - Tracers are drawn on a FRACTION of rounds (`tracerFraction`), for the same
 *    reason. Every round leaving a streak is a laser show and it is also 11
 *    accent-coloured lines per second per shooter.
 *  - Impacts are NOT accent-coloured. They are luminance only — a bright chip
 *    on concrete, dimmer on metal. Blood is the one impact that gets a hue, and
 *    art-direction is explicit that at 1.13:1 against mid-grey it can never be
 *    the only channel for "you hit someone": the hitmarker carries that.
 *
 * M2 landed the grade and these were re-measured against it. Two changes:
 * the flash is now the three-stop ramp art-direction §4 specifies rather than
 * one invented amber, and flashes and tracers moved onto the accent layer so
 * they bypass the desaturate instead of surviving it by being bright.
 */


import { ACCENT } from "@steel/shared";
import { useLayoutEffect, useMemo, useRef } from "react";
import type { InstancedMesh } from "three";
import { AdditiveBlending, Color } from "three";
import { MAX_FLASHES, MAX_IMPACTS, MAX_TRACERS } from "../game/effects.ts";
import { makeMuzzleFlashTexture } from "./accentTextures.ts";
import { ACCENT_LAYER } from "./post/pipeline.ts";
import { useCombatFrame } from "./useCombatFrame.ts";

/**
 * Impacts are luminance, not colour — a bright chip, not a spark.
 *
 * Deliberately NOT in `ACCENT`: that object is the five places colour is
 * allowed to be, and a sixth entry there would be a sixth colour. This is a
 * ramp value, one step below `bone`, and it goes through the grade like every
 * other surface in the frame.
 */
const IMPACT_LUMINANCE = "#E8E6E0";

export function Combat() {
  const flashes = useRef<InstancedMesh>(null);
  const tracers = useRef<InstancedMesh>(null);
  const impacts = useRef<InstancedMesh>(null);
  useCombatFrame(flashes, tracers, impacts);

  // One upload, disposed with the component. Not a module constant: a texture
  // outliving the WebGL context it was uploaded to is how a map change leaks.
  const flashTexture = useMemo(() => makeMuzzleFlashTexture(), []);
  useLayoutEffect(() => () => flashTexture.dispose(), [flashTexture]);

  /**
   * Flashes and tracers go on the ACCENT LAYER; impacts do not.
   *
   * That split is art-direction §4's list of the five places colour is allowed
   * to be, made mechanical. Anything on this layer is composited after the
   * grade — so it keeps its hue — and is the only thing the bloom can see.
   * Impacts are luminance-only by design (see the header), so they belong in
   * the base pass and get desaturated with everything else. Moving one of them
   * onto this layer would not make it brighter; it would make it a sixth colour.
   */
  useLayoutEffect(() => {
    flashes.current?.layers.set(ACCENT_LAYER);
    tracers.current?.layers.set(ACCENT_LAYER);
  }, []);

  return (
    <group>
      {/* Muzzle flash. A flat quad rather than a light: a real light here is a
          shadow-map update every time anyone pulls a trigger, and at 680 RPM
          across 8 players that is 90 of them a second. The lighting
          contribution comes back in M2 as a cheap screen-space bloom. */}
      <instancedMesh
        ref={flashes}
        args={[undefined, undefined, MAX_FLASHES]}
        frustumCulled={false}
      >
        <planeGeometry args={[0.52, 0.52]} />
        {/* The three-stop ramp lives in the texture — see accentTextures.ts.
            `color` stays white so the map's measured values arrive unmultiplied. */}
        <meshBasicMaterial
          map={flashTexture}
          transparent
          blending={AdditiveBlending}
          depthWrite={false}
          toneMapped={false}
        />
      </instancedMesh>

      {/* Tracers. A thin box scaled along its length, not a Line: line width is
          unimplemented in WebGL on every platform that matters, so a "1px
          line" is not a thing that can be asked for. */}
      <instancedMesh
        ref={tracers}
        args={[undefined, undefined, MAX_TRACERS]}
        frustumCulled={false}
      >
        <boxGeometry args={[0.045, 0.045, 1]} />
        <meshBasicMaterial
          color={new Color(ACCENT.tracer)}
          transparent
          blending={AdditiveBlending}
          depthWrite={false}
          toneMapped={false}
        />
      </instancedMesh>

      {/* Impacts. Luminance only — see the colour-budget note above. */}
      <instancedMesh
        ref={impacts}
        args={[undefined, undefined, MAX_IMPACTS]}
        frustumCulled={false}
      >
        <planeGeometry args={[0.22, 0.22]} />
        <meshBasicMaterial
          color={new Color(IMPACT_LUMINANCE)}
          transparent
          depthWrite={false}
          toneMapped={false}
        />
      </instancedMesh>
    </group>
  );
}
