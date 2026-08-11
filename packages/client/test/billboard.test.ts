/**
 * The cylindrical billboard.
 *
 * Two lines of assertion that would have saved a browser session. The shipped
 * version of this built its basis from an UNNORMALISED view vector and left the
 * x column holding `axis × (towards·axis)` — so the "rotation" carried a scale
 * factor equal to the camera's distance in metres, and tracers rendered as
 * amber bars fanning across the frame. See `render/billboard.ts`.
 *
 * Nothing about that is visible in a still at close range, where the factor is
 * near 1. It is visible the moment you stand back, which is a bad way to find
 * out.
 */

import { describe, expect, test } from "bun:test";
import { Matrix4, Quaternion, Vector3 } from "three";
import { cylindricalBillboard, faceCamera } from "../src/render/billboard.ts";

const q = new Quaternion();
const m = new Matrix4();

function columns(quaternion: Quaternion): [Vector3, Vector3, Vector3] {
  m.makeRotationFromQuaternion(quaternion);
  const e = m.elements;
  return [
    new Vector3(e[0]!, e[1]!, e[2]!),
    new Vector3(e[4]!, e[5]!, e[6]!),
    new Vector3(e[8]!, e[9]!, e[10]!),
  ];
}

const AXES: [string, Vector3][] = [
  ["+x", new Vector3(1, 0, 0)],
  ["-y", new Vector3(0, -1, 0)],
  ["+z", new Vector3(0, 0, 1)],
  ["oblique", new Vector3(0.267, -0.535, 0.802)],
  ["shallow", new Vector3(0.9992, 0.04, 0)],
];

describe("cylindrical billboard", () => {
  /**
   * The regression. The camera distance is swept across four orders of
   * magnitude, because the broken version's error was EXACTLY that distance —
   * at 1 m it looked correct.
   */
  test("the basis is orthonormal at any camera distance", () => {
    const bad: string[] = [];
    for (const [name, axis] of AXES) {
      for (const distance of [0.1, 1, 10, 100, 1000]) {
        const towards = new Vector3(0.3, 0.9, -0.31).normalize().multiplyScalar(distance);
        cylindricalBillboard(axis, towards, q);
        const [x, y, z] = columns(q);
        for (const [label, v] of [["x", x], ["y", y], ["z", z]] as const) {
          if (Math.abs(v.length() - 1) > 1e-6) {
            bad.push(`${name}@${distance} ${label} length ${v.length().toFixed(4)}`);
          }
        }
        if (Math.abs(x.dot(y)) > 1e-6 || Math.abs(x.dot(z)) > 1e-6 || Math.abs(y.dot(z)) > 1e-6) {
          bad.push(`${name}@${distance} not perpendicular`);
        }
      }
    }
    expect(bad).toEqual([]);
  });

  /**
   * The thing it is FOR: a tracer must stay on the line the round travelled.
   * Any drift here and the streak no longer points where you shot.
   */
  test("the quad's long axis stays exactly on the given axis", () => {
    for (const [name, axis] of AXES) {
      const towards = new Vector3(-0.5, 0.2, 0.84).multiplyScalar(7);
      cylindricalBillboard(axis, towards, q);
      const [x] = columns(q);
      expect(`${name} ${x.dot(axis.clone().normalize()).toFixed(6)}`).toBe(`${name} 1.000000`);
    }
  });

  /** And it turns its face toward the viewer, which is the other half. */
  test("the quad's face turns toward the camera", () => {
    const axis = new Vector3(1, 0, 0);
    for (const towards of [
      new Vector3(0, 5, 0),
      new Vector3(0, -5, 0),
      new Vector3(0, 0, 12),
      new Vector3(3, 2, -9),
    ]) {
      cylindricalBillboard(axis, towards, q);
      const [, , z] = columns(q);
      // The face normal must have a positive component toward the camera. It
      // cannot point AT it exactly — the axis constrains one degree of freedom
      // — so the test is the sign, not the angle.
      expect(z.dot(towards)).toBeGreaterThan(0);
    }
  });

  /**
   * Looking straight down the axis has no "away from the camera" to roll
   * toward. It must still produce a valid rotation rather than a NaN, because a
   * NaN in an instance matrix takes the whole InstancedMesh off screen — every
   * tracer in the game disappearing because one of them was aimed at you.
   */
  test("looking down the axis still gives a valid rotation", () => {
    for (const axis of [new Vector3(0, 0, 1), new Vector3(0, 1, 0), new Vector3(1, 0, 0)]) {
      cylindricalBillboard(axis, axis.clone().multiplyScalar(4), q);
      const [x, y, z] = columns(q);
      for (const v of [x, y, z]) {
        expect(Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z)).toBe(true);
        expect(Math.abs(v.length() - 1)).toBeLessThan(1e-6);
      }
    }
  });
});

