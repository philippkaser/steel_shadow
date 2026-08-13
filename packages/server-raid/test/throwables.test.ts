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
  Orientation,
  Position,
  StaticAabbWorld,
  THROWABLE_STATE,
  TICK_HZ,
  Throwable,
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

const eidScratch: number[] = [];

/** Every live device's position, for the flight and dome assertions. */
function positions(t: Throwables): { eid: number; x: number; y: number; z: number }[] {
  t.eids(eidScratch);
  return eidScratch.map((eid) => ({
    eid,
    x: Position.x[eid]!,
    y: Position.y[eid]!,
    z: Position.z[eid]!,
  }));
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
    const near: BlastTarget = { eid: 10, x: 1, y: 1, z: 0, halfHeight: 0.9, alive: true };
    const far: BlastTarget = { eid: 11, x: 4.5, y: 1, z: 0, halfHeight: 0.9, alive: true };
    const behindWall: BlastTarget = { eid: 12, x: 8, y: 1, z: 0, halfHeight: 0.9, alive: true };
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
    const prey: BlastTarget = { eid: 20, x: 2, y: 1, z: 0, halfHeight: 0.9, alive: true };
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
    const walker: BlastTarget = { eid: 30, x: 0, y: 1, z: 0, halfHeight: 0.9, alive: true };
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
    const bystander: BlastTarget = { eid: 31, x: 10, y: 1, z: 0, halfHeight: 0.9, alive: true };
    const { log, throwables } = harness([bystander]);
    throwables.spawn(cfg, 1, 0, 1.2, 0, 0, -1, 0, 1, cfg.fuseTicks);
    run(throwables, cfg.mine.armTicks + 60);
    expect(log.explosions.length).toBe(0);
  });

  /**
   * The wall case, which shipped broken.
   *
   * A mine stuck 1.5 m up a wall shines its beam horizontally at 1.5 m. The old
   * test measured the target as a POINT at centre of mass — 0.9 m for a
   * standing player — so the perpendicular distance was 0.6 m against a 0.35 m
   * wire and the mine did nothing at all. It armed, it drew its wire, the
   * player walked through it, and nothing happened.
   *
   * Both heights are asserted deliberately: 1.5 m is above the centre of mass
   * and 0.35 m is below it, so a fix that merely moved the sample point would
   * pass one and fail the other. A person is a segment.
   */
  for (const beamY of [1.5, 0.35]) {
    test(`trips on a WALL mine at ${beamY} m, which a point test does not`, () => {
      const walker: BlastTarget = { eid: 32, x: 3, y: 0.9, z: 0, halfHeight: 0.9, alive: true };
      // Thrown flat into the wall at x = 6, so it sticks at the height it hit
      // and its normal points back down −x, straight through the walker.
      const { log, throwables } = harness([walker]);
      throwables.spawn(cfg, 1, 0, beamY, 0, 1, 0, 0, 1, cfg.fuseTicks);
      run(throwables, cfg.mine.armTicks + 90);
      expect(log.explosions.length).toBe(1);
      expect(log.damage.some((d) => d.eid === 32)).toBe(true);
    });
  }

  test("still ignores somebody standing beside a wall mine's beam", () => {
    // Same wall mine, but eight metres off the line it shines along. Guards the
    // fix above: a segment test that had lost its perpendicular bound would
    // trip on everybody in the room.
    const aside: BlastTarget = { eid: 33, x: 3, y: 0.9, z: 8, halfHeight: 0.9, alive: true };
    const { log, throwables } = harness([aside]);
    throwables.spawn(cfg, 1, 0, 1.5, 0, 1, 0, 0, 1, cfg.fuseTicks);
    run(throwables, cfg.mine.armTicks + 90);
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
    const close: BlastTarget = { eid: 40, x: 0.2, y: 1, z: 0, halfHeight: 0.9, alive: true };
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

/**
 * How far a throw actually goes.
 *
 * "They don't fly far" was a play-session complaint and it was a measurable
 * one: the bodies carried `gravity: 22`, which is the PLAYER's jump-tuned
 * number rather than anything to do with a thrown object, plus drag, and the
 * combination cut a flat throw to about eight metres. That is a lob, not a
 * throw, and no amount of arm animation fixes it.
 *
 * Asserted as a RANGE rather than a value, because the exact number is a feel
 * decision and this test's job is to stop the next silent regression, not to
 * freeze the tuning. The floor is what makes a grenade a way to reach a room
 * you are not standing in.
 */
describe("throw range", () => {
  /** A big empty floor, so the range measured is the throw's and not a wall's. */
  const OPEN: Aabb[] = [{ minX: -200, minY: -1, minZ: -200, maxX: 200, maxY: 0, maxZ: 200 }];

  /** Metres downrange a level throw from eye height ends up. */
  function flatThrow(key: string): number {
    const cfg = throwableByKey(key);
    const { throwables } = harness([], OPEN);
    // Level, straight down −Z, from 1.6 m. A fuse of 255 so nothing goes off
    // mid-flight — this is measuring the arc, not the timer.
    throwables.spawn(cfg, 1, 0, 1.6, 0, 0, 0, -1, 1, 255);
    run(throwables, 200);
    const p = positions(throwables)[0];
    return p === undefined ? 0 : Math.hypot(p.x, p.z);
  }

  test("a flat frag throw crosses a room and then some", () => {
    const range = flatThrow("frag");
    expect(range).toBeGreaterThan(18);
    expect(range).toBeLessThan(45);
  });

  test("every throwable reaches at least a room's width", () => {
    const short: string[] = [];
    for (const key of ["frag", "swarm", "lasermine", "smoke"]) {
      const range = flatThrow(key);
      // 12 rather than 18: the mine is deliberately the flattest of the four —
      // `throwUpBias` 0.05 — because you AIM a mine at the surface you want it
      // on, and an arc you have to lead is the wrong tool for that. It still
      // has to cross a room.
      if (range < 12) short.push(`${key} ${range.toFixed(1)}m`);
    }
    expect(short).toEqual([]);
  });

  test("gravity on a thrown body is not the player's jump gravity", () => {
    // The regression itself, named. `MOVE.gravity` is tuned so a jump feels
    // right at 1.1 m; borrowing it for a grenade is borrowing a number that
    // was never about grenades.
    const bad: string[] = [];
    for (const key of ["frag", "swarm", "lasermine", "smoke"]) {
      const g = throwableByKey(key).body.gravity;
      if (g > 18) bad.push(`${key} ${g}`);
    }
    expect(bad).toEqual([]);
  });
});

/**
 * The mine sticks where it lands.
 *
 * `restitution: 0` plus `friction: 0` is NOT the same thing and that is the
 * bug: those cancel the velocity at the moment of contact, and then gravity is
 * applied at the top of the next step, so the mine slides down the wall and
 * ends up on the floor shining at the ceiling. Where a mine IS is the trap.
 */
describe("a mine sticks", () => {
  const cfg = throwableByKey("lasermine");
  const WALL_ONLY: Aabb[] = [
    { minX: -50, minY: -1, minZ: -50, maxX: 50, maxY: 0, maxZ: 50 },
    { minX: 6, minY: 0, minZ: -50, maxX: 7, maxY: 6, maxZ: 50 },
  ];

  test("thrown at a wall it stays on the wall, off the ground", () => {
    const { throwables } = harness([], WALL_ONLY);
    // Level, straight at the wall six metres away, from eye height.
    throwables.spawn(cfg, 1, 0, 1.6, 0, 1, 0, 0, 1, 255);
    run(throwables, 90);
    const p = positions(throwables)[0]!;
    expect(p.x).toBeGreaterThan(5.5);
    // The whole assertion: it is still UP the wall, not at its foot.
    expect(p.y).toBeGreaterThan(1);
  });

  test("its beam points off the surface it stuck to", () => {
    const { throwables } = harness([], WALL_ONLY);
    throwables.spawn(cfg, 1, 0, 1.6, 0, 1, 0, 0, 1, 255);
    run(throwables, 90);
    const eid = positions(throwables)[0]!.eid;
    expect((Throwable.flags[eid]! & THROWABLE_STATE.Stuck) !== 0).toBe(true);
    // `alignYTo` put the body's local +Y on the surface normal, which for the
    // wall's near face is −X. Rotating +Y by the stored quaternion is exactly
    // what `updateMineBeams` does on the client to find which way the wire
    // shines — so this asserts the client's derivation, not a private field.
    const ox = Orientation.x[eid]!;
    const oy = Orientation.y[eid]!;
    const oz = Orientation.z[eid]!;
    const ow = Orientation.w[eid]!;
    const dirX = 2 * (ox * oy - ow * oz);
    const dirY = 1 - 2 * (ox * ox + oz * oz);
    const dirZ = 2 * (oy * oz + ow * ox);
    expect(dirX).toBeLessThan(-0.9);
    expect(Math.abs(dirY)).toBeLessThan(0.2);
    expect(Math.abs(dirZ)).toBeLessThan(0.2);
  });
});

/**
 * The dome.
 *
 * "The seekers don't form a dome" — they did not: they fanned out on a jittered
 * cone and then fell, so a swarm was six grenades scattered on the floor. There
 * is nothing to walk around in that, and the weapon's whole proposition is an
 * area you can see and choose not to enter.
 */
describe("the swarm's dome", () => {
  const cfg = throwableByKey("swarm");

  test("seekers climb to a shell around where the grenade landed", () => {
    const { throwables } = harness([], [
      { minX: -50, minY: -1, minZ: -50, maxX: 50, maxY: 0, maxZ: 50 },
    ]);
    // Dropped straight down, so the burst point is the origin's floor.
    throwables.spawn(cfg, 1, 0, 1.2, 0, 0, -1, 0, 1, cfg.fuseTicks);
    let tick = run(throwables, cfg.fuseTicks + 2);
    const burst = positions(throwables);
    expect(burst.length).toBe(cfg.swarm.count);
    // Centre is where the parent was — every seeker starts there.
    const cx = burst[0]!.x;
    const cz = burst[0]!.z;

    // Long enough to travel `domeRadiusM` at `stationSpeed` several times over.
    tick = run(throwables, 90, tick);
    const held = positions(throwables);
    expect(held.length).toBe(cfg.swarm.count);

    const off: string[] = [];
    let above = 0;
    for (const p of held) {
      const d = Math.hypot(p.x - cx, p.y - burst[0]!.y, p.z - cz);
      // Within a fifth of the radius of the shell. A tolerance rather than an
      // equality because they are steering, not being placed.
      if (Math.abs(d - cfg.swarm.domeRadiusM) > cfg.swarm.domeRadiusM * 0.25) {
        off.push(`${p.eid} at ${d.toFixed(2)}m`);
      }
      if (p.y > burst[0]!.y + 0.3) above++;
    }
    expect(off).toEqual([]);
    // A HEMISPHERE: every station is above the burst point, which is what
    // separates a dome from a ring on the floor.
    expect(above).toBe(cfg.swarm.count);
  });

  test("they hold it rather than falling out of it", () => {
    const { throwables } = harness([], [
      { minX: -50, minY: -1, minZ: -50, maxX: 50, maxY: 0, maxZ: 50 },
    ]);
    throwables.spawn(cfg, 1, 0, 1.2, 0, 0, -1, 0, 1, cfg.fuseTicks);
    let tick = run(throwables, cfg.fuseTicks + 2);
    tick = run(throwables, 90, tick);
    const settled = positions(throwables).map((p) => p.y);
    // Two more seconds. If gravity were still acting on them these would be on
    // the floor; the dome is a held formation, not a moment.
    run(throwables, 60, tick);
    const later = positions(throwables).map((p) => p.y);
    for (let i = 0; i < settled.length; i++) {
      expect(Math.abs(later[i]! - settled[i]!)).toBeLessThan(0.35);
    }
  });

  test("a seeker whose station is unreachable gives up instead of grinding", () => {
    // A ceiling 1.5 m up, so most of the dome is inside solid geometry.
    const { throwables } = harness([], [
      { minX: -50, minY: -1, minZ: -50, maxX: 50, maxY: 0, maxZ: 50 },
      { minX: -50, minY: 1.5, minZ: -50, maxX: 50, maxY: 3, maxZ: 50 },
    ]);
    throwables.spawn(cfg, 1, 0, 1.2, 0, 0, -1, 0, 1, cfg.fuseTicks);
    let tick = run(throwables, cfg.fuseTicks + 2);
    // Well past `stationPatienceTicks`, so anything that was going to stall
    // has stalled and given up.
    tick = run(throwables, cfg.swarm.stationPatienceTicks * 3, tick);
    const before = positions(throwables);
    run(throwables, 30, tick);
    const after = positions(throwables);
    // Nothing is still trying: every seeker has essentially stopped moving,
    // which is what "gave up" looks like from outside.
    for (let i = 0; i < before.length; i++) {
      const a = before[i]!;
      const b = after.find((p) => p.eid === a.eid);
      if (b === undefined) continue;
      expect(Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z)).toBeLessThan(1.5);
    }
    // And they are all still alive and inside the room.
    for (const p of after) expect(p.y).toBeLessThan(1.6);
  });
});

/**
 * A mine on a WALL arms exactly like one on the floor.
 *
 * "The laser doesn't activate when placed on a wall" — split into its two
 * halves, because they live in different processes. This is the server half:
 * does `THROWABLE_STATE.Armed` ever get set. The client half is whether the
 * wire is DRAWN, which is `updateMineBeams` and a raycast.
 */
describe("a wall mine arms", () => {
  const cfg = throwableByKey("lasermine");
  const WALL_ONLY: Aabb[] = [
    { minX: -50, minY: -1, minZ: -50, maxX: 50, maxY: 0, maxZ: 50 },
    { minX: 6, minY: 0, minZ: -50, maxX: 7, maxY: 6, maxZ: 50 },
  ];

  test("Armed is set on a wall as it is on a floor", () => {
    const { throwables } = harness([], WALL_ONLY);
    throwables.spawn(cfg, 1, 0, 1.6, 0, 1, 0, 0, 1, 255);
    run(throwables, cfg.mine.armTicks + 40);
    const eid = positions(throwables)[0]!.eid;
    const flags = Throwable.flags[eid]!;
    expect((flags & THROWABLE_STATE.Stuck) !== 0).toBe(true);
    expect((flags & THROWABLE_STATE.Armed) !== 0).toBe(true);
  });

  /**
   * And it sits far enough off the surface that a ray along the normal does
   * not immediately hit the thing it is stuck to. That is the client's whole
   * derivation of the wire's LENGTH, and a zero-length wire is not drawn.
   */
  test("it rests clear of the surface, so a ray along the normal escapes", () => {
    const { throwables } = harness([], WALL_ONLY);
    throwables.spawn(cfg, 1, 0, 1.6, 0, 1, 0, 0, 1, 255);
    run(throwables, 90);
    const p = positions(throwables)[0]!;
    // The sweep expands boxes by the body radius, so a resting centre sits one
    // radius plus the skin off the face.
    expect(6 - p.x).toBeGreaterThan(cfg.body.radius * 0.9);
  });
});

/**
 * The two state bits added for §30's per-kind visuals.
 *
 * Both ride in `stateFlags`, which is already replicated for every throwable —
 * so neither costs a byte, and both answer a question the client cannot derive.
 */
describe("what the wire says about a device", () => {
  test("a spent smoke canister outlives its own cloud", () => {
    const cfg = throwableByKey("smoke");
    const { log, throwables } = harness([]);
    throwables.spawn(cfg, 1, 0, 1.2, 0, 0, -1, 0, 1, cfg.fuseTicks);
    run(throwables, cfg.fuseTicks + 3);
    // The cloud has been announced and the canister is still there, marked.
    expect(log.explosions.length).toBe(1);
    expect(throwables.count).toBe(1);
    const eid = positions(throwables)[0]!.eid;
    expect((Throwable.flags[eid]! & THROWABLE_STATE.Spent) !== 0).toBe(true);

    // It pops exactly once, however long it sits.
    run(throwables, 200, cfg.fuseTicks + 4);
    expect(log.explosions.length).toBe(1);
    expect(throwables.count).toBe(1);

    // And it does not become litter for the rest of the raid.
    run(throwables, cfg.smoke.lifeTicks + 10, cfg.fuseTicks + 4);
    expect(throwables.count).toBe(0);
  });

  test("a seeker says whether it is hunting, and stops saying so when it loses", () => {
    const cfg = throwableByKey("swarm");
    const prey: BlastTarget = { eid: 20, x: 60, y: 1, z: 0, halfHeight: 0.9, alive: true };
    const { throwables } = harness([prey], [
      { minX: -80, minY: -1, minZ: -80, maxX: 80, maxY: 0, maxZ: 80 },
    ]);
    throwables.spawn(cfg, 1, 0, 1.2, 0, 0, -1, 0, 1, cfg.fuseTicks);
    let tick = run(throwables, cfg.fuseTicks + 2);
    tick = run(throwables, cfg.swarm.armTicks + 40, tick);

    const hunting = () =>
      positions(throwables).filter(
        (p) => (Throwable.flags[p.eid]! & THROWABLE_STATE.Hunting) !== 0,
      ).length;

    // Sixty metres away is far outside `acquireRadiusM`: nobody is hunting.
    expect(hunting()).toBe(0);

    // Walk into the middle of the dome. Everything alive acquires.
    prey.x = 0;
    prey.z = 0;
    tick = run(throwables, 3, tick);
    expect(hunting()).toBeGreaterThan(0);

    // Walk back out. The bit CLEARS — a seeker that latched on forever would
    // be a permanent alarm rather than a tell.
    prey.x = 60;
    tick = run(throwables, 3, tick);
    expect(hunting()).toBe(0);
  });
});
