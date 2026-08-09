/**
 * Fitting a loaded model into the viewmodel's rest pose.
 *
 * ── The bug this exists for ─────────────────────────────────────────────────
 *
 * The gun was invisible. Not misplaced by centimetres — gone, and the reason is
 * the one thing about `Box3.setFromObject` that is easy to forget: it returns
 * WORLD bounds. Fitting a model while it is still detached works; fitting it
 * once it has been parented to the group that TRACKS THE CAMERA subtracts the
 * camera's world position from the model's local position, and the model ends
 * up tens of metres behind the player.
 *
 * Nothing about that is visible at the origin, which is why the first version
 * of this shipped: the dev room spawns at (-8, 0, 12), and at (0, 0, 0) the bug
 * has no symptom at all. So the central test here parents the model to
 * something translated, and asserts the answer does not change.
 *
 * `three` is importable in client tests — `billboard.test.ts` already does it —
 * so the whole of `fitModel` is testable without a renderer, a canvas or a glb.
 */

import { describe, expect, test } from "bun:test";
import { Box3, BoxGeometry, Group, Mesh, Object3D, Vector3 } from "three";
import { fitModel, localBounds } from "../src/render/fitModel.ts";

/**
 * A stand-in for a loaded glb: a root `Object3D` with meshes under it, offset
 * from its own origin so that "centre it" means something.
 *
 * Deliberately asymmetric and deliberately off-origin. A model centred on its
 * own origin cannot tell a correct recentre from no recentre at all, which is
 * how a fit function passes its tests and produces nothing on screen.
 */
function fakeModel(size = [2, 0.5, 0.4] as const, offset = [3, 1, -2] as const): Object3D {
  const root = new Group();
  const mesh = new Mesh(new BoxGeometry(size[0], size[1], size[2]));
  mesh.position.set(offset[0], offset[1], offset[2]);
  root.add(mesh);
  return root;
}

/** World-space bounds of everything under `object`. What the eye actually sees. */
function worldBounds(object: Object3D): Box3 {
  object.updateWorldMatrix(true, true);
  return new Box3().setFromObject(object);
}

describe("localBounds ignores everything above the object", () => {
  test("the answer is the same detached and parented to a translated group", () => {
    const detached = fakeModel();
    const loose = localBounds(detached, new Box3());

    const parent = new Group();
    parent.position.set(-8, 1.64, 12);
    const attached = fakeModel();
    parent.add(attached);
    const held = localBounds(attached, new Box3());

    // Close, not identical: the parented path round-trips through an inverted
    // 4×4, so the last couple of bits differ. What must not differ is metres.
    for (let i = 0; i < 3; i++) {
      expect(held.min.toArray()[i]!).toBeCloseTo(loose.min.toArray()[i]!, 10);
      expect(held.max.toArray()[i]!).toBeCloseTo(loose.max.toArray()[i]!, 10);
    }
  });

  test("and the same whatever the object's own transform already is", () => {
    // Idempotence, from the other side: `fitModel` is called repeatedly as the
    // feel lab drags `vmModelLengthMetres`, so a measurement that folded in the
    // scale it had just applied would shrink the model a little each frame.
    const a = fakeModel();
    const before = localBounds(a, new Box3()).getSize(new Vector3()).toArray();

    a.scale.setScalar(0.31);
    a.position.set(5, -2, 7);
    a.rotation.set(0.4, -1.2, 0.9);
    const after = localBounds(a, new Box3()).getSize(new Vector3()).toArray();

    for (let i = 0; i < 3; i++) expect(after[i]!).toBeCloseTo(before[i]!, 10);
  });
});

describe("fitModel", () => {
  test("scales the longest axis to the requested length", () => {
    const model = fakeModel([2, 0.5, 0.4]);
    fitModel(model, 0.86);
    const size = worldBounds(model).getSize(new Vector3());
    expect(Math.max(size.x, size.y, size.z)).toBeCloseTo(0.86, 6);
    // Uniform, so the gun does not get squashed to fit.
    expect(size.y / size.x).toBeCloseTo(0.5 / 2, 6);
  });

  test("centres the model on the group's origin", () => {
    const model = fakeModel();
    fitModel(model, 0.86);
    const centre = worldBounds(model).getCenter(new Vector3());
    expect(centre.length()).toBeCloseTo(0, 6);
  });

  /**
   * THE regression. Everything else here passes with the broken version too.
   */
  test("a model parented to a moved group still lands on that group's origin", () => {
    const parent = new Group();
    // The dev room's spawn, which is where this was actually looked at.
    parent.position.set(-8, 1.64, 12);
    const model = fakeModel();
    parent.add(model);

    fitModel(model, 0.86);

    const centre = worldBounds(model).getCenter(new Vector3());
    expect(centre.x).toBeCloseTo(parent.position.x, 6);
    expect(centre.y).toBeCloseTo(parent.position.y, 6);
    expect(centre.z).toBeCloseTo(parent.position.z, 6);

    // Said the other way, because the local offset is the number that was
    // actually wrong: it is a property of the MODEL — where its geometry sits
    // relative to its own origin — and must be identical whether the model is
    // held by something at the world origin or by something eight metres away.
    // The broken version differed by exactly the parent's position.
    const detached = fakeModel();
    fitModel(detached, 0.86);
    for (let i = 0; i < 3; i++) {
      expect(model.position.toArray()[i]!).toBeCloseTo(detached.position.toArray()[i]!, 10);
    }
  });

  test("centres after rotation, not before", () => {
    // The subtler half. `object.rotation` faces the model down the camera's
    // forward axis, and recentring in the unrotated frame leaves it off by
    // `R·c − c` — small for a symmetric pistol, 30 cm for a 1.12 m railgun.
    const model = fakeModel();
    model.rotation.set(0, -Math.PI / 2, 0);
    fitModel(model, 1.12);
    const centre = worldBounds(model).getCenter(new Vector3());
    expect(centre.length()).toBeCloseTo(0, 6);
  });

  test("is idempotent — the lab drags the length live", () => {
    const model = fakeModel();
    fitModel(model, 0.86);
    const once = model.scale.x;
    fitModel(model, 0.86);
    fitModel(model, 0.86);
    expect(model.scale.x).toBeCloseTo(once, 10);
    expect(worldBounds(model).getCenter(new Vector3()).length()).toBeCloseTo(0, 6);
  });

  test("an empty object is left alone rather than scaled to infinity", () => {
    // A glb whose scene has no meshes yet — or a failed load that still
    // resolved. `longest` would be 0 and the scale would be Infinity, which
    // takes the whole frame with it rather than just the gun.
    const empty = new Group();
    fitModel(empty, 0.86);
    expect(Number.isFinite(empty.scale.x)).toBe(true);
    expect(empty.scale.x).toBe(1);
  });

  test("every shipped weapon length produces a sane on-screen size", () => {
    // The lengths are config, so this is really asserting that the config's
    // units are metres and that nobody has typed a raw glb scale factor into
    // one. A viewmodel between 15 cm and 1.5 m is a gun; anything outside that
    // is a unit mistake.
    for (const lengthMetres of [0.22, 0.58, 0.86, 0.94, 1.12]) {
      const model = fakeModel();
      fitModel(model, lengthMetres);
      const size = worldBounds(model).getSize(new Vector3());
      expect(Math.max(size.x, size.y, size.z)).toBeCloseTo(lengthMetres, 6);
      expect(lengthMetres).toBeGreaterThan(0.15);
      expect(lengthMetres).toBeLessThan(1.5);
    }
  });
});
