/**
 * Where the local player's own gun fires FROM, and the line it fires along.
 *
 * ── Why this exists ──────────────────────────────────────────────────────────
 *
 * Because an effect drawn along the view axis has no screen-space extent, and
 * every shot the local player takes is along their view axis by construction.
 *
 * The tracer and the beam are both a unit quad rolled about their own axis to
 * face the viewer (`billboard.ts`). That quad's PLANE always contains the axis.
 * Point the axis down the view direction and the plane contains the view
 * direction too — the quad is edge-on, and a plane seen edge-on projects to a
 * line of zero width. It is not a subtle loss of contrast; there is nothing
 * there. The beam was measured at 27 m long, alpha 1.0, on screen, drawn every
 * frame, and invisible in a browser capture, which is exactly what the geometry
 * predicts.
 *
 * A vertical nudge does not fix it. Dropping the origin 12 cm below the eye
 * makes the quad a horizontal ribbon 12 cm under the camera — still seen
 * edge-on, now as a wedge about 24 px tall at 720p, most of it behind the
 * viewmodel.
 *
 * What fixes it is the thing real guns do: the round leaves the BARREL, which
 * is down and to the right of your eye, and travels to a point on your view
 * axis. That line is off-axis at the near end and converges at the far end, so
 * it has real screen-space extent along its whole length — a wedge from the
 * lower right of the frame to the crosshair. It is also simply true, which is
 * why it looks right.
 *
 * ── Why it comes from the viewmodel pose ─────────────────────────────────────
 *
 * The muzzle is not a number to be tuned; it is wherever the gun currently on
 * screen ends. `ViewmodelPoseConfig` already says where that is — the model is
 * centred at (`restX`, `restY`, `restZ`) in view space and `lengthMetres` long
 * down −Z after its yaw — so the muzzle is derived, per weapon, for free. The
 * VK-9 fires from 43 cm in front of the eye and the ARC-90 from 1.34 m, which
 * is the difference between those two guns and not a constant either of them
 * should be carrying.
 *
 * This replaces four hardcoded feel numbers: the flash's `0.55` forward and
 * `0.09` down, and the beam's `BEAM_LOCAL_START` and `BEAM_LOCAL_DROP`. Every
 * one of them was a guess at a quantity the weapon config already knew.
 *
 * ── What it deliberately does NOT read ───────────────────────────────────────
 *
 * The viewmodel's live transform — its sway, bob and recoil kick. Those move
 * the gun a few centimetres, and a beam anchored to them would swing its far
 * end metres across the room at 28 m: a 2 cm wobble at the muzzle is a 40 cm
 * wobble at the wall. The muzzle is taken from the REST pose, which is where
 * the barrel is on average and stays put while the gun jumps around in front of
 * it.
 */

import { Matrix4, Vector3 } from "three";
import { feel } from "../feel/config.ts";

const scratch = new Vector3();

/**
 * The local muzzle, in world space.
 *
 * `cameraWorld` is the camera's `matrixWorld`; the pose offsets are in the
 * camera's own space, which is the space the viewmodel group lives in.
 */
export function localMuzzle(cameraWorld: Matrix4, out: Vector3): Vector3 {
  const v = feel.view;
  // The model straddles `restZ` by half its length, and its muzzle is the end
  // furthest down −Z — see the yaw note in `content.ts`, which establishes that
  // all five models are authored muzzle-first.
  return out
    .set(v.vmRestX, v.vmRestY, v.vmRestZ - v.vmModelLengthMetres * 0.5)
    .applyMatrix4(cameraWorld);
}

/**
 * The line a local effect is drawn along: muzzle → the point the round reached.
 *
 * The shot itself is resolved from the EYE — that is what the server rewinds
 * against and what `distance` is measured along, and none of that changes. This
 * is only where the streak is DRAWN, and it has to leave the barrel or it
 * cannot be seen at all.
 *
 * Writes the origin into `outOrigin` and the unit direction into `outDir`, and
 * returns the drawn length. Callers holding a parameter measured along the eye
 * ray scale it by `returned / distance` to get the same fraction of this one —
 * the two lines share both endpoints' meaning, so a tracer head three quarters
 * of the way to the wall is three quarters of the way along either.
 */
export function localShotLine(
  cameraWorld: Matrix4,
  eyeX: number,
  eyeY: number,
  eyeZ: number,
  dirX: number,
  dirY: number,
  dirZ: number,
  distance: number,
  outOrigin: Vector3,
  outDir: Vector3,
): number {
  localMuzzle(cameraWorld, outOrigin);
  scratch.set(eyeX + dirX * distance, eyeY + dirY * distance, eyeZ + dirZ * distance);
  outDir.subVectors(scratch, outOrigin);
  const length = outDir.length();
  if (length < 1e-4) {
    // The round stopped inside the muzzle — point-blank against a wall. Keep
    // the shot's own direction so nothing downstream sees a zero vector.
    outDir.set(dirX, dirY, dirZ);
    return 0;
  }
  outDir.divideScalar(length);
  return length;
}
