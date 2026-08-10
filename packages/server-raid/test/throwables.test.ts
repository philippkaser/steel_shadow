/**
 * The four throwables, driven through the host interface.
 *
 * `ThrowableHost` is narrow on purpose, and this file is the payoff: the whole
 * of the grenade logic runs here against a fake world, a list of plain target
 * objects and a damage log, with no `Room`, no Rapier and no sockets. §24's
 * weapon tests made the same argument — a claim about modularity that cannot be
 * executed is not a claim.
 *
 * What is actually being asserted is the four BEHAVIOURS, because those are the
 * bet: architecture §8 says a new piece of content is a JSON file and a new
 * behaviour is one enum value and one branch. A frag that goes off on a fuse, a
 * swarm that spawns children, a mine that waits for somebody and a canister
 * that hurts nobody are four different answers to "what does the fuse mean",
 * and if any of them needed a fifth concept the bet was lost.
 */

import { describe, expect, test } from "bun:test";
import {
  StaticAabbWorld,
  TICK_HZ,
  ThrowableKind,
  createGameWorld,
  throwableByKey,
  type Aabb,
} from "@steel/shared";
import { Throwables, type BlastTarget, type ThrowableHost } from "../src/throwables.ts";

const FLOOR: Aabb = { minX: -50, minY: -1, minZ: -50, maxX: 50, maxY: 0, maxZ: 50 };
/** A wall at x = 6, so line of sight has something to be blocked by. */
const WALL: Aabb = { minX: 6, minY: 0, minZ: -50, maxX: 7, maxY: 6, maxZ: 50 };

interface Log {
  damage: { eid: number; amount: number }[];
  explosions: { x: number; y: number; z: number; radiusM: number; kind: number }[];
  impulses: number;
}

function harness(targets: BlastTarget[], boxes: Aabb[] = [FLOOR, WALL]) {
  const log: Log = { damage: [], explosions: [], impulses: 0 };
  const world = createGameWorld(1);
  const host: ThrowableHost = {
    world,
    collision: new StaticAabbWorld(boxes),
    propEids: [],
    blastTargets(out) {
      out.length = 0;
      for (const t of targets) out.push(t);
    },
    damage(eid, amount) {
      log.damage.push({ eid, amount });
    },
    impulse() {
      log.impulses++;
    },
    broadcastExplosion(x, y, z, radiusM, kind) {
      log.explosions.push({ x, y, z, radiusM, kind });
    },
  };
  return { log, throwables: new Throwables(host) };
}

function run(t: Throwables, ticks: number, from = 1): number {
  let tick = from;
  for (let i = 0; i < ticks; i++) t.step(++tick);
  return tick;
}

describe("the frag", () => {
  const cfg = throwableByKey("frag");

  test("goes off on its fuse and nowhere near before", () => {
    const { log, throwables } = harness([]);
    throwables.spawn(cfg, 1, 0, 1.6, 0, 0, -1, 0, 1, cfg.fuseTicks);
    run(throwables, cfg.fuseTicks - 2);
    expect(log.explosions.length).toBe(0);
    run(throwables, 4, cfg.fuseTicks - 1);
    expect(log.explosions.length).toBe(1);
    expect(throwables.count).toBe(0);
  });

  test("hurts by distance, and not at all through a wall", () => {
    const near: BlastTarget = { eid: 10, x: 1, y: 1, z: 0, alive: true };
    const far: BlastTarget = { eid: 11, x: 4.5, y: 1, z: 0, alive: true };
    const behindWall: BlastTarget = { eid: 12, x: 8, y: 1, z: 0, alive: true };
    const { log, throwables } = harness([near, far, behindWall]);
    // Dropped at the origin — aimed straight down — so it lands at a known
    // place rather than four metres downrange.
    throwables.spawn(cfg, 1, 0, 0.5, 0, 0, -1, 0, 1, cfg.fuseTicks);
    run(throwables, cfg.fuseTicks + 2);

    const hit = new Map(log.damage.map((d) => [d.eid, d.amount]));
    expect(hit.get(10)).toBeGreaterThan(hit.get(11) ?? 0);
    // The wall is at x = 6 and the blast reaches 6.5 m, so this one is INSIDE
    // the radius and still takes nothing. That is the whole of the check —
    // blast through walls is invisible in a damage log, which is why it has a
    // test rather than a comment.
    expect(hit.has(12)).toBe(false);
  });

  test("a cooked fuse is shorter, and it is the caller's to shorten", () => {
    const { log, throwables } = harness([]);
    throwables.spawn(cfg, 1, 0, 1.6, 0, 0, -1, 0, 1, 5);
    run(throwables, 4);
    expect(log.explosions.length).toBe(0);
    run(throwables, 3, 5);
    expect(log.explosions.length).toBe(1);
  });
});

