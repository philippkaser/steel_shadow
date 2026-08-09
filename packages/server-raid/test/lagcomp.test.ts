/**
 * Lag compensation.
 *
 * `docs/architecture.md` §4: "Lag comp is the single highest-value thing to
 * unit-test in this project; it is also the thing most likely to be subtly
 * wrong for six months." This file is that test, and it is written to be read
 * by someone deciding whether the rewind is correct rather than by someone
 * confirming it still compiles.
 *
 * The scenario throughout: a target walking sideways across the shooter's view
 * at 6 m/s, which is the game's actual ground speed. At 100 ms of latency that
 * is 60 cm of travel — nearly two body widths — so a rewind that is off by one
 * tick is a visible, reproducible miss rather than a rounding error.
 */

import { describe, expect, test } from "bun:test";
import {
  HITZONE,
  HUMANOID_STD,
  INTERP_BUFFER_MS,
  IMPACT_MATERIAL,
  LAG_COMP_HISTORY_TICKS,
  LAG_COMP_MAX_MS,
  LAG_COMP_MAX_TRACKED,
  M1_WEAPON,
  MOVE,
  StaticAabbWorld,
  TICK_MS,
  aimDirection,
  createDir3,
  createFiredShot,
  type Aabb,
  type FiredShot,
} from "@steel/shared";
import { HitboxHistory, createVolume } from "../src/combat/history.ts";
import {
  createShotResolution,
  resolveShot,
  rewindMsFor,
  type CombatTarget,
} from "../src/combat/resolve.ts";

function box(minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number): Aabb {
  return { minX, minY, minZ, maxX, maxY, maxZ };
}

const OPEN_WORLD = new StaticAabbWorld([box(-100, -1, -100, 100, 0, 100)]);

/** The shooter stands at the origin, looking down −Z. */
const EYE_Y = MOVE.hullHeight * MOVE.eyeHeightFrac;

/**
 * Build a history in which a target walks along +X at `speed`, crossing x=0 at
 * `crossTick`, always 10 m down −Z.
 */
function walkingHistory(crossTick: number, speed = 6, ticks = 16): HitboxHistory {
  const history = new HitboxHistory();
  const slot = history.track(TARGET_EID);
  expect(slot).toBe(0);
  for (let i = 0; i < ticks; i++) {
    const tick = crossTick - ticks + 1 + i;
    history.beginTick(tick);
    history.record(TARGET_EID, HUMANOID_STD, (tick - crossTick) * speed * (TICK_MS / 1000), 0, -10, 1);
  }
  return history;
}

const TARGET_EID = 7;
const SHOOTER_EID = 3;

function targets(history: HitboxHistory): CombatTarget[] {
  return [{ eid: TARGET_EID, slot: history.track(TARGET_EID), hitbox: HUMANOID_STD, alive: true }];
}

/** A shot from the origin along a yaw/pitch, with the given sub-tick stamp. */
function shotAt(yaw: number, pitch: number, subtick = 0): FiredShot {
  const s = createFiredShot();
  const d = aimDirection(yaw, pitch, createDir3());
  s.originX = 0;
  s.originY = EYE_Y;
  s.originZ = 0;
  s.dirX = d.x;
  s.dirY = d.y;
  s.dirZ = d.z;
  s.subtick = subtick;
  s.shotIndex = 0;
  return s;
}

/** Aim straight at a point 10 m down −Z at torso height, offset by `x`. */
function aimAtTorso(x: number): FiredShot {
  const s = createFiredShot();
  const tx = x;
  const ty = 1.18; // mid-torso for HUMANOID_STD
  const tz = -10;
  const dx = tx - 0;
  const dy = ty - EYE_Y;
  const dz = tz - 0;
  const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
  s.originX = 0;
  s.originY = EYE_Y;
  s.originZ = 0;
  s.dirX = dx / len;
  s.dirY = dy / len;
  s.dirZ = dz / len;
  return s;
}

