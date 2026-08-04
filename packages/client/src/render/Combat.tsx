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
 * The real grade lands in M2 and these will be re-measured against it. Until
 * then they are deliberately conservative.
 */

import { useRef } from "react";
import type { InstancedMesh } from "three";
import { AdditiveBlending, Color } from "three";
import { MAX_FLASHES, MAX_IMPACTS, MAX_TRACERS } from "../game/effects.ts";
import { useCombatFrame } from "./useCombatFrame.ts";

export function Combat() {
  const flashes = useRef<InstancedMesh>(null);
  const tracers = useRef<InstancedMesh>(null);
  const impacts = useRef<InstancedMesh>(null);
  useCombatFrame(flashes, tracers, impacts);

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
        <planeGeometry args={[0.36, 0.36]} />
        <meshBasicMaterial
          color={new Color("#ffd9a8")}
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
        <boxGeometry args={[0.018, 0.018, 1]} />
        <meshBasicMaterial
          color={new Color("#ffcf92")}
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
        <planeGeometry args={[0.13, 0.13]} />
        <meshBasicMaterial
          color={new Color("#e8e6e0")}
          transparent
          depthWrite={false}
          toneMapped={false}
        />
      </instancedMesh>
    </group>
  );
}
