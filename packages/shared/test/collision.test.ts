import { describe, expect, test } from "bun:test";
import {
  StaticAabbWorld,
  moveAndSlide,
  orientedCubeExtents,
  probeGround,
  type Aabb,
  type Hull,
} from "../src/sim/collision.ts";
import { SPIRE } from "../src/map/spire.ts";
import { mapWorldById } from "../src/map/registry.ts";
// `box` is declared locally below — this file predates the map helpers.
import { stairs } from "../src/map/types.ts";
import { MOVE, TICK_DT } from "../src/sim/constants.ts";

const hull: Hull = { radius: 0.36, height: 1.8 };

function box(minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number): Aabb {
  return { minX, minY, minZ, maxX, maxY, maxZ };
}

const floor = box(-50, -1, -50, 50, 0, 50);

describe("swept collision", () => {
  test("a fast body does not tunnel through a thin wall", () => {
    // 400 m/s into a 10cm wall, in one 33ms step. A discrete (non-swept) test
    // would put the body straight through it — this is the single failure mode
    // that makes a collision system worthless.
    const world = new StaticAabbWorld([floor, box(4.95, 0, -10, 5.05, 6, 10)]);
    const r = moveAndSlide(0, 0.01, 0, 400, 0, 0, 1 / 30, hull, world);
    expect(r.x).toBeLessThan(5);
  });

  test("holds against a wall over many ticks without creeping through", () => {
    const world = new StaticAabbWorld([floor, box(5, 0, -10, 6, 6, 10)]);
    let x = 0;
    let y = 0.01;
    let z = 0;
    for (let i = 0; i < 600; i++) {
      const r = moveAndSlide(x, y, z, 12, 0, 0, 1 / 30, hull, world);
      x = r.x;
      y = r.y;
      z = r.z;
    }
    // Contact is at wall − hull radius. A few mm of skin is fine; drift is not.
    expect(x).toBeGreaterThan(5 - hull.radius - 0.02);
    expect(x).toBeLessThan(5 - hull.radius + 0.02);
  });

  test("slides along a wall instead of stopping dead on it", () => {
    const world = new StaticAabbWorld([floor, box(5, 0, -10, 6, 6, 10)]);
    // Moving diagonally into the wall: the X component is absorbed, Z survives.
    const r = moveAndSlide(4.5, 0.01, 0, 10, 0, 10, 1 / 30, hull, world);
    expect(r.z).toBeGreaterThan(0.3);
    expect(r.vz).toBeCloseTo(10, 3);
    expect(r.vx).toBeCloseTo(0, 3);
  });

  test("lands on the floor rather than falling through it", () => {
    const world = new StaticAabbWorld([floor]);
    // 60 m/s downward covers 2m in one tick — starting at 1.5m means the floor
    // is reached mid-step, which is exactly the case a discrete test misses.
    const r = moveAndSlide(0, 1.5, 0, 0, -60, 0, 1 / 30, hull, world);
    expect(r.y).toBeGreaterThanOrEqual(0);
    expect(r.y).toBeLessThan(0.01);
    expect(r.grounded).toBe(true);
  });

  test("depenetrates a body that starts inside geometry, but not instantly", () => {
    const world = new StaticAabbWorld([floor, box(-1, 0, -1, 1, 3, 1)]);
    let x = 0.5;
    let y = 0.5;
    let z = 0;

    // Bounded per step: an instant teleport out is exactly what makes a crate
    // settling around a player read as a glitch instead of a shove.
    const first = moveAndSlide(x, y, z, 0, 0, 0, 1 / 30, hull, world);
    expect(Math.hypot(first.x - x, first.y - y, first.z - z)).toBeLessThanOrEqual(0.0501);

    // But it does resolve, within a few ticks.
    for (let i = 0; i < 60; i++) {
      const r = moveAndSlide(x, y, z, 0, 0, 0, 1 / 30, hull, world);
      x = r.x;
      y = r.y;
      z = r.z;
    }
    const inside =
      x > -1 - hull.radius && x < 1 + hull.radius && z > -1 - hull.radius && z < 1 + hull.radius && y < 3;
    expect(inside).toBe(false);
  });

  test("ground probe sees the floor underfoot and nothing in mid-air", () => {
    const world = new StaticAabbWorld([floor]);
    expect(probeGround(0, 0.02, 0, 0.06, hull, world)).toBe(true);
    expect(probeGround(0, 2.5, 0, 0.06, hull, world)).toBe(false);
  });

  test("is order-stable: identical inputs give identical bits", () => {
    const world = new StaticAabbWorld([floor, box(5, 0, -10, 6, 6, 10), box(-6, 0, -10, -5, 6, 10)]);
    const a = moveAndSlide(0, 0.01, 0, 7.3, -1.1, 3.7, 1 / 30, hull, world);
    const first = { x: a.x, y: a.y, z: a.z, vx: a.vx, vy: a.vy, vz: a.vz };
    for (let i = 0; i < 20; i++) {
      const b = moveAndSlide(0, 0.01, 0, 7.3, -1.1, 3.7, 1 / 30, hull, world);
      expect(b.x).toBe(first.x);
      expect(b.y).toBe(first.y);
      expect(b.z).toBe(first.z);
      expect(b.vx).toBe(first.vx);
      expect(b.vy).toBe(first.vy);
      expect(b.vz).toBe(first.vz);
    }
  });
});

