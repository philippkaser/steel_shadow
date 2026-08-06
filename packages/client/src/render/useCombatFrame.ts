/**
 * Per-frame update for the combat effect meshes.
 *
 * PRIORITY MATTERS HERE and it is easy to get backwards. `useGameFrame` took
 * priority 1 and with it ownership of `gl.render` — R3F stops rendering for you
 * the moment any callback takes a priority above 0. R3F then runs callbacks in
 * ASCENDING priority order, so anything that must appear in the same frame has
 * to run at a LOWER priority than the one that draws. This hook is priority 0.
 *
 * Get it wrong and there is no error: the effects are simply one frame late,
 * which for a muzzle flash that lives 45 ms is most of its lifetime.
 */

import { useFrame } from "@react-three/fiber";
import { IMPACT_MATERIAL } from "@steel/shared";
import type { RefObject } from "react";
import type { InstancedMesh } from "three";
import { Matrix4, Quaternion, Vector3 } from "three";
import { effects } from "../game/effects.ts";
import { feel } from "../feel/config.ts";
import { gameState } from "../game/state.ts";

const matrix = new Matrix4();
const position = new Vector3();
const quaternion = new Quaternion();
const scale = new Vector3(1, 1, 1);
const forward = new Vector3();
const up = new Vector3(0, 1, 0);
const hidden = new Vector3(0, 0, 0);
const cameraPos = new Vector3();

/** Distance the flash sits in front of the muzzle so it does not z-fight it. */
const FLASH_OFFSET = 0.12;
/** Impacts are lifted off the surface by this, or they z-fight the wall. */
const IMPACT_OFFSET = 0.006;

export function useCombatFrame(
  flashes: RefObject<InstancedMesh | null>,
  tracers: RefObject<InstancedMesh | null>,
  impacts: RefObject<InstancedMesh | null>,
): void {
  useFrame(({ camera }) => {
    const flashMesh = flashes.current;
    const tracerMesh = tracers.current;
    const impactMesh = impacts.current;
    if (flashMesh === null || tracerMesh === null || impactMesh === null) return;

    camera.getWorldPosition(cameraPos);
    const local = gameState.local;

    // --- muzzle flashes ----------------------------------------------------
    let n = 0;
    for (let i = 0; i < effects.flashes.length; i++) {
      const f = effects.flashes[i]!;
      if (!f.active) continue;

      // The local player's own flash is drawn at the viewmodel muzzle rather
      // than at the eye, or it would be a bright quad on the inside of the
      // camera's near plane.
      let x = f.x + f.dirX * FLASH_OFFSET;
      let y = f.y + f.dirY * FLASH_OFFSET;
      let z = f.z + f.dirZ * FLASH_OFFSET;
      if (f.local) {
        x = cameraPos.x + f.dirX * 0.55;
        y = cameraPos.y + f.dirY * 0.55 - 0.09;
        z = cameraPos.z + f.dirZ * 0.55;
      }

      position.set(x, y, z);
      // Billboard: the flash always faces the viewer, so it never turns into a
      // zero-width sliver when someone shoots along your view axis.
      quaternion.setFromRotationMatrix(
        matrix.lookAt(position, cameraPos, up),
      );
      // Ease out, and a random-ish per-flash size so a burst does not pulse in
      // perfect lockstep.
      const s = f.life * f.life * feel.view.flashScale * (f.local ? 0.55 : 1);
      matrix.compose(position, quaternion, scale.set(s, s, s));
      flashMesh.setMatrixAt(n, matrix);
      n++;
      if (n >= flashMesh.count) break;
    }
    park(flashMesh, n);

    // --- tracers -----------------------------------------------------------
    let t = 0;
    for (let i = 0; i < effects.tracers.length; i++) {
      const tr = effects.tracers[i]!;
      if (!tr.active) continue;

      // The visible segment is the last `tracerLength` metres of travel, so a
      // tracer reads as a streak moving away rather than as a static beam.
      //
      // It starts `tracerStartMetres` ALONG the ray, not at the muzzle. The
      // muzzle is the camera, so a streak anchored there renders as a bright
      // bar across the middle of the screen for the frame or two before it
      // clears the near plane — which is the "tracers appearing right in front
      // of the player" this used to do on every single shot.
      //
      // A short shot keeps a proportional streak rather than losing it: at a
      // wall three metres away a fixed 3.5 m start would mean no tracer at all,
      // and "sometimes they aren't visible" is the other half of the same bug.
      const start = Math.min(feel.view.tracerStartMetres, tr.distance * 0.4);
      const head = tr.travelled;
      const tail = Math.max(start, head - feel.view.tracerLength);
      const length = head - tail;
      if (length <= 0.01) continue;

      const mid = (head + tail) * 0.5;
      position.set(tr.x + tr.dirX * mid, tr.y + tr.dirY * mid, tr.z + tr.dirZ * mid);
      forward.set(tr.dirX, tr.dirY, tr.dirZ);
      quaternion.setFromUnitVectors(unitZ, forward);
      matrix.compose(position, quaternion, scale.set(1, 1, length));
      tracerMesh.setMatrixAt(t, matrix);
      t++;
      if (t >= tracerMesh.count) break;
    }
    park(tracerMesh, t);

    // --- impacts -----------------------------------------------------------
    let p = 0;
    for (let i = 0; i < effects.impacts.length; i++) {
      const im = effects.impacts[i]!;
      if (!im.active) continue;
      position.set(
        im.x + im.nx * IMPACT_OFFSET,
        im.y + im.ny * IMPACT_OFFSET,
        im.z + im.nz * IMPACT_OFFSET,
      );
      forward.set(im.nx, im.ny, im.nz);
      quaternion.setFromUnitVectors(unitZ, forward);
      // Flesh impacts are smaller and shorter — the visual weight of "you hit
      // someone" belongs to the hitmarker, not to a spray of particles the
      // shooter may not even be looking at.
      const base = im.material === IMPACT_MATERIAL.Flesh ? 0.55 : 1;
      const s = base * (0.6 + im.life * 0.6);
      matrix.compose(position, quaternion, scale.set(s, s, s));
      impactMesh.setMatrixAt(p, matrix);
      p++;
      if (p >= impactMesh.count) break;
    }
    park(impactMesh, p);

    void local;
  }, 0);
}

const unitZ = new Vector3(0, 0, 1);

/** Park unused instances rather than leaving stale matrices on screen. */
function park(mesh: InstancedMesh, used: number): void {
  for (let i = used; i < mesh.instanceMatrix.count; i++) {
    matrix.compose(position.set(0, -1000, 0), quaternion.identity(), hidden);
    mesh.setMatrixAt(i, matrix);
  }
  mesh.count = mesh.instanceMatrix.count;
  mesh.instanceMatrix.needsUpdate = true;
}