const out = createShotResolution();

describe("HitboxHistory", () => {
  test("holds the 96 KB architecture §4 specifies", () => {
    // 16 ticks × 64 entities × 3 volumes × 8 floats × 4 bytes.
    const expected = LAG_COMP_HISTORY_TICKS * LAG_COMP_MAX_TRACKED * 3 * 8 * 4;
    expect(new HitboxHistory().byteLength).toBe(expected);
    expect(expected).toBe(98_304);
  });

  test("16 ticks of history is comfortably more than the 250 ms clamp", () => {
    expect(LAG_COMP_HISTORY_TICKS * TICK_MS).toBeGreaterThan(LAG_COMP_MAX_MS * 2);
  });

  test("interpolates between two recorded ticks", () => {
    const h = new HitboxHistory();
    const slot = h.track(1);
    h.beginTick(10);
    h.record(1, HUMANOID_STD, 0, 0, 0, 1);
    h.beginTick(11);
    h.record(1, HUMANOID_STD, 2, 0, 0, 1);

    const v = createVolume();
    expect(h.sample(slot, HITZONE.Torso, 10.5, v)).toBe(true);
    expect(v.ax).toBeCloseTo(1, 6);
  });

  test("a tick that has fallen out of the ring is not sampleable", () => {
    const h = new HitboxHistory();
    const slot = h.track(1);
    for (let t = 0; t < LAG_COMP_HISTORY_TICKS * 2; t++) {
      h.beginTick(t);
      h.record(1, HUMANOID_STD, 0, 0, 0, 1);
    }
    const v = createVolume();
    // Tick 3 is long gone. Silently returning the row that now occupies its
    // slot would resolve a shot against a position half a second wrong.
    expect(h.sample(slot, HITZONE.Torso, 3, v)).toBe(false);
  });

  test("a released slot cannot be shot", () => {
    const h = new HitboxHistory();
    const slot = h.track(1);
    h.beginTick(10);
    h.record(1, HUMANOID_STD, 0, 0, 0, 1);
    h.release(1);
    const v = createVolume();
    expect(h.sample(slot, HITZONE.Torso, 10, v)).toBe(false);
  });

  test("a reused slot does not inherit the previous occupant's history", () => {
    // The corpse-shooting bug: entity 1 dies, entity 2 takes its slot, and a
    // rewind finds entity 1's volumes still sitting in the older rows.
    const h = new HitboxHistory();
    const slot = h.track(1);
    h.beginTick(10);
    h.record(1, HUMANOID_STD, 0, 0, 0, 1);
    h.release(1);
    const reused = h.track(2);
    expect(reused).toBe(slot);
    const v = createVolume();
    expect(h.sample(reused, HITZONE.Torso, 10, v)).toBe(false);
  });

  test("a zone the config marks absent is never hit", () => {
    const h = new HitboxHistory();
    const slot = h.track(1);
    h.beginTick(10);
    // A drone has no legs. Recording it must not leave a stale leg capsule.
    h.record(1, { ...HUMANOID_STD, zones: [
      HUMANOID_STD.zones[0],
      HUMANOID_STD.zones[1],
      { ...HUMANOID_STD.zones[2], present: false },
    ] }, 0, 0, 0, 1);
    const v = createVolume();
    expect(h.sample(slot, HITZONE.Legs, 10, v)).toBe(false);
    expect(h.sample(slot, HITZONE.Torso, 10, v)).toBe(true);
  });

  test("runs out of slots rather than corrupting one", () => {
    const h = new HitboxHistory();
    for (let i = 1; i <= LAG_COMP_MAX_TRACKED; i++) expect(h.track(i)).toBeGreaterThanOrEqual(0);
    // -1 means "not lag-compensated", which the resolver skips. Silently
    // wrapping to slot 0 would let entity 65 be shot by aiming at entity 1.
    expect(h.track(LAG_COMP_MAX_TRACKED + 1)).toBe(-1);
  });
});

