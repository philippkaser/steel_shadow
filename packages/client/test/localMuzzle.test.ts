/**
 * Where the local player's own rounds are drawn from.
 *
 * The bug this exists to prevent has no error, no warning and no wrong number
 * anywhere: the beam was 27 m long, at alpha 1.0, on the accent layer, in the
 * frustum, drawn every frame — and completely invisible, because a quad rolled
 * about an axis that points down the view direction is seen edge-on and a plane
 * seen edge-on projects to a line of zero width. Every shot the local player
 * takes points down the view direction by construction, so this was true of
 * every tracer and every beam the player ever fired at themselves.
 *
 * The test is therefore not "is the muzzle at some position" — it is the
 * property that failed: **the drawn line must have screen-space extent.** These
 * assertions project the line's two endpoints through a real camera and measure
 * how far apart they land. A regression that put the origin back on the eye ray
 * drives that separation to zero, which is exactly what a person sees.
 */

import { beforeEach, describe, expect, test } from "bun:test";
import { PerspectiveCamera, Vector3 } from "three";
import { feel } from "../src/feel/config.ts";
import { localMuzzle, localShotLine } from "../src/render/localMuzzle.ts";

const origin = new Vector3();
const direction = new Vector3();
const muzzle = new Vector3();

/** A pistol-ish pose: 13 cm right, 12 cm down, model centred 32 cm out. */
function setPose(restX: number, restY: number, restZ: number, length: number): void {
  feel.view.vmRestX = restX;
  feel.view.vmRestY = restY;
  feel.view.vmRestZ = restZ;
  feel.view.vmModelLengthMetres = length;
}

/** Screen position in normalised device coordinates, or null if behind. */
function project(camera: PerspectiveCamera, point: Vector3): { x: number; y: number } | null {
  const v = point.clone().project(camera);
  const behind = point.clone().applyMatrix4(camera.matrixWorldInverse).z > 0;
  return behind ? null : { x: v.x, y: v.y };
}

function makeCamera(): PerspectiveCamera {
  const camera = new PerspectiveCamera(90, 16 / 9, 0.1, 400);
  camera.position.set(-8, 1.64, 12);
  camera.updateMatrixWorld(true);
  camera.updateProjectionMatrix();
  return camera;
}

describe("localMuzzle", () => {
  beforeEach(() => setPose(0.13, -0.12, -0.32, 0.22));

  test("sits at the far end of the model, in world space", () => {
    const camera = makeCamera();
    localMuzzle(camera.matrixWorld, muzzle);
    // The camera looks down -Z by default, so view space is world space here.
    expect(muzzle.x).toBeCloseTo(-8 + 0.13, 6);
    expect(muzzle.y).toBeCloseTo(1.64 - 0.12, 6);
    // restZ - length/2: the model straddles its rest point.
    expect(muzzle.z).toBeCloseTo(12 - 0.32 - 0.11, 6);
  });

  test("follows the camera's rotation, not just its position", () => {
    const camera = makeCamera();
    camera.rotateY(Math.PI / 2); // now looking down -X
    camera.updateMatrixWorld(true);
    localMuzzle(camera.matrixWorld, muzzle);
    // The 43 cm of forward offset has moved onto the world X axis.
    expect(muzzle.x).toBeCloseTo(-8 - 0.43, 6);
    expect(muzzle.z).toBeCloseTo(12 - 0.13, 6);
  });

  test("a longer weapon reaches further forward", () => {
    const camera = makeCamera();
    setPose(0.18, -0.18, -0.78, 1.12);
    localMuzzle(camera.matrixWorld, muzzle);
    expect(muzzle.z).toBeCloseTo(12 - 0.78 - 0.56, 6);
  });
});

