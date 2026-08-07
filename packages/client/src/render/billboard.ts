/**
 * The cylindrical billboard: a quad that stays on its own axis but turns its
 * face to the viewer.
 *
 * Used by tracers and by debris — both are things whose DIRECTION carries
 * meaning and whose thickness does not. A full billboard would swing a tracer
 * off the line the round actually travelled. No billboard at all, which is what
 * a box is, makes the streak change brightness as you strafe past it and vanish
 * when it goes edge-on.
 *
 * ── Why this is its own file ─────────────────────────────────────────────────
 *
 * Because the first version was wrong in a way that only a test would have
 * caught, and it could not be tested inside `useCombatFrame` — that module
 * imports `useFrame`, so importing it from a test drags in the whole of R3F.
 *
 * The bug: the basis was built with
 *
 *     billboardZ.copy(towards).sub(billboardX.copy(axis).multiplyScalar(towards.dot(axis)))
 *
 * `billboardX.copy(axis).multiplyScalar(...)` MUTATES `billboardX` — it is left
 * holding `axis × (towards·axis)` rather than the unit axis. `towards` is
 * `cameraPos − position`, which is in metres and not normalised, so the first
 * column of the basis had a length of "however far away the camera is". A
 * rotation matrix whose columns are not unit length is a SCALE, and it was
 * applied on top of the instance scale: tracers rendered as amber bars metres
 * wide fanning across the whole frame, and impact debris as white slabs.
 *
 * It is worth stating what makes this class of bug nasty. Nothing errors, the
 * geometry is in the right PLACE, and at close range the scale factor is near 1
 * so it looks almost fine. `basis is orthonormal at any camera distance` in
 * `billboard.test.ts` is two lines and would have caught it before a browser
 * ever ran.
 */

import { Matrix4, Quaternion, Vector3 } from "three";

const bx = new Vector3();
const by = new Vector3();
const bz = new Vector3();
const basis = new Matrix4();

/**
 * Orient a unit quad so its +x runs along `axis` and its +z faces `towards`.
 *
 * `axis` must be unit length. `towards` need not be — it is normalised here,
 * which is the whole of the fix described above.
 */
export function cylindricalBillboard(axis: Vector3, towards: Vector3, out: Quaternion): void {
  bx.copy(axis).normalize();
  bz.copy(towards).normalize();
  // Project the view direction onto the plane perpendicular to the axis. This
  // is what keeps the quad ON its line while still turning to face the viewer.
  bz.addScaledVector(bx, -bz.dot(bx));
  if (bz.lengthSq() < 1e-8) {
    // Looking straight down the axis — someone shooting at you. There is no
    // "away from the camera" to roll towards, so any perpendicular will do, and
    // the quad is a dot from here regardless.
    bz.set(bx.y, -bx.x, 0);
    if (bz.lengthSq() < 1e-8) bz.set(0, 1, 0);
    bz.addScaledVector(bx, -bz.dot(bx));
  }
  bz.normalize();
  by.crossVectors(bz, bx);
  basis.makeBasis(bx, by, bz);
  out.setFromRotationMatrix(basis);
}
