/**
 * The ARC-90's amp: what it costs to wind one up.
 *
 * The beam is the one weapon in the game built entirely out of costs — 0.73 s
 * of wind-up you cannot hide, 2.5 s you cannot stop, 0.8 s of vent afterwards,
 * and a raise twice as long as anything else's. Every one of those is a config
 * number, and a config number that nothing enforces is a number that changes
 * nothing a player can feel.
 *
 * One of them was not enforced. The amp wound up on an EMPTY MAGAZINE, where it
 * pegged at full and stayed there — a charge orb at full brightness and a full
 * amp bar on a weapon that could not fire, and the only dry trigger in the game
 * that neither clicked nor started a reload.
 *
 * The vent and the raise were already enforced, by the `isBusy` branch that
 * returns before the fire switch and zeroes the charge on its way past. They are
 * tested here anyway, and not as padding: that branch is several screens above
 * the code that would otherwise have to remember them, so it is exactly the kind
 * of guard a later edit removes without noticing what it was carrying.
 *
 * These tests are written against the costs rather than against the branch, so
 * they survive the branch being rewritten.
 */

import { describe, expect, test } from "bun:test";
import {
  BUTTON,
  FireMode,
  STATE,
  createCharacterState,
  createFiredShot,
  createWeaponState,
  createWeaponStepResult,
  equipWeapon,
  isVenting,
  stepWeapon,
  weaponByKey,
  type Command,
  type FiredShot,
  type WeaponState,
} from "@steel/shared";

const cfg = weaponByKey("arc90")!;
const FIRE = 1 << BUTTON.Fire;

const shots: FiredShot[] = Array.from({ length: 4 }, createFiredShot);
const result = createWeaponStepResult();
const char = createCharacterState(0, 0, 0);

function command(tick: number, buttons: number): Command {
  return { tick, buttons, moveX: 0, moveY: 0, yaw: 0, pitch: 0, subtick: 0 };
}

function fresh(): WeaponState {
  return equipWeapon(createWeaponState(cfg.id, 0x1234), cfg, 0x1234);
}

/**
 * Run `ticks` ticks and report what happened. `raiseTicks` is the loadout's
 * remaining raise, counted down by the caller in real play.
 */
function run(
  s: WeaponState,
  ticks: number,
  buttons: number,
  startTick: number,
  raiseTicks = 0,
): { shots: number; started: number; ended: number; dry: number; lastTick: number } {
  char.flags = STATE.Grounded;
  let fired = 0;
  let started = 0;
  let ended = 0;
  let dry = 0;
  let tick = startTick;
  for (let i = 0; i < ticks; i++) {
    tick = startTick + i;
    const raise = Math.max(0, raiseTicks - i);
    stepWeapon(s, command(tick, buttons), cfg, char, 1.62, tick, shots, result, raise);
    fired += result.shotCount;
    if (result.beamStarted) started++;
    if (result.beamEnded) ended++;
    if (result.dryFire) dry++;
  }
  return { shots: fired, started, ended, dry, lastTick: tick };
}

test("the ARC-90 is the weapon under test", () => {
  expect(cfg.fireMode).toBe(FireMode.Beam);
  expect(cfg.beam.chargeTicks).toBeGreaterThan(1);
  expect(cfg.beam.ventTicks).toBeGreaterThan(1);
});

describe("the wind-up is real", () => {
  test("nothing leaves the barrel until the amp is charged", () => {
    const s = fresh();
    const before = run(s, cfg.beam.chargeTicks - 1, FIRE, 1);
    expect(before.shots).toBe(0);
    expect(before.started).toBe(0);
    expect(s.charge).toBe(cfg.beam.chargeTicks - 1);
  });

  test("it catches on the tick the charge completes, and commits", () => {
    const s = fresh();
    const caught = run(s, cfg.beam.chargeTicks, FIRE, 1);
    expect(caught.started).toBe(1);
    expect(s.beamActive).toBe(true);

    // Releasing does nothing: the beam runs until the magazine is dry.
    const after = run(s, 10, 0, 1 + cfg.beam.chargeTicks);
    expect(after.ended).toBe(0);
    expect(s.beamActive).toBe(true);
    expect(after.shots).toBe(10);
  });

  test("releasing before it catches bleeds the charge away", () => {
    const s = fresh();
    run(s, cfg.beam.chargeTicks - 2, FIRE, 1);
    const held = s.charge;
    expect(held).toBeGreaterThan(0);
    run(s, 1, 0, 100);
    expect(s.charge).toBe(held - cfg.beam.dischargePerTick);
  });
});

