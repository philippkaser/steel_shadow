import { describe, expect, test } from "bun:test";
import { Rng, hash32 } from "../src/sim/rng.ts";

describe("seeded rng", () => {
  test("the same seed replays the same stream", () => {
    const a = new Rng(12345);
    const b = new Rng(12345);
    for (let i = 0; i < 1000; i++) expect(b.u32()).toBe(a.u32());
  });

  test("adjacent seeds are not correlated", () => {
    // splitmix expansion exists so that seeding from entity id + tick does not
    // hand out near-identical streams to neighbouring entities.
    const a = new Rng(1);
    const b = new Rng(2);
    let same = 0;
    for (let i = 0; i < 500; i++) if (a.u32() === b.u32()) same++;
    expect(same).toBe(0);
  });

  test("floats stay in [0,1) and spread evenly", () => {
    const rng = new Rng(0xbeef);
    const buckets = new Array(10).fill(0);
    const n = 100000;
    for (let i = 0; i < n; i++) {
      const v = rng.float();
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
      buckets[Math.floor(v * 10)]!++;
    }
    for (const b of buckets) expect(Math.abs(b - n / 10) / (n / 10)).toBeLessThan(0.05);
  });

  test("int(n) stays in range", () => {
    const rng = new Rng(7);
    for (let i = 0; i < 10000; i++) {
      const v = rng.int(13);
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(13);
    }
  });

  test("hash32 is stable and well mixed", () => {
    expect(hash32(1, 2, 3)).toBe(hash32(1, 2, 3));
    expect(hash32(1, 2, 3)).not.toBe(hash32(1, 2, 4));
    const seen = new Set<number>();
    for (let i = 0; i < 5000; i++) seen.add(hash32(i));
    expect(seen.size).toBe(5000);
  });
});
