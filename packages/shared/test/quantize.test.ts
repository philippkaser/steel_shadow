import { describe, expect, test } from "bun:test";
import {
  decodeOct,
  dequantizeMoveAxis,
  dequantizePitch,
  dequantizePosXZ,
  dequantizePosY,
  dequantizeSubtick,
  dequantizeVel,
  dequantizeYaw,
  encodeOct,
  quantizeMoveAxis,
  quantizePitch,
  quantizePosXZ,
  quantizePosY,
  quantizeSubtick,
  quantizeVel,
  quantizeYaw,
} from "../src/protocol/quantize.ts";
import { TICK_MS } from "../src/sim/constants.ts";

const HALF_PI = 1.5707963267948966;
const TWO_PI = 6.283185307179586;

/**
 * These assert the precision figures published in architecture.md §5.1. If one
 * of them fails, either a range constant moved or the table is now a lie.
 */
describe("quantisation precision matches the documented table", () => {
  test("position X/Z: u16 over ±256m → 7.81mm", () => {
    let worst = 0;
    for (let v = -256; v <= 256; v += 0.37) {
      worst = Math.max(worst, Math.abs(dequantizePosXZ(quantizePosXZ(v)) - v));
    }
    expect(worst).toBeLessThanOrEqual(0.00782 / 2 + 1e-9);
  });

  test("position Y: u16 over −64…192m → 3.91mm", () => {
    let worst = 0;
    for (let v = -64; v <= 192; v += 0.19) {
      worst = Math.max(worst, Math.abs(dequantizePosY(quantizePosY(v)) - v));
    }
    expect(worst).toBeLessThanOrEqual(0.00391 / 2 + 1e-9);
  });

  test("velocity: i16 over ±128 m/s → 3.91mm/s", () => {
    let worst = 0;
    for (let v = -128; v <= 128; v += 0.11) {
      worst = Math.max(worst, Math.abs(dequantizeVel(quantizeVel(v)) - v));
    }
    expect(worst).toBeLessThanOrEqual(0.00391 / 2 + 1e-9);
  });

  test("yaw: u16 over 0…2π → 0.0055°", () => {
    let worstDeg = 0;
    for (let i = 0; i < 5000; i++) {
      const v = (i / 5000) * TWO_PI;
      const err = Math.abs(dequantizeYaw(quantizeYaw(v)) - v);
      worstDeg = Math.max(worstDeg, (err * 180) / Math.PI);
    }
    expect(worstDeg).toBeLessThanOrEqual(0.0055);
  });

  test("pitch: i16 over ±π/2 → 0.0027°", () => {
    let worstDeg = 0;
    for (let i = -2500; i <= 2500; i++) {
      const v = (i / 2500) * HALF_PI;
      const err = Math.abs(dequantizePitch(quantizePitch(v)) - v);
      worstDeg = Math.max(worstDeg, (err * 180) / Math.PI);
    }
    expect(worstDeg).toBeLessThanOrEqual(0.0028);
  });

  test("sub-tick offset: u8 over one tick → 0.13ms", () => {
    let worst = 0;
    for (let ms = 0; ms <= TICK_MS; ms += 0.01) {
      worst = Math.max(worst, Math.abs(dequantizeSubtick(quantizeSubtick(ms)) - ms));
    }
    expect(worst).toBeLessThanOrEqual(0.14);
  });
});

describe("quantisation edge cases", () => {
  test("clamps rather than wrapping at the world bounds", () => {
    expect(quantizePosXZ(-9999)).toBe(0);
    expect(quantizePosXZ(9999)).toBe(65535);
    expect(quantizePosY(-9999)).toBe(0);
    expect(quantizePosY(9999)).toBe(65535);
    // A wrap here would teleport a player from one side of the map to the other.
    expect(dequantizePosXZ(quantizePosXZ(9999))).toBeCloseTo(256, 5);
  });

  test("yaw wraps instead of clamping — it is an angle, not a position", () => {
    expect(quantizeYaw(0)).toBe(quantizeYaw(TWO_PI));
    expect(quantizeYaw(-0.5)).toBe(quantizeYaw(TWO_PI - 0.5));
    expect(quantizeYaw(100 * TWO_PI + 1)).toBe(quantizeYaw(1));
  });

  test("pitch clamps at the poles", () => {
    expect(dequantizePitch(quantizePitch(10))).toBeCloseTo(HALF_PI, 4);
    expect(dequantizePitch(quantizePitch(-10))).toBeCloseTo(-HALF_PI, 4);
  });

  test("move axes survive the i8 round trip", () => {
    for (const v of [-1, -0.7071067811865476, 0, 0.5, 0.7071067811865476, 1]) {
      expect(dequantizeMoveAxis(quantizeMoveAxis(v))).toBeCloseTo(v, 2);
    }
  });

  test("octahedral directions stay unit and accurate", () => {
    let worstDeg = 0;
    for (let i = 0; i < 400; i++) {
      // Deterministic spiral over the sphere — no Math.random in tests either.
      const t = i / 400;
      const y = 1 - 2 * t;
      const r = Math.sqrt(Math.max(0, 1 - y * y));
      const phi = i * 2.399963229728653;
      const x = r * Math.cos(phi);
      const z = r * Math.sin(phi);

      const oct = encodeOct(x, y, z);
      const d = decodeOct(oct.a, oct.b, { x: 0, y: 0, z: 0 });
      const len = Math.sqrt(d.x * d.x + d.y * d.y + d.z * d.z);
      expect(len).toBeCloseTo(1, 5);
      const dot = Math.min(1, Math.max(-1, x * d.x + y * d.y + z * d.z));
      worstDeg = Math.max(worstDeg, (Math.acos(dot) * 180) / Math.PI);
    }
    expect(worstDeg).toBeLessThan(0.02);
  });
});
