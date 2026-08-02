/**
 * Wire quantisation. ONE definition per quantity, used by both sides.
 *
 * The client must run its own inputs through `quantizeYaw`/`dequantizeYaw` (and
 * the move axes through `quantizeMoveAxis`) BEFORE predicting with them, so it
 * predicts from exactly the values the server will decode. If it predicts from
 * raw mouse deltas and the server integrates the rounded ones, every tick
 * produces a small correction and the fix looks like a netcode bug.
 *
 * Precision figures below are the ones in architecture.md §5.1 and are asserted
 * in the protocol tests.
 */

import {
  MAX_SPEED,
  TICK_MS,
  WORLD_MAX_XZ,
  WORLD_MAX_Y,
  WORLD_MIN_XZ,
  WORLD_MIN_Y,
} from "../sim/constants.ts";

const U16_MAX = 65535;
const I16_MAX = 32767;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** Position X/Z: u16 over −256…+256 m → 7.81 mm. */
export function quantizePosXZ(v: number): number {
  const t = (clamp(v, WORLD_MIN_XZ, WORLD_MAX_XZ) - WORLD_MIN_XZ) / (WORLD_MAX_XZ - WORLD_MIN_XZ);
  return Math.round(t * U16_MAX);
}
export function dequantizePosXZ(q: number): number {
  return WORLD_MIN_XZ + (q / U16_MAX) * (WORLD_MAX_XZ - WORLD_MIN_XZ);
}

/** Position Y: u16 over −64…+192 m → 3.91 mm. */
export function quantizePosY(v: number): number {
  const t = (clamp(v, WORLD_MIN_Y, WORLD_MAX_Y) - WORLD_MIN_Y) / (WORLD_MAX_Y - WORLD_MIN_Y);
  return Math.round(t * U16_MAX);
}
export function dequantizePosY(q: number): number {
  return WORLD_MIN_Y + (q / U16_MAX) * (WORLD_MAX_Y - WORLD_MIN_Y);
}

/** Velocity: i16 over ±128 m/s → 3.91 mm/s. */
export function quantizeVel(v: number): number {
  return Math.round((clamp(v, -MAX_SPEED, MAX_SPEED) / MAX_SPEED) * I16_MAX);
}
export function dequantizeVel(q: number): number {
  return (q / I16_MAX) * MAX_SPEED;
}

const TWO_PI = 6.283185307179586;
const HALF_PI = 1.5707963267948966;

/** Yaw: u16 over 0…2π, wrapping → 0.0055°. */
export function quantizeYaw(rad: number): number {
  let t = rad / TWO_PI;
  t -= Math.floor(t);
  return Math.round(t * 65536) & U16_MAX;
}
export function dequantizeYaw(q: number): number {
  return (q / 65536) * TWO_PI;
}

/** Pitch: i16 over ±π/2 → 0.0027°. */
export function quantizePitch(rad: number): number {
  return Math.round((clamp(rad, -HALF_PI, HALF_PI) / HALF_PI) * I16_MAX);
}
export function dequantizePitch(q: number): number {
  return (q / I16_MAX) * HALF_PI;
}

/** Move axis: i8 over −1…1. */
export function quantizeMoveAxis(v: number): number {
  return Math.round(clamp(v, -1, 1) * 127);
}
export function dequantizeMoveAxis(q: number): number {
  return clamp(q / 127, -1, 1);
}

/** Normalised scalar: u8 over 0…1 → 1/255. */
export function quantizeUnit(v: number): number {
  return Math.round(clamp(v, 0, 1) * 255);
}
export function dequantizeUnit(q: number): number {
  return q / 255;
}

/** Sub-tick offset: u8 over 0…TICK_MS → 0.13 ms. See architecture.md §3. */
export function quantizeSubtick(ms: number): number {
  return Math.round((clamp(ms, 0, TICK_MS) / TICK_MS) * 255);
}
export function dequantizeSubtick(q: number): number {
  return (q / 255) * TICK_MS;
}

/**
 * Unit direction: octahedral, i16 × 2, ≈0.005°.
 * Cheaper and more uniform than two angles, and has no pole singularity.
 */
export interface OctPair {
  a: number;
  b: number;
}

const octScratch: OctPair = { a: 0, b: 0 };

export function encodeOct(x: number, y: number, z: number, out: OctPair = octScratch): OctPair {
  const l1 = Math.abs(x) + Math.abs(y) + Math.abs(z);
  const inv = l1 > 0 ? 1 / l1 : 0;
  let px = x * inv;
  let pz = z * inv;
  if (y < 0) {
    const ox = (1 - Math.abs(pz)) * (px >= 0 ? 1 : -1);
    const oz = (1 - Math.abs(px)) * (pz >= 0 ? 1 : -1);
    px = ox;
    pz = oz;
  }
  out.a = Math.round(clamp(px, -1, 1) * I16_MAX);
  out.b = Math.round(clamp(pz, -1, 1) * I16_MAX);
  return out;
}

export interface Vec3Out {
  x: number;
  y: number;
  z: number;
}

const decodeScratch: Vec3Out = { x: 0, y: 0, z: 0 };

export function decodeOct(a: number, b: number, out: Vec3Out = decodeScratch): Vec3Out {
  let x = a / I16_MAX;
  let z = b / I16_MAX;
  let y = 1 - (Math.abs(x) + Math.abs(z));
  if (y < 0) {
    const ox = (1 - Math.abs(z)) * (x >= 0 ? 1 : -1);
    const oz = (1 - Math.abs(x)) * (z >= 0 ? 1 : -1);
    x = ox;
    z = oz;
  }
  const len = Math.sqrt(x * x + y * y + z * z);
  const inv = len > 0 ? 1 / len : 0;
  out.x = x * inv;
  out.y = y * inv;
  out.z = z * inv;
  return out;
}
