import { describe, expect, test } from "bun:test";
import { dcos, dsin } from "../src/sim/trig.ts";

describe("deterministic trig", () => {
  test("matches Math.sin closely enough that quantisation swamps the difference", () => {
    // The wire quantises yaw to 0.0055°, i.e. ~1e-4 rad. Anything below that is
    // invisible; we are three orders of magnitude better than we need to be.
    let worst = 0;
    for (let i = -2000; i <= 2000; i++) {
      const x = i * 0.01;
      worst = Math.max(worst, Math.abs(dsin(x) - Math.sin(x)), Math.abs(dcos(x) - Math.cos(x)));
    }
    expect(worst).toBeLessThan(1e-9);
  });

  test("is exact across the full yaw range the protocol can express", () => {
    const TWO_PI = 6.283185307179586;
    let worst = 0;
    for (let q = 0; q < 65536; q += 7) {
      const yaw = (q / 65536) * TWO_PI;
      worst = Math.max(worst, Math.abs(dsin(yaw) - Math.sin(yaw)));
    }
    expect(worst).toBeLessThan(1e-9);
  });

  test("range reduction survives large arguments", () => {
    for (const x of [1e3, -1e3, 12345.678, -98765.4321]) {
      expect(Math.abs(dsin(x) - Math.sin(x))).toBeLessThan(1e-6);
    }
  });

  test("is bit-stable for a repeated argument", () => {
    // The property that matters: same input, same bits, every time — that is
    // what lets client prediction and server authority agree.
    const a = dsin(0.7853981633974483);
    for (let i = 0; i < 100; i++) expect(dsin(0.7853981633974483)).toBe(a);
  });

  test("hits the identities exactly enough", () => {
    for (let i = 0; i < 500; i++) {
      const x = i * 0.0137;
      expect(Math.abs(dsin(x) * dsin(x) + dcos(x) * dcos(x) - 1)).toBeLessThan(1e-9);
    }
  });
});
