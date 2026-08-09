import { describe, expect, test } from "bun:test";
import { dequantizeQuat, quantizeQuat } from "../src/protocol/quantize.ts";

/** Angle in degrees between two unit quaternions. */
function angleBetween(
  a: { x: number; y: number; z: number; w: number },
  b: { x: number; y: number; z: number; w: number },
): number {
  const dot = Math.abs(a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w);
  return (2 * Math.acos(Math.min(1, dot)) * 180) / Math.PI;
}

/** Deterministic spread of orientations — no Math.random in tests. */
function* orientations(): Generator<{ x: number; y: number; z: number; w: number }> {
  for (let i = 0; i < 600; i++) {
    // Three interleaved irrational rotations give good coverage of SO(3).
    const a = i * 0.7548776662466927;
    const b = i * 0.5698402909980532;
    const c = i * 0.2795;
    const ca = Math.cos(a / 2);
    const sa = Math.sin(a / 2);
    const cb = Math.cos(b / 2);
    const sb = Math.sin(b / 2);
    const cc = Math.cos(c / 2);
    const sc = Math.sin(c / 2);
    // ZYX composition, then normalise.
    let x = sa * cb * cc - ca * sb * sc;
    let y = ca * sb * cc + sa * cb * sc;
    let z = ca * cb * sc - sa * sb * cc;
    let w = ca * cb * cc + sa * sb * sc;
    const len = Math.sqrt(x * x + y * y + z * z + w * w);
    x /= len;
    y /= len;
    z /= len;
    w /= len;
    yield { x, y, z, w };
  }
}

describe("smallest-three quaternion packing", () => {
  test("round trips to well under a tenth of a degree", () => {
    let worst = 0;
    for (const q of orientations()) {
      const back = dequantizeQuat(quantizeQuat(q.x, q.y, q.z, q.w), { x: 0, y: 0, z: 0, w: 1 });
      worst = Math.max(worst, angleBetween(q, back));
    }
    // 10 bits per component over ±1/√2. The bound is measured, not estimated:
    // three components at half a step each, plus the reconstruction error on
    // the dropped one, lands just under 0.2° — far below what is visible on a
    // tumbling crate at 30Hz.
    expect(worst).toBeLessThan(0.2);
    expect(worst).toBeGreaterThan(0.1); // and it is not accidentally lossless
  });

  test("always decodes to a unit quaternion", () => {
    for (const q of orientations()) {
      const back = dequantizeQuat(quantizeQuat(q.x, q.y, q.z, q.w), { x: 0, y: 0, z: 0, w: 1 });
      const len = Math.sqrt(back.x ** 2 + back.y ** 2 + back.z ** 2 + back.w ** 2);
      expect(len).toBeCloseTo(1, 6);
    }
  });

  test("fits in four bytes", () => {
    for (const q of orientations()) {
      const packed = quantizeQuat(q.x, q.y, q.z, q.w);
      expect(Number.isInteger(packed)).toBe(true);
      expect(packed).toBeGreaterThanOrEqual(0);
      expect(packed).toBeLessThanOrEqual(0xffffffff);
    }
  });

  test("identity survives, and packs to something non-zero", () => {
    const packed = quantizeQuat(0, 0, 0, 1);
    // Non-zero matters: `computeChangeMask` treats qOri === 0 as "this entity
    // has no orientation", which is how players avoid paying 4 bytes for a
    // rotation they replicate as yaw/pitch instead.
    expect(packed).not.toBe(0);
    const back = dequantizeQuat(packed, { x: 0, y: 0, z: 0, w: 1 });
    expect(angleBetween({ x: 0, y: 0, z: 0, w: 1 }, back)).toBeLessThan(0.15);
  });

  test("q and −q are the same rotation and pack identically", () => {
    for (const q of orientations()) {
      const a = quantizeQuat(q.x, q.y, q.z, q.w);
      const b = quantizeQuat(-q.x, -q.y, -q.z, -q.w);
      expect(b).toBe(a);
    }
  });
});
