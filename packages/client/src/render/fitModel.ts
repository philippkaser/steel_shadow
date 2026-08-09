/**
 * Normalise a loaded model to a known size and origin.
 *
 * A glb arrives in whatever units and at whatever origin it was authored in,
 * and a viewmodel has to sit a fixed distance from the eye. Rather than asking
 * someone to guess a scale factor, this measures the model and scales its
 * longest axis to `lengthMetres` — a config number with an honest unit, "how
 * long is the gun". It then recentres the model on its own bounds, so a rest
 * pose means the same thing whatever gets dropped in next and a 1.12 m railgun
 * hangs off the same offsets as a 20 cm pistol.
 *
 * ── Why this measures LOCAL bounds and not world bounds ──────────────────────
 *
 * `Box3.setFromObject` returns WORLD bounds. That is fine exactly once — while
 * the model is still detached — and catastrophic afterwards, because the
 * recentre then subtracts the object's own world position from its LOCAL
 * position. The viewmodel group tracks the camera, so the model got shoved by
 * the negated camera position and ended up tens of metres behind the player.
 * The gun was not missing; it was in the next room.
 *
 * The symptom is invisible in every static test and invisible at the origin,
 * which is exactly why this lives in its own file with a test that parents the
 * model to something translated before measuring it.
 *
 * So the bounds are computed in the model's OWN pre-transform frame — each
 * mesh's geometry box, mapped through `inverse(object.matrixWorld) *
 * child.matrixWorld` — which is independent of the parent, of the object's
 * current scale, and of anything the caller did before calling.
 */

import { Box3, Matrix4, Vector3, type Mesh, type Object3D } from "three";

const scratchBox = new Box3();
const meshBox = new Box3();
const inverse = new Matrix4();
const relative = new Matrix4();
const centre = new Vector3();
const size = new Vector3();

/**
 * Bounds of everything under `object`, in `object`'s own untransformed frame.
 *
 * Exported for the test, which is the only way to assert the property that
 * matters: the answer must not change when the object is moved.
 */
export function localBounds(object: Object3D, out: Box3): Box3 {
  out.makeEmpty();
  object.updateWorldMatrix(true, true);
  inverse.copy(object.matrixWorld).invert();
  object.traverse((child) => {
    const mesh = child as Mesh;
    if (mesh.isMesh !== true) return;
    const geometry = mesh.geometry;
    if (geometry === undefined) return;
    if (geometry.boundingBox === null) geometry.computeBoundingBox();
    const box = geometry.boundingBox;
    if (box === null) return;
    meshBox.copy(box);
    relative.multiplyMatrices(inverse, child.matrixWorld);
    meshBox.applyMatrix4(relative);
    out.union(meshBox);
  });
  return out;
}

/**
 * Scale `object` so its longest axis is `lengthMetres`, and centre it.
 *
 * Idempotent: it resets the object's own transform first, so repeated calls
 * (the feel lab drags `vmModelLengthMetres` live) converge rather than
 * compounding.
 *
 * The recentre happens AFTER rotation, which is the part the original version
 * got subtly wrong and got away with: `object.rotation` is set by the caller to
 * face the model down the camera's forward axis, and recentring in the
 * unrotated frame leaves the model off by `R·c − c`. Small for a symmetric
 * pistol, not small for a 1.12 m railgun.
 */
export function fitModel(object: Object3D, lengthMetres: number): void {
  object.scale.setScalar(1);
  object.position.set(0, 0, 0);

  localBounds(object, scratchBox);
  if (scratchBox.isEmpty()) return;

  scratchBox.getSize(size);
  const longest = Math.max(size.x, size.y, size.z);
  const scale = longest > 0 ? lengthMetres / longest : 1;
  object.scale.setScalar(scale);

  scratchBox.getCenter(centre);
  centre.multiplyScalar(scale).applyEuler(object.rotation);
  object.position.set(-centre.x, -centre.y, -centre.z);
}