describe("the swarm", () => {
  const cfg = throwableByKey("swarm");

  test("does not explode — it fans out into seekers", () => {
    const { log, throwables } = harness([]);
    throwables.spawn(cfg, 1, 0, 1.6, 0, 0, -1, 0, 1, cfg.fuseTicks);
    run(throwables, cfg.fuseTicks + 2);
    // The parent is gone and its children are not.
    expect(throwables.count).toBe(cfg.swarm.count);
    // Nobody was hurt by the fan-out itself.
    expect(log.damage.length).toBe(0);
  });

  test("a seeker chases a target that comes close, and goes off on it", () => {
    const prey: BlastTarget = { eid: 20, x: 2, y: 1, z: 0, alive: true };
    const { log, throwables } = harness([prey]);
    throwables.spawn(cfg, 1, 0, 1.2, 0, 0, -1, 0, 1, cfg.fuseTicks);
    let tick = run(throwables, cfg.fuseTicks + 2);
    expect(throwables.count).toBe(cfg.swarm.count);

    // Long enough to arm, acquire, close and detonate.
    tick = run(throwables, 240, tick);
    expect(log.damage.some((d) => d.eid === 20)).toBe(true);
    // And they do not all survive forever: every seeker either went off or
    // expired.
    expect(throwables.count).toBeLessThan(cfg.swarm.count);
  });

  test("seekers expire rather than exploding when nobody comes near", () => {
    const { log, throwables } = harness([]);
    throwables.spawn(cfg, 1, 0, 1.2, 0, 0, -1, 0, 1, cfg.fuseTicks);
    let tick = run(throwables, cfg.fuseTicks + 2);
    tick = run(throwables, cfg.swarm.lifeTicks + 5, tick);
    expect(throwables.count).toBe(0);
    // One explosion — the fan-out. The seekers died quietly.
    expect(log.explosions.length).toBe(1);
    expect(log.damage.length).toBe(0);
  });
});

describe("the laser mine", () => {
  const cfg = throwableByKey("lasermine");

  test("never goes off on its own, however long it sits", () => {
    const { log, throwables } = harness([]);
    throwables.spawn(cfg, 1, 0, 1.2, 0, 0, -1, 0, 1, cfg.fuseTicks);
    run(throwables, 400);
    expect(log.explosions.length).toBe(0);
    expect(throwables.count).toBe(1);
  });

  test("is inert while arming and lethal after", () => {
    // Standing directly over where it lands, in the beam from the first tick.
    const walker: BlastTarget = { eid: 30, x: 0, y: 1, z: 0, alive: true };
    const { log, throwables } = harness([walker]);
    throwables.spawn(cfg, 1, 0, 1.2, 0, 0, -1, 0, 1, cfg.fuseTicks);
    // Landing takes a few ticks; arming takes `armTicks` after that. Well
    // short of both, nothing has happened.
    run(throwables, 6);
    expect(log.explosions.length).toBe(0);
    run(throwables, cfg.mine.armTicks + 20, 7);
    expect(log.explosions.length).toBe(1);
    expect(log.damage.some((d) => d.eid === 30)).toBe(true);
  });

  test("ignores somebody who is not in the beam", () => {
    // Ten metres to the side of a mine on the floor, whose beam points UP.
    const bystander: BlastTarget = { eid: 31, x: 10, y: 1, z: 0, alive: true };
    const { log, throwables } = harness([bystander]);
    throwables.spawn(cfg, 1, 0, 1.2, 0, 0, -1, 0, 1, cfg.fuseTicks);
    run(throwables, cfg.mine.armTicks + 60);
    expect(log.explosions.length).toBe(0);
  });

  test("expires rather than sitting in the map forever", () => {
    const { throwables } = harness([]);
    throwables.spawn(cfg, 1, 0, 1.2, 0, 0, -1, 0, 1, cfg.fuseTicks);
    run(throwables, cfg.mine.lifeTicks + 5);
    expect(throwables.count).toBe(0);
  });
});

describe("the smoke", () => {
  const cfg = throwableByKey("smoke");

  test("pops without hurting anybody, and says how big the cloud is", () => {
    const close: BlastTarget = { eid: 40, x: 0.2, y: 1, z: 0, alive: true };
    const { log, throwables } = harness([close]);
    throwables.spawn(cfg, 1, 0, 1.2, 0, 0, -1, 0, 1, cfg.fuseTicks);
    run(throwables, cfg.fuseTicks + 3);
    expect(log.damage.length).toBe(0);
    expect(log.explosions.length).toBe(1);
    // The RADIUS on the wire is the cloud's, not a blast's — the client draws
    // the cloud from this one number.
    expect(log.explosions[0]!.radiusM).toBeCloseTo(cfg.smoke.radiusM, 5);
    expect(log.explosions[0]!.kind).toBe(2);
  });
});

describe("the promise §8 made", () => {
  test("all four kinds are one config file and one enum value", () => {
    // Not a behaviour test — a structural one. Every kind resolves, every kind
    // parses, and the only thing that separates them at the type level is one
    // number. If a fifth throwable ever needs a second discriminator, this is
    // where that shows up.
    const kinds = new Set(
      ["frag", "swarm", "lasermine", "smoke"].map((k) => throwableByKey(k).kind),
    );
    expect(kinds.size).toBe(4);
    expect(kinds.has(ThrowableKind.Explosive)).toBe(true);
    expect(kinds.has(ThrowableKind.Swarm)).toBe(true);
    expect(kinds.has(ThrowableKind.LaserMine)).toBe(true);
    expect(kinds.has(ThrowableKind.Smoke)).toBe(true);
  });

  test("a fuse is a real number of seconds, not a tick count nobody read", () => {
    const frag = throwableByKey("frag");
    expect(frag.fuseTicks / TICK_HZ).toBeGreaterThan(1);
    expect(frag.fuseTicks / TICK_HZ).toBeLessThan(3);
  });
});