/**
 * The full billboard, and the one assertion that would have saved two
 * milestones' worth of invisible particles.
 *
 * `matrix.lookAt(position, cameraPos, up)` — the shipped call at seven sites —
 * builds +z as `position − cameraPos`, which points away from the viewer. A
 * `planeGeometry`'s front face is +z, so every one of those quads presented its
 * BACK face and `FrontSide` culled it. The muzzle flash, impact burst, impact
 * dust, beam contact orb, beam muzzle flare, charge orb and arcs were all
 * drawing nothing, with every instance in the right place and every alpha live.
 *
 * The sign of one dot product is the whole test.
 */
describe("full billboard", () => {
  const CAMERAS = [
    new Vector3(0, 0, 0),
    new Vector3(0, 12, 0),
    new Vector3(0, -12, 0),
    new Vector3(-4, 1.7, 9),
    new Vector3(0.001, 1, 0.001),
  ];
  const POINTS = [
    new Vector3(3, 1, 0),
    new Vector3(0, 1, -7),
    new Vector3(-2, 4, 5),
    new Vector3(0, 0, 0),
  ];

  test("the quad's front face points at the camera", () => {
    const bad: string[] = [];
    for (const cam of CAMERAS) {
      for (const p of POINTS) {
        const toCamera = new Vector3().subVectors(cam, p);
        if (toCamera.lengthSq() < 1e-8) continue;
        toCamera.normalize();
        faceCamera(p, cam, q);
        const [, , z] = columns(q);
        // Exactly at the camera, not merely on the correct side: a full
        // billboard has no axis constraining it.
        if (z.dot(toCamera) < 1 - 1e-6) {
          bad.push(`cam ${cam.toArray()} → ${p.toArray()}: dot ${z.dot(toCamera).toFixed(4)}`);
        }
      }
    }
    expect(bad).toEqual([]);
  });

  test("the basis is orthonormal at any camera distance", () => {
    const bad: string[] = [];
    for (const distance of [0.1, 1, 10, 100, 1000]) {
      const cam = new Vector3(0.3, 0.9, -0.31).normalize().multiplyScalar(distance);
      faceCamera(new Vector3(0, 0, 0), cam, q);
      const [x, y, z] = columns(q);
      for (const [label, v] of [["x", x], ["y", y], ["z", z]] as const) {
        if (Math.abs(v.length() - 1) > 1e-6) bad.push(`@${distance} ${label} ${v.length()}`);
      }
      if (Math.abs(x.dot(y)) > 1e-6 || Math.abs(x.dot(z)) > 1e-6 || Math.abs(y.dot(z)) > 1e-6) {
        bad.push(`@${distance} not perpendicular`);
      }
    }
    expect(bad).toEqual([]);
  });

  /**
   * Straight up and straight down are the singular cases for a +y `up`, and
   * they are the ones a smoke cloud sits in — you look down at it from a
   * balcony. A NaN here takes the whole InstancedMesh off screen.
   */
  test("looking straight along +y still gives a valid rotation", () => {
    for (const cam of [new Vector3(0, 9, 0), new Vector3(0, -9, 0)]) {
      faceCamera(new Vector3(0, 0, 0), cam, q);
      const [x, y, z] = columns(q);
      for (const v of [x, y, z]) {
        expect(Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z)).toBe(true);
        expect(Math.abs(v.length() - 1)).toBeLessThan(1e-6);
      }
      expect(z.dot(new Vector3().subVectors(cam, new Vector3()).normalize())).toBeGreaterThan(0.999);
    }
  });

  /** Roll spins the quad about its own facing axis and must not tilt it off. */
  test("roll keeps the face on the camera", () => {
    const cam = new Vector3(2, 3, -4);
    const p = new Vector3(-1, 0.5, 2);
    const toCamera = new Vector3().subVectors(cam, p).normalize();
    for (const roll of [0, 0.7, Math.PI, -2.4, 6.1]) {
      faceCamera(p, cam, q, roll);
      const [x, , z] = columns(q);
      expect(z.dot(toCamera)).toBeGreaterThan(1 - 1e-6);
      expect(Math.abs(x.length() - 1)).toBeLessThan(1e-6);
    }
    // And it actually rolls: a half turn must move the long axis.
    faceCamera(p, cam, q, 0);
    const [x0] = columns(q);
    faceCamera(p, cam, q, Math.PI);
    const [x1] = columns(q);
    expect(x0.dot(x1)).toBeLessThan(-0.999);
  });
});