describe("oriented cube bounds", () => {
  const out = { x: 0, y: 0, z: 0 };

  test("an unrotated cube keeps its half-extent", () => {
    orientedCubeExtents(0.28, 0, 0, 0, 1, out);
    expect(out.x).toBeCloseTo(0.28, 6);
    expect(out.y).toBeCloseTo(0.28, 6);
    expect(out.z).toBeCloseTo(0.28, 6);
  });

  test("a quarter turn maps a cube onto itself", () => {
    // Worth stating: this is why 90° is a useless test case for the occupancy
    // bug — the bounds are unchanged.
    orientedCubeExtents(0.28, 0, Math.SQRT1_2, 0, Math.SQRT1_2, out);
    expect(out.x).toBeCloseTo(0.28, 6);
    expect(out.z).toBeCloseTo(0.28, 6);
  });

  test("45° about Y widens X and Z by √2 and leaves Y alone", () => {
    const h = Math.PI / 8;
    orientedCubeExtents(0.28, 0, Math.sin(h), 0, Math.cos(h), out);
    expect(out.x).toBeCloseTo(0.28 * Math.SQRT2, 5);
    expect(out.z).toBeCloseTo(0.28 * Math.SQRT2, 5);
    expect(out.y).toBeCloseTo(0.28, 6);
  });

  test("never reports bounds smaller than the cube itself", () => {
    // Anything asking "is the player inside this crate?" relies on these being
    // conservative; an under-estimate lets a crate go solid on top of someone.
    for (let i = 0; i < 200; i++) {
      const a = i * 0.7548776662466927;
      const b = i * 0.5698402909980532;
      let x = Math.sin(a) * Math.cos(b);
      let y = Math.sin(a) * Math.sin(b);
      let z = Math.cos(a);
      let w = Math.cos(a * 0.5);
      const len = Math.hypot(x, y, z, w) || 1;
      x /= len; y /= len; z /= len; w /= len;
      orientedCubeExtents(0.28, x, y, z, w, out);
      expect(out.x).toBeGreaterThanOrEqual(0.28 - 1e-9);
      expect(out.y).toBeGreaterThanOrEqual(0.28 - 1e-9);
      expect(out.z).toBeGreaterThanOrEqual(0.28 - 1e-9);
      expect(out.x).toBeLessThanOrEqual(0.28 * Math.sqrt(3) + 1e-9);
    }
  });
});