describe("rewindMsFor", () => {
  test("is half the round trip plus the interpolation buffer", () => {
    expect(rewindMsFor(80)).toBeCloseTo(40 + INTERP_BUFFER_MS, 6);
  });

  test("clamps at the brief's 250 ms", () => {
    // §11.4 proposes 200 ms; that change is not accepted, so 250 it is.
    expect(rewindMsFor(5000)).toBe(LAG_COMP_MAX_MS);
    expect(LAG_COMP_MAX_MS).toBe(250);
  });

  test("never goes negative", () => {
    expect(rewindMsFor(-500)).toBe(0);
  });
});

describe("resolveShot — the rewind actually rewinds", () => {
  test("a shot at where the target IS misses a laggy shooter's screen", () => {
    // The control case. With zero rewind, aiming at the target's present
    // position hits; that is what the rest of these tests are measured against.
    const history = walkingHistory(100);
    const shot = aimAtTorso(0);
    resolveShot(history, OPEN_WORLD, SHOOTER_EID, M1_WEAPON, shot, 100, 0, targets(history), out);
    expect(out.hitEid).toBe(TARGET_EID);
    expect(out.zone).toBe(HITZONE.Torso);
  });

  test("a 200 ms shooter hits where the target WAS, not where it is", () => {
    // 200 ms of rewind at 6 m/s is 1.2 m behind — nearly four body widths.
    // Aiming at the present position must now MISS, and aiming at the rewound
    // position must HIT. Both halves matter: only asserting the second would
    // pass even if the rewind did nothing.
    const history = walkingHistory(100);
    const rewindMs = 200;
    const behind = -(rewindMs / 1000) * 6;

    resolveShot(
      history,
      OPEN_WORLD,
      SHOOTER_EID,
      M1_WEAPON,
      aimAtTorso(0),
      100,
      rewindMs,
      targets(history),
      out,
    );
    expect(out.hitEid).toBe(0);

    resolveShot(
      history,
      OPEN_WORLD,
      SHOOTER_EID,
      M1_WEAPON,
      aimAtTorso(behind),
      100,
      rewindMs,
      targets(history),
      out,
    );
    expect(out.hitEid).toBe(TARGET_EID);
  });

  test("the sub-tick stamp moves the rewind target by less than one tick", () => {
    // The whole point of the byte: at 6 m/s a full tick is 20 cm, and a
    // 250–400 ms TTK cannot afford to quantise that. A shot stamped at the end
    // of a tick must resolve against a later position than one stamped at the
    // start.
    const history = walkingHistory(100);
    const v = createVolume();
    const slot = history.track(TARGET_EID);

    const early = 100 + 0 / 255 - 100 / TICK_MS;
    const late = 100 + 254 / 255 - 100 / TICK_MS;
    history.sample(slot, HITZONE.Torso, early, v);
    const xEarly = v.ax;
    history.sample(slot, HITZONE.Torso, late, v);
    const xLate = v.ax;

    expect(xLate).toBeGreaterThan(xEarly);
    const perTick = 6 * (TICK_MS / 1000);
    expect(xLate - xEarly).toBeLessThan(perTick);
    expect(xLate - xEarly).toBeGreaterThan(perTick * 0.9);
  });

  test("a rewind older than the ring resolves nothing rather than guessing", () => {
    const history = walkingHistory(100);
    resolveShot(
      history,
      OPEN_WORLD,
      SHOOTER_EID,
      M1_WEAPON,
      aimAtTorso(0),
      100,
      // 20 ticks back, against a 16-tick ring.
      20 * TICK_MS,
      targets(history),
      out,
    );
    expect(out.hitEid).toBe(0);
  });
});