describe("the costs a wind-up cannot be banked across", () => {
  test("it does not wind up while the amp is venting", () => {
    const s = fresh();
    // Empty it into one discharge, which burns out and starts the vent.
    s.ammoMag = 2;
    const burnout = run(s, cfg.beam.chargeTicks + 6, FIRE, 1);
    expect(s.beamActive).toBe(false);
    const ventStart = burnout.lastTick + 1;
    expect(isVenting(s, ventStart)).toBe(true);
    // Derived from the state rather than counted forward: the vent starts on
    // the tick the magazine ran out, which is not the tick this test stopped.
    const ventTicks = s.ventEndTick - ventStart;
    expect(ventTicks).toBeGreaterThan(0);

    // Hold the trigger through the whole vent with a full magazine waiting.
    s.ammoMag = cfg.magazine;
    s.charge = 0;
    const during = run(s, ventTicks, FIRE, ventStart);
    expect(during.started).toBe(0);
    expect(s.charge).toBe(0);
  });

  test("it does not wind up while the weapon is still coming up", () => {
    const s = fresh();
    const raise = cfg.raiseTicks;
    expect(raise).toBeGreaterThan(0);
    const during = run(s, raise, FIRE, 1, raise);
    expect(during.started).toBe(0);
    expect(s.charge).toBe(0);
  });

  test("the raise DELAYS the beam, it does not merely gate the catch", () => {
    const raised = fresh();
    const notRaised = fresh();
    // One tick short of what a raised weapon needs, which is exactly what a
    // weapon that did not have to come up has already spent.
    const ticks = cfg.raiseTicks + cfg.beam.chargeTicks - 1;
    run(raised, ticks, FIRE, 1, cfg.raiseTicks);
    run(notRaised, ticks, FIRE, 1, 0);
    // The one that had to come up first is still short by the raise.
    expect(raised.beamActive).toBe(false);
    expect(notRaised.beamActive).toBe(true);
  });
});

describe("a dry amp", () => {
  test("does not charge, and does not sit pegged at full", () => {
    const s = fresh();
    s.ammoMag = 0;
    s.ammoReserve = 0;
    run(s, cfg.beam.chargeTicks * 3, FIRE, 1);
    expect(s.charge).toBe(0);
    expect(s.beamActive).toBe(false);
  });

  test("clicks on the press, like every other weapon's dry trigger", () => {
    const s = fresh();
    s.ammoMag = 0;
    s.ammoReserve = 0;
    // One press, held. The click is on the edge, so exactly one.
    const held = run(s, 8, FIRE, 1);
    expect(held.dry).toBe(1);
  });

  test("starts a reload on the press, like every other weapon", () => {
    const s = fresh();
    s.ammoMag = 0;
    s.ammoReserve = cfg.magazine;
    run(s, 1, FIRE, 1);
    expect(s.reloadEndTick).toBeGreaterThan(0);
  });

  test("but not while venting — the burnout is meant to be dead time", () => {
    // Enforced by the `isBusy` branch, not by the beam's own case.
    const s = fresh();
    s.ammoMag = 0;
    s.ammoReserve = cfg.magazine;
    s.ventEndTick = 40;
    run(s, 1, FIRE, 1);
    expect(s.reloadEndTick).toBe(0);
  });

  test("a magazine that arrives mid-hold winds the amp up from zero", () => {
    const s = fresh();
    s.ammoMag = 0;
    s.ammoReserve = 0;
    run(s, 10, FIRE, 1);
    expect(s.charge).toBe(0);

    s.ammoMag = cfg.magazine;
    const after = run(s, cfg.beam.chargeTicks, FIRE, 11);
    // A full wind-up from the moment there was something to discharge — the
    // ten dry ticks bought no progress at all.
    expect(after.started).toBe(1);
  });
});