describe("the static broadphase grid", () => {
  /** Brute force, which is what `StaticAabbWorld.query` used to be. */
  function brute(boxes: readonly Aabb[], q: number[]): Aabb[] {
    const [minX, minY, minZ, maxX, maxY, maxZ] = q as [
      number, number, number, number, number, number,
    ];
    return boxes.filter(
      (b) =>
        b.maxX > minX && b.minX < maxX &&
        b.maxY > minY && b.minY < maxY &&
        b.maxZ > minZ && b.minZ < maxZ,
    );
  }

  test("returns exactly what brute force returned, in exactly that order", () => {
    // THE property the grid must not break. `query`'s order decides which
    // surface wins a tie, and a tie resolved differently on the two sides is a
    // desync — so the grid buckets INDICES and merges them ascending rather
    // than walking cells and appending. Checked against the raid map, which is
    // the one with enough boxes for the grid to matter.
    const world = mapWorldById(SPIRE.id) as StaticAabbWorld;
    const boxes = SPIRE.boxes;
    // Deterministic pseudo-random probes — no Math.random in a test that has
    // to be reproducible from a failure message.
    let s = 12345;
    const next = () => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return s / 4294967296;
    };
    for (let i = 0; i < 4000; i++) {
      const q = [
        next() * 120 - 60,
        next() * 26 - 4,
        next() * 90 - 45,
        0, 0, 0,
      ];
      q[3] = q[0]! + next() * 9;
      q[4] = q[1]! + next() * 9;
      q[5] = q[2]! + next() * 9;
      const out: Aabb[] = [];
      world.query(q[0]!, q[1]!, q[2]!, q[3]!, q[4]!, q[5]!, out);
      const want = brute(boxes, q);
      expect(out.length).toBe(want.length);
      for (let j = 0; j < out.length; j++) expect(out[j]).toBe(want[j]!);
    }
  });

  test("a box straddling several cells is returned once, not once per cell", () => {
    // The obvious grid walks cells and appends whatever each holds, which emits
    // a long box as many times as it has cells — and every caller of `query`
    // then sweeps against it repeatedly.
    const long = box(-40, 0, -1, 40, 1, 1);
    const world = new StaticAabbWorld([long]);
    const out: Aabb[] = [];
    world.query(-50, -1, -5, 50, 5, 5, out);
    expect(out.length).toBe(1);
  });

  test("an empty world answers nothing rather than throwing", () => {
    const out: Aabb[] = [];
    new StaticAabbWorld([]).query(-1, -1, -1, 1, 1, 1, out);
    expect(out.length).toBe(0);
  });

  test("a query entirely outside the map's bounds finds nothing", () => {
    const out: Aabb[] = [];
    mapWorldById(SPIRE.id).query(500, 500, 500, 520, 520, 520, out);
    expect(out.length).toBe(0);
  });
});