describe("resolveShot — walls", () => {
  const wall = new StaticAabbWorld([
    box(-100, -1, -100, 100, 0, 100),
    box(-3, 0, -6, 3, 3, -5),
  ]);

  test("a wall between shooter and target blocks the round", () => {
    const history = walkingHistory(100);
    resolveShot(history, wall, SHOOTER_EID, M1_WEAPON, aimAtTorso(0), 100, 0, targets(history), out);
    expect(out.hitEid).toBe(0);
    expect(out.material).toBe(IMPACT_MATERIAL.Concrete);
    expect(out.distance).toBeLessThan(6);
  });

  test("the wall check uses PRESENT geometry, so it blocks a rewound shot too", () => {
    // architecture §4: static geometry does not move, so there is nothing to
    // rewind. A rewound target standing behind a wall is still behind it.
    const history = walkingHistory(100);
    resolveShot(
      history,
      wall,
      SHOOTER_EID,
      M1_WEAPON,
      aimAtTorso(-1.2),
      100,
      200,
      targets(history),
      out,
    );
    expect(out.hitEid).toBe(0);
  });

  test("a miss into open air reports the end of the round's travel", () => {
    const history = walkingHistory(100);
    resolveShot(
      history,
      OPEN_WORLD,
      SHOOTER_EID,
      M1_WEAPON,
      shotAt(0, 0.6),
      100,
      0,
      targets(history),
      out,
    );
    expect(out.hitEid).toBe(0);
    expect(out.distance).toBe(M1_WEAPON.rangeM);
  });
});

