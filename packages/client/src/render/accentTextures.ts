/**
 * The muzzle flash, as the three-stop ramp the references actually show.
 *
 * art-direction §4: "The muzzle flash is a *three-stop ramp*, not one colour:
 * near-white core, saturated amber mid, dark amber outer. **A single-colour
 * flash is the most common way this look fails.** The press kit shows the ramp
 * clearly and it is the whole reason its fire reads as hot rather than orange."
 *
 * M1 drew the flash as one quad of `#ffd9a8` — a value that appears in no
 * reference and was chosen by eye. That was the right call at the time (M1 is
 * netcode and feel, and the composite that makes a flash read did not exist
 * yet) and it is the wrong call now that the accent layer and the bloom do.
 *
 * Built as a texture rather than as a shader because it has to ride on an
 * InstancedMesh: a ShaderMaterial would need three's instancing chunks
 * hand-wired, and this is a radial ramp — a 64×64 lookup is exact for it and
 * costs one upload at startup instead of per-pixel maths on every flash.
 *
 * Generated from `ACCENT` rather than from literals so that the palette stays
 * the single source of the numbers, and so `art.test.ts` failing on a changed
 * hex means this changed too.
 */

import { ACCENT, hexToRgb } from "@steel/shared";
import { ClampToEdgeWrapping, DataTexture, LinearFilter, RGBAFormat, SRGBColorSpace } from "three";

const SIZE = 64;

/** Where each stop of the ramp sits, as a fraction of the quad's radius. */
const CORE_EDGE = 0.22;
const MID_EDGE = 0.52;

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/**
 * A radial three-stop ramp: core → mid → outer → nothing.
 *
 * Alpha falls to zero at the quad's edge so the flash has no visible boundary.
 * The material is additive, so alpha here is really "how much light", and a
 * hard edge on additive geometry is the other classic way this reads wrong.
 */
export function makeMuzzleFlashTexture(): DataTexture {
  const core = hexToRgb(ACCENT.muzzleCore);
  const mid = hexToRgb(ACCENT.muzzleMid);
  const outer = hexToRgb(ACCENT.muzzleOuter);
  const data = new Uint8Array(SIZE * SIZE * 4);

  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      // Distance from centre in 0..1 at the edge midpoint.
      const dx = (x + 0.5) / SIZE - 0.5;
      const dy = (y + 0.5) / SIZE - 0.5;
      const r = Math.sqrt(dx * dx + dy * dy) * 2;

      let rgb: [number, number, number];
      let alpha: number;
      if (r <= CORE_EDGE) {
        rgb = core;
        alpha = 1;
      } else if (r <= MID_EDGE) {
        const t = (r - CORE_EDGE) / (MID_EDGE - CORE_EDGE);
        rgb = [lerp(core[0], mid[0], t), lerp(core[1], mid[1], t), lerp(core[2], mid[2], t)];
        alpha = 1;
      } else if (r <= 1) {
        const t = (r - MID_EDGE) / (1 - MID_EDGE);
        rgb = [lerp(mid[0], outer[0], t), lerp(mid[1], outer[1], t), lerp(mid[2], outer[2], t)];
        // Quadratic falloff on the outer stop. Linear leaves a visible disc.
        alpha = (1 - t) * (1 - t);
      } else {
        rgb = outer;
        alpha = 0;
      }

      const o = (y * SIZE + x) * 4;
      data[o] = Math.round(rgb[0] * 255);
      data[o + 1] = Math.round(rgb[1] * 255);
      data[o + 2] = Math.round(rgb[2] * 255);
      data[o + 3] = Math.round(alpha * 255);
    }
  }

  const texture = new DataTexture(data, SIZE, SIZE, RGBAFormat);
  // Linear, not nearest: this is the one thing in the frame that SHOULD be
  // smooth. It is a light source, and it is about to be blurred by the bloom
  // anyway — the pixel-art discipline is about the world, not about a flash
  // that lasts 45 ms.
  texture.minFilter = LinearFilter;
  texture.magFilter = LinearFilter;
  texture.wrapS = ClampToEdgeWrapping;
  texture.wrapT = ClampToEdgeWrapping;
  texture.colorSpace = SRGBColorSpace;
  texture.needsUpdate = true;
  return texture;
}