describe("step-up", () => {
  const STEPS = 8;
  const RUN = 0.6;
  /** Where the flight tops out. The landing starts here, flush. */
  const TOP_X = 2 + STEPS * RUN;

  /**
   * Ground, a flight of `stairs()`, and a LANDING it arrives on.
   *
   * The landing is not decoration. Without it the flight ends in mid-air, and a
   * player who walks the full length of the test simply strolls off the top
   * and falls back to the floor — which is correct behaviour and looks exactly
   * like a step-up that never worked. A staircase leads somewhere.
   */
  function flight(rise: number): StaticAabbWorld {
    return new StaticAabbWorld([
      box(-50, -1, -50, 50, 0, 50),
      ...stairs({ x: 2, z: 0, axis: "+x", rise, run: RUN, steps: STEPS, width: 4 }),
      box(TOP_X, 0, -2, TOP_X + 12, rise * STEPS, 2),
    ]);
  }

  /** Walk +x for `ticks`, the way `stepCharacter` does. */
  function walk(world: StaticAabbWorld, ticks: number, stepHeight: number = MOVE.stepHeight) {
    let x = 0;
    let y = 0.05;
    let z = 0;
    let vy = 0;
    for (let i = 0; i < ticks; i++) {
      vy -= MOVE.gravity * TICK_DT;
      const grounded = probeGround(x, y, z, MOVE.groundProbe, hull, world, 0);
      const r = moveAndSlide(
        x, y, z, MOVE.maxGroundSpeed, vy, 0, TICK_DT, hull, world, 0,
        grounded ? stepHeight : 0,
      );
      x = r.x; y = r.y; z = r.z; vy = r.vy;
      if (r.grounded && vy < 0) vy = 0;
    }
    return { x, y };
  }

  test("a walking player climbs a staircase", () => {
    // M3's whole map depends on this. Before it existed, every vertical face
    // stopped a walking player dead — sliding removes the entire component
    // going into the surface, and a 12 cm kerb has the same normal a wall does.
    const end = walk(flight(0.4), 90);
    expect(end.y).toBeCloseTo(0.4 * STEPS, 1);
    expect(end.x).toBeGreaterThan(TOP_X);
  });

  test("and does NOT climb one taller than the step height", () => {
    // The step is a rule, not a suggestion. A player who can walk up anything
    // can walk up the outside of the building.
    const end = walk(flight(MOVE.stepHeight + 0.15), 90);
    expect(end.y).toBeLessThan(0.1);
  });

  test("with step-up disabled, the same flight is a wall", () => {
    // Which is the state the solver was in for three milestones.
    const end = walk(flight(0.4), 90, 0);
    expect(end.y).toBeLessThan(0.1);
  });

  test("walking off a ledge is a fall, not a hop", () => {
    // The step-up is rejected when it would end in mid-air. Without that
    // rejection, every drop becomes a step onto nothing.
    const world = new StaticAabbWorld([box(-50, -1, -50, 0, 0, 50)]);
    let x = -1;
    let y = 0.05;
    let vy = 0;
    for (let i = 0; i < 40; i++) {
      vy -= MOVE.gravity * TICK_DT;
      const r = moveAndSlide(
        x, y, 0, MOVE.maxGroundSpeed, vy, 0, TICK_DT, hull, world, 0, MOVE.stepHeight,
      );
      x = r.x; y = r.y; vy = r.vy;
    }
    expect(x).toBeGreaterThan(0);
    expect(y).toBeLessThan(-4);
  });

  test("a hull resting flush against a face still reports the contact", () => {
    // The bug that made step-up useless: `sweepBox` compared entry times with
    // `>`, so a hull sitting EXACTLY on a face entered at t=0, tied, and was
    // reported as no hit at all. The slide loop parks a blocked player flush
    // against the thing it stopped them at, so this is the state every walk
    // into a step arrives in.
    const world = new StaticAabbWorld([
      box(-50, -1, -50, 50, 0, 50),
      box(1, 0, -5, 5, 2, 5),
    ]);
    // Exactly against the face: the wall starts at x=1, the hull is 0.36 wide.
    const r = moveAndSlide(1 - hull.radius, 0, 0, 1, 0, 0, TICK_DT, hull, world, 0, 0);
    expect(r.contactCount).toBeGreaterThan(0);
    expect(r.contacts[0]!.nx).toBe(-1);
  });

  test("a step-up cannot squeeze the hull under a ceiling it does not fit through", () => {
    // Step-up lifts the hull before moving it, so a ceiling at head height
    // blocks the climb — which is right, and is exactly what sized the raid
    // map's roof hatch.
    const world = new StaticAabbWorld([
      box(-50, -1, -50, 50, 0, 50),
      ...stairs({ x: 2, z: 0, axis: "+x", rise: 0.4, run: 0.6, steps: 8, width: 4 }),
      box(2, hull.height + 0.2, -5, 20, hull.height + 1, 5),
    ]);
    const end = walk(world, 90);
    expect(end.y).toBeLessThan(0.5);
  });
});
