/**
 * THE single per-frame callback.
 *
 * One `useFrame`, at a defined priority, reading the game's plain state objects
 * and mutating Object3D refs. No React state is read or written here, and no
 * object is allocated.
 *
 * Priority note, and it is a sharp edge: giving `useFrame` any priority above 0
 * means R3F STOPS rendering for you. The callback becomes the render loop, and
 * if it never calls `gl.render` the scene simply never draws — no error, no
 * warning, a black canvas with a perfectly healthy WebGL context. We take the
 * priority anyway, because M2's post stack has to render through a composer
 * rather than R3F's default path, and owning the call now means that is a
 * one-line change instead of a restructure.
 */

import { useFrame } from "@react-three/fiber";
import { ARCHETYPE, MOVE, STATE } from "@steel/shared";
import type { RefObject } from "react";
import type { InstancedMesh } from "three";
import { Euler, Matrix4, Quaternion, Vector3 } from "three";
import { gameState } from "../game/state.ts";

/** Hard cap on rendered remotes. 8 players per raid; the extra is headroom. */
export const MAX_REMOTES = 16;

/** Hard cap on rendered physics props. Matches the server's default spawn. */
export const MAX_PROPS = 64;

/** Prop half-extent, mirroring PROP_HALF on the server. */
export const PROP_HALF = 0.28;

const matrix = new Matrix4();
const position = new Vector3();
const quaternion = new Quaternion();
const euler = new Euler(0, 0, 0, "YXZ");
const scale = new Vector3(1, 1, 1);
const hidden = new Vector3(0, 0, 0);

export function useGameFrame(
  capsules: RefObject<InstancedMesh | null>,
  facings: RefObject<InstancedMesh | null>,
  props: RefObject<InstancedMesh | null>,
): void {
  useFrame(({ camera, gl, scene }) => {
    const local = gameState.local;

    // Camera: first person, at the eye height of the current hull.
    camera.position.set(local.x, local.y + local.eye, local.z);
    euler.set(local.pitch, local.yaw, 0, "YXZ");
    camera.quaternion.setFromEuler(euler);

    const capsuleMesh = capsules.current;
    const facingMesh = facings.current;
    const propMesh = props.current;
    if (capsuleMesh === null || facingMesh === null || propMesh === null) {
      gl.render(scene, camera);
      return;
    }

    let i = 0;
    let p = 0;
    for (const r of gameState.remotes.values()) {
      if (!r.visible) continue;

      // Physics props: a full orientation straight from the server's Rapier
      // step, nlerped between snapshots. No prediction — nobody predicts a crate.
      if (r.archetype === ARCHETYPE.Prop) {
        if (p >= MAX_PROPS) continue;
        position.set(r.x, r.y, r.z);
        quaternion.set(r.ox, r.oy, r.oz, r.ow);
        matrix.compose(position, quaternion, scale.set(1, 1, 1));
        propMesh.setMatrixAt(p, matrix);
        p++;
        continue;
      }

      if (i >= MAX_REMOTES) continue;

      const crouched = (r.stateFlags & STATE.Crouched) !== 0;
      const height = crouched ? MOVE.hullCrouchHeight : MOVE.hullHeight;

      // Capsule geometry is centred; the entity origin is at the feet.
      position.set(r.x, r.y + height / 2, r.z);
      euler.set(0, r.yaw, 0, "YXZ");
      quaternion.setFromEuler(euler);
      scale.set(1, height / MOVE.hullHeight, 1);
      matrix.compose(position, quaternion, scale);
      capsuleMesh.setMatrixAt(i, matrix);

      position.set(r.x, r.y + height * 0.82, r.z);
      euler.set(r.pitch, r.yaw, 0, "YXZ");
      quaternion.setFromEuler(euler);
      matrix.compose(position, quaternion, scale.set(1, 1, 1));
      // Push the stub forward along the facing direction.
      matrix.multiply(offsetForward);
      facingMesh.setMatrixAt(i, matrix);

      i++;
    }

    // Park unused instances at zero scale rather than leaving stale matrices.
    for (let j = i; j < MAX_REMOTES; j++) {
      matrix.compose(position.set(0, -1000, 0), quaternion.identity(), hidden);
      capsuleMesh.setMatrixAt(j, matrix);
      facingMesh.setMatrixAt(j, matrix);
    }
    for (let j = p; j < MAX_PROPS; j++) {
      matrix.compose(position.set(0, -1000, 0), quaternion.identity(), hidden);
      propMesh.setMatrixAt(j, matrix);
    }

    capsuleMesh.count = MAX_REMOTES;
    facingMesh.count = MAX_REMOTES;
    propMesh.count = MAX_PROPS;
    capsuleMesh.instanceMatrix.needsUpdate = true;
    facingMesh.instanceMatrix.needsUpdate = true;
    propMesh.instanceMatrix.needsUpdate = true;

    // We own the render because of the priority above. In M2 this becomes the
    // composer's render call and everything else in this function stays put.
    gl.render(scene, camera);
  }, 1);
}

const offsetForward = new Matrix4().makeTranslation(0, 0, -0.35);
