/**
 * Per-instance opacity for an `InstancedMesh`.
 *
 * ── Why this is needed at all ────────────────────────────────────────────────
 *
 * An `InstancedMesh` shares ONE material across every instance, so `opacity` is
 * a property of the whole pool. That is fine for a mesh whose instances all
 * look the same and fatal for a particle system, where the entire point is that
 * each piece is at a different moment of its own life.
 *
 * The effect layer worked around it by scaling instead: the old impact decal
 * shrank as it aged. That reads wrong for anything that is a MARK rather than a
 * cloud — a crater is a fixed size, and one that shrinks makes the wall look
 * like it is healing over. It also cannot express "dust that grows AND fades",
 * which is the shape of every dust cloud there has ever been.
 *
 * three offers `instanceColor`, which multiplies RGB per instance. That solves
 * it for ADDITIVE materials, where multiplying toward black is exactly a fade —
 * but the decal and the dust are alpha-blended, and darkening them toward black
 * does not make them disappear, it makes them a dark smudge. On a palette whose
 * dark end is deliberately crushed (art-direction §2) that smudge is
 * indistinguishable from a shadow, which is worse than the problem.
 *
 * So: a float attribute and eleven lines of shader injection. It works for both
 * blend modes and it means `life` drives opacity directly, which is what every
 * comment in the effect layer already claimed was happening.
 *
 * ── Why `customProgramCacheKey` matters ──────────────────────────────────────
 *
 * three caches compiled programs by material type plus a key. Two materials of
 * the same class — and the combat layer has several `MeshBasicMaterial`s — hash
 * to the same program unless the key says otherwise. Without the override, a
 * patched material can be handed the unpatched program (or the reverse), and
 * the symptom is one mesh silently ignoring its alpha while its neighbour works.
 * That is a genuinely miserable hour, so it is one line here instead.
 */

import { DynamicDrawUsage, InstancedBufferAttribute } from "three";
import type { InstancedMesh, Material } from "three";

const ATTRIBUTE = "instanceAlpha";

/**
 * Give `mesh` a per-instance alpha channel, initialised to zero.
 *
 * Zero rather than one: an instance that has not been written this frame must
 * be invisible, and `park` below relies on that being the resting state.
 */
export function enableInstanceAlpha(mesh: InstancedMesh): void {
  if (mesh.geometry.getAttribute(ATTRIBUTE) !== undefined) return;
  const attribute = new InstancedBufferAttribute(
    new Float32Array(mesh.instanceMatrix.count),
    1,
  );
  attribute.setUsage(DynamicDrawUsage);
  mesh.geometry.setAttribute(ATTRIBUTE, attribute);

  const material = mesh.material as Material;
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = `attribute float ${ATTRIBUTE};\nvarying float vInstanceAlpha;\n${shader.vertexShader}`.replace(
      "void main() {",
      `void main() {\n  vInstanceAlpha = ${ATTRIBUTE};`,
    );
    shader.fragmentShader = `varying float vInstanceAlpha;\n${shader.fragmentShader}`.replace(
      "vec4 diffuseColor = vec4( diffuse, opacity );",
      "vec4 diffuseColor = vec4( diffuse, opacity * vInstanceAlpha );",
    );
  };
  // See the header. Without this, two MeshBasicMaterials share a program and
  // one of them silently loses its alpha.
  material.customProgramCacheKey = () => ATTRIBUTE;
  material.needsUpdate = true;
}

/** The writable alpha array, or `null` if `enableInstanceAlpha` never ran. */
export function alphaArray(mesh: InstancedMesh): Float32Array | null {
  const attribute = mesh.geometry.getAttribute(ATTRIBUTE);
  return attribute === undefined ? null : (attribute.array as Float32Array);
}

/** Upload this frame's alphas. Cheap — one small buffer per effect mesh. */
export function commitAlpha(mesh: InstancedMesh): void {
  const attribute = mesh.geometry.getAttribute(ATTRIBUTE);
  if (attribute !== undefined) attribute.needsUpdate = true;
}
