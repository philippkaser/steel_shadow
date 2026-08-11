/**
 * What an explosion does, and how a thrown body flies.
 *
 * Both are pure arithmetic over data, which is the whole reason they are in
 * `shared/sim/` rather than inside the server's throwable manager: the numbers
 * people argue about — "does backing off work", "does a grenade bounce or
 * stick" — are testable without a raid, a socket or a clock.
 */

import { describe, expect, test } from "bun:test";
import {
  StaticAabbWorld,
  createProjectileState,
  explosionDamage,
  explosionImpulse,
  explosionTrauma,
  makeExplosionSpec,
  stepProjectile,
  steerTowards,
  type Aabb,
  type ProjectileMaterial,
} from "@steel/shared";

const SPEC = makeExplosionSpec(120, 2, 6, 170, 0.9);

describe("explosion falloff", () => {
  test("is flat inside the lethal radius and zero outside the outer one", () => {
    expect(explosionDamage(SPEC, 0)).toBe(120);
    expect(explosionDamage(SPEC, 1.99)).toBe(120);
    expect(explosionDamage(SPEC, 6)).toBe(0);
    expect(explosionDamage(SPEC, 60)).toBe(0);
  });

  test("falls off with the SQUARE, so backing off actually works", () => {
    // Halfway out from the lethal edge, a linear curve would still be doing
    // half damage. Squared does a quarter, which is the difference between a
    // grenade that punishes standing near it and one that punishes being in
    // the same room.
    const mid = explosionDamage(SPEC, 4);
    expect(mid).toBeCloseTo(120 * 0.25, 5);
    expect(mid).toBeLessThan(120 * 0.5);
  });

  test("momentum and trauma ride the same curve as the damage", () => {
    for (const d of [0, 1, 2.5, 4, 5.5]) {
      const frac = explosionDamage(SPEC, d) / SPEC.damage;
      expect(explosionImpulse(SPEC, d)).toBeCloseTo(SPEC.impulseNs * frac, 5);
      expect(explosionTrauma(SPEC, d)).toBeCloseTo(SPEC.trauma * frac, 5);
    }
  });

  test("trauma never exceeds 1, whatever the spec says", () => {
    // `shake = trauma²`; above 1 the camera leaves the building.
    const loud = makeExplosionSpec(100, 1, 4, 0, 1);
    expect(explosionTrauma(loud, 0)).toBeLessThanOrEqual(1);
  });
});

// --- projectiles -----------------------------------------------------------

const FLOOR: Aabb = { minX: -50, minY: -1, minZ: -50, maxX: 50, maxY: 0, maxZ: 50 };
const WALL: Aabb = { minX: 4, minY: 0, minZ: -50, maxX: 5, maxY: 6, maxZ: 50 };
const world = new StaticAabbWorld([FLOOR, WALL]);

function material(over: Partial<ProjectileMaterial> = {}): ProjectileMaterial {
  return {
    radius: 0.09,
    gravity: 22,
    restitution: 0.35,
    friction: 0.55,
    dragPerSec: 0.2,
    restSpeed: 0.7,
    sticky: false,
    ...over,
  };
}

/** Run a body until it rests or the ticks run out. Returns ticks elapsed. */
function settle(s: ReturnType<typeof createProjectileState>, m: ProjectileMaterial, max = 600): number {
  for (let i = 0; i < max; i++) {
    stepProjectile(s, m, world, 1 / 30);
    if (s.resting) return i;
  }
  return max;
}