describe("localShotLine", () => {
  beforeEach(() => setPose(0.13, -0.12, -0.32, 0.22));

  test("runs from the muzzle to the point the round reached", () => {
    const camera = makeCamera();
    const length = localShotLine(camera.matrixWorld, -8, 1.64, 12, 0, 0, -1, 28, origin, direction);

    localMuzzle(camera.matrixWorld, muzzle);
    expect(origin.distanceTo(muzzle)).toBeCloseTo(0, 6);

    // The far end is the impact point on the EYE ray — the shot is still
    // resolved from the eye, this only changes where the streak is drawn.
    const far = origin.clone().addScaledVector(direction, length);
    expect(far.x).toBeCloseTo(-8, 5);
    expect(far.y).toBeCloseTo(1.64, 5);
    expect(far.z).toBeCloseTo(12 - 28, 5);
  });

  test("direction is unit length", () => {
    const camera = makeCamera();
    localShotLine(camera.matrixWorld, -8, 1.64, 12, 0, 0, -1, 28, origin, direction);
    expect(direction.length()).toBeCloseTo(1, 6);
  });

  /**
   * THE regression test. Both endpoints projected; they must land in visibly
   * different places. Anchored at the eye they land on the same pixel.
   */
  test("the drawn line has screen-space extent", () => {
    const camera = makeCamera();
    const length = localShotLine(camera.matrixWorld, -8, 1.64, 12, 0, 0, -1, 28, origin, direction);
    const near = project(camera, origin);
    const far = project(camera, origin.clone().addScaledVector(direction, length));
    expect(near).not.toBeNull();
    expect(far).not.toBeNull();
    const separation = Math.hypot(near!.x - far!.x, near!.y - far!.y);
    // NDC spans [-1, 1], so 0.2 is a tenth of the frame. The eye-anchored
    // version measures ~0.000 here.
    expect(separation).toBeGreaterThan(0.2);
  });

  test("the eye-anchored line it replaced had none", () => {
    const camera = makeCamera();
    // What the code used to do: origin = eye, direction = the shot.
    const near = project(camera, new Vector3(-8, 1.64, 12 - 0.9));
    const far = project(camera, new Vector3(-8, 1.64, 12 - 28));
    expect(Math.hypot(near!.x - far!.x, near!.y - far!.y)).toBeCloseTo(0, 6);
  });

  test("every weapon's line has extent, not just the short ones", () => {
    const camera = makeCamera();
    const poses: [string, number, number, number, number][] = [
      ["vk9", 0.13, -0.12, -0.32, 0.22],
      ["wsp4", 0.16, -0.15, -0.5, 0.58],
      ["kr7", 0.17, -0.16, -0.64, 0.86],
      ["plr3", 0.17, -0.16, -0.68, 0.94],
      ["arc90", 0.18, -0.18, -0.78, 1.12],
    ];
    for (const [name, x, y, z, len] of poses) {
      setPose(x, y, z, len);
      const length = localShotLine(camera.matrixWorld, -8, 1.64, 12, 0, 0, -1, 28, origin, direction);
      const near = project(camera, origin);
      const far = project(camera, origin.clone().addScaledVector(direction, length));
      expect(near, name).not.toBeNull();
      const separation = Math.hypot(near!.x - far!.x, near!.y - far!.y);
      expect(separation, name).toBeGreaterThan(0.1);
    }
  });

  test("a point-blank shot degrades to the shot's own direction", () => {
    const camera = makeCamera();
    setPose(0.13, -0.12, -0.32, 0.22);
    // The round stopped 10 cm out — inside the muzzle.
    const length = localShotLine(camera.matrixWorld, -8, 1.64, 12, 0, 0, -1, 0.1, origin, direction);
    expect(Number.isFinite(length)).toBe(true);
    expect(direction.length()).toBeCloseTo(1, 6);
  });

  test("the muzzle is on the gun's side of the screen, not the middle", () => {
    const camera = makeCamera();
    localMuzzle(camera.matrixWorld, muzzle);
    const p = project(camera, muzzle)!;
    // Right and low: the gun is held in the right hand and below the eyeline.
    expect(p.x).toBeGreaterThan(0.1);
    expect(p.y).toBeLessThan(-0.1);
  });
});