describe("resolveShot — zones and damage", () => {
  function still(): HitboxHistory {
    const h = new HitboxHistory();
    h.track(TARGET_EID);
    h.beginTick(100);
    h.record(TARGET_EID, HUMANOID_STD, 0, 0, -10, 1);
    return h;
  }

  function fireAt(y: number, history: HitboxHistory): void {
    const s = createFiredShot();
    const dy = y - EYE_Y;
    const dz = -10;
    const len = Math.sqrt(dy * dy + dz * dz);
    s.originX = 0;
    s.originY = EYE_Y;
    s.originZ = 0;
    s.dirX = 0;
    s.dirY = dy / len;
    s.dirZ = dz / len;
    resolveShot(history, OPEN_WORLD, SHOOTER_EID, M1_WEAPON, s, 100, 0, targets(history), out);
  }

  test("the head is a separate zone and does more damage", () => {
    const h = still();
    fireAt(1.665, h);
    expect(out.hitEid).toBe(TARGET_EID);
    expect(out.zone).toBe(HITZONE.Head);
    const head = out.damage;

    fireAt(1.18, h);
    expect(out.zone).toBe(HITZONE.Torso);
    expect(head).toBeGreaterThan(out.damage);
  });

  test("legs do less than the torso", () => {
    const h = still();
    fireAt(1.18, h);
    const torso = out.damage;
    fireAt(0.45, h);
    expect(out.zone).toBe(HITZONE.Legs);
    expect(out.damage).toBeLessThan(torso);
  });

  test("a hit on flesh reports flesh, and rounds damage once", () => {
    const h = still();
    fireAt(1.18, h);
    expect(out.material).toBe(IMPACT_MATERIAL.Flesh);
    expect(Number.isInteger(out.damage)).toBe(true);
    expect(out.damage).toBeGreaterThan(0);
  });

  test("nearest zone wins when volumes overlap along the ray", () => {
    // The head sphere sits above the torso capsule, but a steep downward shot
    // passes through both. It must resolve as a headshot, not a body shot.
    const h = new HitboxHistory();
    h.track(TARGET_EID);
    h.beginTick(100);
    h.record(TARGET_EID, HUMANOID_STD, 0, 0, -3, 1);
    const s = createFiredShot();
    const dy = 1.665 - 4;
    const dz = -3;
    const len = Math.sqrt(dy * dy + dz * dz);
    s.originX = 0;
    s.originY = 4;
    s.originZ = 0;
    s.dirX = 0;
    s.dirY = dy / len;
    s.dirZ = dz / len;
    resolveShot(h, OPEN_WORLD, SHOOTER_EID, M1_WEAPON, s, 100, 0, targets(h), out);
    expect(out.zone).toBe(HITZONE.Head);
  });

  test("you cannot shoot yourself", () => {
    const h = still();
    const self: CombatTarget[] = [
      { eid: SHOOTER_EID, slot: h.track(SHOOTER_EID), hitbox: HUMANOID_STD, alive: true },
    ];
    h.beginTick(100);
    h.record(SHOOTER_EID, HUMANOID_STD, 0, 0, -10, 1);
    resolveShot(h, OPEN_WORLD, SHOOTER_EID, M1_WEAPON, aimAtTorso(0), 100, 0, self, out);
    expect(out.hitEid).toBe(0);
  });

  test("a dead target is not a target", () => {
    const h = still();
    const dead: CombatTarget[] = [
      { eid: TARGET_EID, slot: h.track(TARGET_EID), hitbox: HUMANOID_STD, alive: false },
    ];
    resolveShot(h, OPEN_WORLD, SHOOTER_EID, M1_WEAPON, aimAtTorso(0), 100, 0, dead, out);
    expect(out.hitEid).toBe(0);
  });

  test("an untracked target is skipped rather than crashing", () => {
    const h = still();
    const untracked: CombatTarget[] = [
      { eid: TARGET_EID, slot: -1, hitbox: HUMANOID_STD, alive: true },
    ];
    resolveShot(h, OPEN_WORLD, SHOOTER_EID, M1_WEAPON, aimAtTorso(0), 100, 0, untracked, out);
    expect(out.hitEid).toBe(0);
  });

  test("damage falls off with range", () => {
    const near = new HitboxHistory();
    near.track(TARGET_EID);
    near.beginTick(100);
    near.record(TARGET_EID, HUMANOID_STD, 0, 0, -10, 1);

    const far = new HitboxHistory();
    far.track(TARGET_EID);
    far.beginTick(100);
    far.record(TARGET_EID, HUMANOID_STD, 0, 0, -55, 1);

    const s = createFiredShot();
    s.originY = EYE_Y;
    const d = aimDirection(0, Math.atan2(1.18 - EYE_Y, 10), createDir3());
    s.dirX = d.x;
    s.dirY = d.y;
    s.dirZ = d.z;

    resolveShot(near, OPEN_WORLD, SHOOTER_EID, M1_WEAPON, s, 100, 0, targets(near), out);
    const nearDamage = out.damage;

    const sFar = createFiredShot();
    sFar.originY = EYE_Y;
    const dFar = aimDirection(0, Math.atan2(1.18 - EYE_Y, 55), createDir3());
    sFar.dirX = dFar.x;
    sFar.dirY = dFar.y;
    sFar.dirZ = dFar.z;
    resolveShot(far, OPEN_WORLD, SHOOTER_EID, M1_WEAPON, sFar, 100, 0, targets(far), out);

    expect(out.hitEid).toBe(TARGET_EID);
    expect(out.damage).toBeLessThan(nearDamage);
  });
});

describe("crouching", () => {
  test("a crouched player is a smaller target in every axis", () => {
    // Scaling only height would leave the torso as wide as ever, which is the
    // "crouch is free" bug — and it is invisible until someone tests the edges.
    const h = new HitboxHistory();
    const slot = h.track(TARGET_EID);
    h.beginTick(100);
    h.record(TARGET_EID, HUMANOID_STD, 0, 0, -10, MOVE.hullCrouchHeight / MOVE.hullHeight);

    const v = createVolume();
    h.sample(slot, HITZONE.Torso, 100, v);
    expect(v.radius).toBeLessThan(HUMANOID_STD.zones[HITZONE.Torso]!.radius);

    h.sample(slot, HITZONE.Head, 100, v);
    expect(v.ay).toBeLessThan(HUMANOID_STD.zones[HITZONE.Head]!.y0);
  });
});