describe("a thrown body", () => {
  test("falls, bounces and comes to rest ON the floor", () => {
    const s = createProjectileState();
    s.x = 0;
    s.y = 3;
    s.z = 0;
    const m = material();
    const ticks = settle(s, m);
    expect(ticks).toBeLessThan(600);
    expect(s.resting).toBe(true);
    // On the floor, not through it: the sweep is against boxes expanded by the
    // radius, so a resting body's centre sits one radius above the surface.
    expect(s.y).toBeGreaterThan(m.radius * 0.9);
    expect(s.y).toBeLessThan(m.radius + 0.05);
  });

  test("BOUNCES rather than sliding — the movement solver's job is different", () => {
    const s = createProjectileState();
    s.x = 0;
    s.y = 2;
    s.z = 0;
    const m = material({ restitution: 0.8, restSpeed: 0.01 });
    // Down to the floor and back up. A slide solver would leave vy at 0.
    for (let i = 0; i < 40; i++) {
      stepProjectile(s, m, world, 1 / 30);
      if (s.hits > 0) break;
    }
    expect(s.hits).toBeGreaterThan(0);
    expect(s.vy).toBeGreaterThan(0);
  });

  test("restitution 0 sticks where it lands — which is what a mine wants", () => {
    const s = createProjectileState();
    s.x = 0;
    s.y = 2;
    s.z = 0;
    const m = material({ restitution: 0, friction: 0.1, restSpeed: 1.2 });
    settle(s, m);
    expect(s.resting).toBe(true);
    // And it never left the ground again after the first contact.
    expect(s.y).toBeLessThan(m.radius + 0.05);
  });

  /**
   * `sticky`, and why `restitution: 0` was not already it.
   *
   * Those two numbers cancel the velocity the body had AT the contact. Gravity
   * is then applied at the top of the next step, so a body against a vertical
   * surface immediately starts falling down it and `restSpeed` only catches it
   * once it has slid. For a mine that is the difference between a tripwire
   * across a doorway and one shining up out of the corner.
   */
  test("a sticky body stops dead on a WALL and stays at the height it hit", () => {
    const s = createProjectileState();
    s.x = 0;
    s.y = 3;
    s.z = 0;
    s.vx = 22;
    const m = material({ restitution: 0, friction: 0, restSpeed: 1.2, sticky: true });
    // Long enough that a sliding body would be on the floor several times over.
    for (let i = 0; i < 200; i++) stepProjectile(s, m, world, 1 / 30);
    expect(s.resting).toBe(true);
    expect(s.x).toBeGreaterThan(WALL.minX - m.radius - 0.05);
    // The assertion. A non-sticky body ends near y = radius; this one is still
    // up the wall, within a body's width of where it arrived.
    expect(s.y).toBeGreaterThan(2.5);
    expect(s.nx).toBe(-1);
  });

  test("a sticky body that hits the same wall without gravity is identical", () => {
    // The point of the previous test is the GRAVITY, so here is the control:
    // with gravity off, sticky and non-sticky agree. If they ever disagreed
    // here, `sticky` would be doing something beyond stopping the body.
    const make = (sticky: boolean) => {
      const s = createProjectileState();
      s.y = 3;
      s.vx = 22;
      const m = material({ restitution: 0, friction: 0, restSpeed: 1.2, gravity: 0, sticky });
      for (let i = 0; i < 60; i++) stepProjectile(s, m, world, 1 / 30);
      return s;
    };
    const a = make(true);
    const b = make(false);
    expect(a.y).toBeCloseTo(b.y, 6);
    expect(a.x).toBeCloseTo(b.x, 6);
  });

  test("records the normal of what it stuck to, which is where a beam points", () => {
    const s = createProjectileState();
    s.x = 0;
    s.y = 3;
    s.z = 0;
    // Thrown hard at the wall so the last surface it touches is vertical.
    s.vx = 30;
    const m = material({ restitution: 0, friction: 0, restSpeed: 5, gravity: 0 });
    for (let i = 0; i < 30; i++) {
      stepProjectile(s, m, world, 1 / 30);
      if (s.hits > 0) break;
    }
    expect(s.nx).toBe(-1);
    expect(s.ny).toBe(0);
  });

  test("never tunnels through a wall, however fast it is thrown", () => {
    // 120 m/s over a 33 ms tick is 4 m of travel against a 1 m thick wall — the
    // case a per-tick position test misses and a SWEEP does not.
    for (const speed of [20, 60, 120, 400]) {
      const s = createProjectileState();
      s.x = 0;
      s.y = 2;
      s.z = 0;
      s.vx = speed;
      const m = material({ gravity: 0, restitution: 0, friction: 0, restSpeed: 0.01 });
      for (let i = 0; i < 30; i++) stepProjectile(s, m, world, 1 / 30);
      expect(s.x).toBeLessThan(WALL.minX);
    }
  });

  test("a resting body costs nothing and stays put", () => {
    const s = createProjectileState();
    s.x = 1;
    s.y = 2;
    s.z = 1;
    const m = material();
    settle(s, m);
    const { x, y, z } = s;
    for (let i = 0; i < 100; i++) stepProjectile(s, m, world, 1 / 30);
    expect(s.x).toBe(x);
    expect(s.y).toBe(y);
    expect(s.z).toBe(z);
  });
});

describe("a seeker steers rather than snapping", () => {
  test("cannot reverse in one tick, however far off it is", () => {
    const s = createProjectileState();
    s.vx = 10;
    steerTowards(s, -100, 0, 0, 10, 2.6, 1 / 30);
    // Turned toward the target, but nowhere near round: that gap is the window
    // a player has to dodge, and assigning the velocity would delete it.
    expect(s.vx).toBeLessThan(10);
    expect(s.vx).toBeGreaterThan(0);
  });

  test("converges on the target speed given enough time", () => {
    const s = createProjectileState();
    s.vx = 10;
    for (let i = 0; i < 120; i++) steerTowards(s, -100, 0, 0, 9, 2.6, 1 / 30);
    expect(s.vx).toBeCloseTo(-9, 1);
  });

  test("turns the same amount per SECOND at any tick rate", () => {
    // The house rule from §22.4: an approach is exponential, so halving the
    // step and doubling the count has to land in the same place.
    const coarse = createProjectileState();
    coarse.vx = 10;
    for (let i = 0; i < 30; i++) steerTowards(coarse, 0, 0, 100, 9, 2.6, 1 / 30);
    const fine = createProjectileState();
    fine.vx = 10;
    for (let i = 0; i < 120; i++) steerTowards(fine, 0, 0, 100, 9, 2.6, 1 / 120);
    expect(fine.vx).toBeCloseTo(coarse.vx, 1);
    expect(fine.vz).toBeCloseTo(coarse.vz, 1);
  });
});
