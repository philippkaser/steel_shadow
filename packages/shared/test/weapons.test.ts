/**
 * The weapon step.
 *
 * `shared/sim/weapons.ts` is called by client prediction AND server authority.
 * The tests that matter are the ones that would catch the two sides drifting:
 * fire timing over a long burst, spray determinism, and the cone being
 * reproducible from nothing but the seed and the shot index.
 */

import { describe, expect, test } from "bun:test";
import {
  BUTTON,
  M1_WEAPON,
  TICK_HZ,
  coneOffset,
  createCharacterState,
  createFiredShot,
  createWeaponState,
  createWeaponStepResult,
  currentCone,
  damageAtRange,
  isReloading,
  reloadTicks,
  sprayOffset,
  stepWeapon,
  STATE,
  type Command,
  type FiredShot,
  type WeaponState,
} from "@steel/shared";

const cfg = M1_WEAPON;

function command(over: Partial<Command> = {}): Command {
  return { tick: 0, buttons: 0, moveX: 0, moveY: 0, yaw: 0, pitch: 0, subtick: 0, ...over };
}

function fresh(seed = 0x1234): WeaponState {
  const s = createWeaponState(cfg.id, seed);
  s.ammoMag = cfg.magazine;
  s.ammoReserve = cfg.reserve;
  // A weapon that has been idle is fully credited, so the first pull fires.
  s.fireCreditQ8 = cfg.fireIntervalQ8;
  return s;
}

const shots: FiredShot[] = Array.from({ length: 4 }, createFiredShot);
const result = createWeaponStepResult();
const char = createCharacterState(0, 0, 0);

/** Run `ticks` ticks with the given buttons; return every shot produced. */
function run(
  s: WeaponState,
  ticks: number,
  buttons: number,
  startTick = 1,
): { tick: number; shot: FiredShot }[] {
  const out: { tick: number; shot: FiredShot }[] = [];
  char.flags = STATE.Grounded;
  for (let i = 0; i < ticks; i++) {
    const tick = startTick + i;
    stepWeapon(s, command({ tick, buttons }), cfg, char, 1.62, tick, shots, result);
    for (let k = 0; k < result.shotCount; k++) {
      out.push({ tick, shot: { ...shots[k]! } });
    }
  }
  return out;
}

describe("fire timing", () => {
  test("the first round leaves on the tick the trigger is pulled", () => {
    const s = fresh();
    const fired = run(s, 1, 1 << BUTTON.Fire);
    expect(fired.length).toBe(1);
    expect(fired[0]!.tick).toBe(1);
  });

  test("sustained fire matches the configured RPM to within a round", () => {
    // 680 RPM at 30 Hz is a shot every 2.647 ticks — not an integer, which is
    // the entire reason fire credit accrues in 1/256ths instead of ticks.
    const s = fresh();
    const seconds = 4;
    s.ammoMag = 10_000;
    const fired = run(s, TICK_HZ * seconds, 1 << BUTTON.Fire);
    const expected = (cfg.rpm / 60) * seconds;
    expect(Math.abs(fired.length - expected)).toBeLessThanOrEqual(1);
  });

  test("a tick counter would NOT match — this is why the accumulator exists", () => {
    // 1800/n RPM is the only rate an integer tick count can express. 680 is
    // between 900 (2 ticks) and 600 (3 ticks), and rounding to either is a
    // 12–32% error in rate of fire.
    const ticksPerShot = (TICK_HZ * 60) / cfg.rpm;
    expect(Number.isInteger(ticksPerShot)).toBe(false);

    // Measured as DRIFT OVER A MAGAZINE rather than as instantaneous RPM error.
    //
    // At 680 RPM the rounding error was 80 RPM and the argument made itself. At
    // 220 it is about 5 RPM, which sounds harmless — and is not, because the
    // error is cumulative and the two sides have to stay bit-identical. Half a
    // tick per shot is a whole magazine ending several ticks apart, and the
    // question is never "is the rate close" but "do client and server fire the
    // same round on the same tick".
    const driftTicks = Math.abs(ticksPerShot - Math.round(ticksPerShot)) * cfg.magazine;
    expect(driftTicks).toBeGreaterThan(1);
  });

  test("holding the trigger through an empty magazine never over-fires", () => {
    const s = fresh();
    s.ammoMag = 5;
    s.ammoReserve = 0;
    const fired = run(s, 60, 1 << BUTTON.Fire);
    expect(fired.length).toBe(5);
    expect(s.ammoMag).toBe(0);
  });

  test("idling does not bank shots", () => {
    // Two seconds of a raised trigger must not produce a four-round burst on
    // the first tick of the next pull.
    const s = fresh();
    run(s, 60, 0);
    const fired = run(s, 1, 1 << BUTTON.Fire, 100);
    expect(fired.length).toBe(1);
  });

  test("semi-auto would need a fresh press per round", () => {
    // The VK-9 is auto; this asserts the branch exists and that auto is not
    // silently edge-triggered, which is the failure that looks like a stuck gun.
    expect(cfg.fireMode).toBe(0);
    const s = fresh();
    s.ammoMag = 10_000;
    const held = run(s, 30, 1 << BUTTON.Fire);
    // Derived from the rate rather than hardcoded, so retuning the weapon does
    // not silently turn this into an assertion about nothing.
    const expected = Math.floor(30 / ((TICK_HZ * 60) / cfg.rpm));
    expect(held.length).toBeGreaterThanOrEqual(expected);
  });
});

describe("sub-tick stamps", () => {
  test("the first round of a pull carries the command's own stamp", () => {
    const s = fresh();
    char.flags = STATE.Grounded;
    stepWeapon(
      s,
      command({ tick: 1, buttons: 1 << BUTTON.Fire, subtick: 200 }),
      cfg,
      char,
      1.62,
      1,
      shots,
      result,
    );
    expect(result.shotCount).toBe(1);
    expect(shots[0]!.subtick).toBe(200);
  });

  test("sustained fire derives its own offset from the fire-rate accumulator", () => {
    // Rounds after the first are paced by the weapon, not by the mouse, so
    // taking the command's stamp would put every round of a burst at the same
    // moment within its tick — which is exactly the 33 ms grid the byte exists
    // to remove.
    const s = fresh();
    s.ammoMag = 10_000;
    const fired = run(s, 30, 1 << BUTTON.Fire);
    const offsets = new Set(fired.slice(1).map((f) => f.shot.subtick));
    expect(offsets.size).toBeGreaterThan(1);
  });
});

describe("spray and cone", () => {
  test("the first round of a pattern has no offset at all", () => {
    const [yaw, pitch] = sprayOffset(cfg, 0);
    // `Math.abs` because the degrees→radians conversion negates x, and −0 is
    // not `toBe(0)`. It is still exactly zero.
    expect(Math.abs(yaw)).toBe(0);
    expect(Math.abs(pitch)).toBe(0);
  });

  test("the pattern climbs before it drifts", () => {
    // The shape that makes burst discipline a skill: vertical first, then
    // horizontal. If this inverts, the weapon has quietly become a different gun.
    const rise = sprayOffset(cfg, 5)[1];
    const later = sprayOffset(cfg, 20)[1];
    expect(rise).toBeGreaterThan(0);
    expect(Math.abs(sprayOffset(cfg, 5)[0])).toBeLessThan(Math.abs(sprayOffset(cfg, 20)[0]));
    expect(later).toBeGreaterThan(rise * 0.8);
  });

  test("the pattern does not run off the end of the array", () => {
    const beyond = sprayOffset(cfg, cfg.spray.length + 40);
    expect(Number.isFinite(beyond[0])).toBe(true);
    expect(Number.isFinite(beyond[1])).toBe(true);
  });

  test("the cone is reproducible from seed and shot index alone", () => {
    // This is the property that makes the client's tracer land on the line the
    // server resolved the hit along. Break it and the two disagree silently.
    const a: [number, number] = [0, 0];
    const b: [number, number] = [0, 0];
    for (let i = 0; i < 32; i++) {
      coneOffset(0xabcdef, i, 0.05, a);
      coneOffset(0xabcdef, i, 0.05, b);
      expect(a[0]).toBe(b[0]);
      expect(a[1]).toBe(b[1]);
    }
  });

  test("different seeds give different cones", () => {
    const a: [number, number] = [0, 0];
    const b: [number, number] = [0, 0];
    coneOffset(1, 7, 0.05, a);
    coneOffset(2, 7, 0.05, b);
    expect(a[0]).not.toBe(b[0]);
  });

  test("the cone stays inside its radius", () => {
    const out: [number, number] = [0, 0];
    const cone = 0.05;
    for (let i = 0; i < 2000; i++) {
      coneOffset(0x55aa, i, cone, out);
      expect(Math.sqrt(out[0] * out[0] + out[1] * out[1])).toBeLessThanOrEqual(cone + 1e-12);
    }
  });

  test("ADS is tighter than the hip, and crouching is tighter than standing", () => {
    const s = fresh();
    const hip = currentCone(cfg, s, STATE.Grounded, 0);
    const ads = currentCone(cfg, s, STATE.Grounded | STATE.Ads, 0);
    const crouched = currentCone(cfg, s, STATE.Grounded | STATE.Crouched, 0);
    expect(ads).toBeLessThan(hip);
    expect(crouched).toBeLessThan(hip);
  });

  test("moving and being airborne both open the cone", () => {
    const s = fresh();
    const still = currentCone(cfg, s, STATE.Grounded, 0);
    expect(currentCone(cfg, s, STATE.Grounded, 6)).toBeGreaterThan(still);
    expect(currentCone(cfg, s, 0, 0)).toBeGreaterThan(still);
  });

  test("sustained fire actually reaches the bloom cap", () => {
    // The bug this guards is a whole SYSTEM being inert without anyone
    // noticing. Bloom used to decay every tick, which put the cooling rate in a
    // race against the heating rate — and at 680 RPM the config lost that race
    // by a small margin, so bloom sat at zero for the entire life of the
    // weapon while reading as a tuned feature in the feel lab.
    const s = fresh();
    s.ammoMag = 10_000;
    run(s, 60, 1 << BUTTON.Fire);
    expect(s.bloom).toBeCloseTo(cfg.cone.bloomMax, 6);
  });

  test("a gun does not cool down while the trigger is held", () => {
    // Bloom must rise monotonically through a burst. At 680 RPM a round leaves
    // every 1.6 ticks, so a third of the ticks in a sustained burst fire
    // nothing — if any of those cooled the gun this walks backwards.
    const s = fresh();
    s.ammoMag = 10_000;
    let last = 0;
    for (let t = 1; t <= 40; t++) {
      run(s, 1, 1 << BUTTON.Fire, t);
      expect(s.bloom).toBeGreaterThanOrEqual(last);
      last = s.bloom;
    }
  });

  test("bloom accumulates while firing and decays while not", () => {
    const s = fresh();
    s.ammoMag = 10_000;
    run(s, 20, 1 << BUTTON.Fire);
    const hot = s.bloom;
    expect(hot).toBeGreaterThan(0);
    run(s, 60, 0, 100);
    expect(s.bloom).toBeLessThan(hot);
    expect(s.bloom).toBe(0);
  });

  test("bloom is capped", () => {
    const s = fresh();
    s.ammoMag = 100_000;
    run(s, 600, 1 << BUTTON.Fire);
    expect(s.bloom).toBeLessThanOrEqual(cfg.cone.bloomMax);
  });

  test("the cone does NOT repeat itself every burst", () => {
    // The bug this guards: the cone used to be keyed on `shotIndex`, which
    // resets to 0 after every pause. So every burst in the raid drew the
    // identical cone sequence, and the first round of each was thrown the same
    // way, by the same amount, all match. At the old 2.4° hip cone that was up
    // to a metre off the crosshair at 25 m — every single time you opened fire.
    // It is not randomness if it repeats; it is a per-player aiming bias.
    const s = fresh();
    const firstRounds: string[] = [];
    for (let burst = 0; burst < 6; burst++) {
      const start = 1 + burst * 100;
      const shots = run(s, 4, 1 << BUTTON.Fire, start);
      run(s, cfg.sprayResetTicks + 4, 0, start + 4); // long enough to reset the spray
      expect(shots.length).toBeGreaterThan(0);
      // The spray index HAS reset — that part is deliberate and stays.
      expect(shots[0]!.shot.shotIndex).toBe(0);
      firstRounds.push(`${shots[0]!.shot.dirX},${shots[0]!.shot.dirY}`);
    }
    expect(new Set(firstRounds).size).toBe(firstRounds.length);
  });

  test("the monotonic counter survives a magazine and does not reset with the spray", () => {
    const s = fresh();
    run(s, 40, 1 << BUTTON.Fire);
    const afterBurst = s.shotSeq;
    expect(afterBurst).toBeGreaterThan(0);
    run(s, cfg.sprayResetTicks + 4, 0, 100);
    expect(s.shotIndex).toBe(0); // spray reset
    expect(s.shotSeq).toBe(afterBurst); // counter did not
  });

  test("the spray index resets after a long enough pause", () => {
    const s = fresh();
    s.ammoMag = 10_000;
    run(s, 20, 1 << BUTTON.Fire);
    expect(s.shotIndex).toBeGreaterThan(0);
    run(s, cfg.sprayResetTicks + 2, 0, 100);
    expect(s.shotIndex).toBe(0);
  });
});

describe("where the rounds actually land", () => {
  /**
   * The spray pattern is learnable — you pull down against it — so the honest
   * measure of "how accurate is this gun" is the residual AFTER perfect
   * compensation, which is the random cone alone. These are the numbers the
   * weapon was tuned against; a retune that breaks them is a design change and
   * should have to say so.
   *
   * Reference widths: a torso is ~0.5 m across, a head ~0.27 m.
   */
  function residualM(distance: number, ads: boolean, shots: number, samples = 200): number {
    const flags = STATE.Grounded | (ads ? STATE.Ads : 0);
    const out: [number, number] = [0, 0];
    let sum = 0;
    for (let sample = 0; sample < samples; sample++) {
      const s = fresh(1234 + sample * 977);
      for (let i = 0; i < shots; i++) {
        const cone = currentCone(cfg, s, flags, 0);
        coneOffset(s.seed, i, cone, out);
        if (i === shots - 1) sum += Math.hypot(Math.tan(out[0]), Math.tan(out[1])) * distance;
        s.bloom = Math.min(cfg.cone.bloomMax, s.bloom + cfg.cone.bloomPerShot);
      }
    }
    return sum / samples;
  }

  test("an aimed first round goes where the crosshair is", () => {
    // Inside a head at 25 m, and near-exact at 10 m. This is the property the
    // monotonic-counter fix restored: it used to be a fixed per-player offset
    // of up to a metre at this range, identical on every burst of the match.
    expect(residualM(10, true, 1)).toBeLessThan(0.02);
    expect(residualM(25, true, 1)).toBeLessThan(0.05);
  });

  test("an aimed eight-round burst stays on a torso at 25 m", () => {
    expect(residualM(25, true, 8)).toBeLessThan(0.25);
  });

  test("sustained aimed fire stops being reliable, which is the point", () => {
    // Half a torso by round 30: suppression, not a kill. If this ever drops
    // below a torso width the weapon has no reason to be burst-fired.
    expect(residualM(25, true, 30)).toBeGreaterThan(0.25);
  });

  test("hip fire is a close-range tool and says so at range", () => {
    // On a torso at 10 m, off one at 25 m. That gap IS the ADS button.
    expect(residualM(10, false, 1)).toBeLessThan(0.25);
    expect(residualM(25, false, 1)).toBeGreaterThan(0.35);
    expect(residualM(25, false, 1)).toBeGreaterThan(residualM(25, true, 1) * 10);
  });

  test("the spray climb is compensatable, not a coin toss", () => {
    // Monotonic for the first third: the climb has to be learnable before the
    // horizontal wander starts, or there is nothing to learn.
    const climb = cfg.spray.map((p) => p[1]);
    for (let i = 1; i < 8; i++) expect(climb[i]!).toBeGreaterThan(climb[i - 1]!);
    // And bounded: 2.55° is 1.1 m at 25 m, which a player can pull through.
    expect(Math.max(...climb) * (180 / Math.PI)).toBeLessThan(3);
  });
});

describe("reload", () => {
  test("R starts a reload and it completes after the configured ticks", () => {
    const s = fresh();
    s.ammoMag = 10;
    const t0 = 50;
    char.flags = STATE.Grounded;
    stepWeapon(s, command({ tick: t0, buttons: 1 << BUTTON.Reload }), cfg, char, 1.62, t0, shots, result);
    expect(isReloading(s, t0)).toBe(true);
    expect(s.reloadEndTick).toBe(t0 + reloadTicks(cfg, 10));

    run(s, cfg.reloadTacticalTicks + 2, 0, t0 + 1);
    expect(s.ammoMag).toBe(cfg.magazine);
    expect(s.ammoReserve).toBe(cfg.reserve - (cfg.magazine - 10));
  });

  test("an empty reload is slower than a tactical one", () => {
    expect(reloadTicks(cfg, 0)).toBeGreaterThan(reloadTicks(cfg, 1));
  });

  test("the trigger cannot fire mid-reload", () => {
    const s = fresh();
    s.ammoMag = 10;
    const t0 = 50;
    char.flags = STATE.Grounded;
    stepWeapon(s, command({ tick: t0, buttons: 1 << BUTTON.Reload }), cfg, char, 1.62, t0, shots, result);
    const fired = run(s, 10, 1 << BUTTON.Fire, t0 + 1);
    expect(fired.length).toBe(0);
  });

  test("a full magazine refuses to reload", () => {
    const s = fresh();
    const t0 = 50;
    char.flags = STATE.Grounded;
    stepWeapon(s, command({ tick: t0, buttons: 1 << BUTTON.Reload }), cfg, char, 1.62, t0, shots, result);
    expect(isReloading(s, t0)).toBe(false);
  });

  test("firing dry starts a reload rather than doing nothing", () => {
    const s = fresh();
    s.ammoMag = 0;
    const t0 = 50;
    char.flags = STATE.Grounded;
    stepWeapon(s, command({ tick: t0, buttons: 1 << BUTTON.Fire }), cfg, char, 1.62, t0, shots, result);
    expect(result.dryFire).toBe(true);
    expect(isReloading(s, t0)).toBe(true);
  });

  test("holding R does not restart the reload every tick", () => {
    const s = fresh();
    s.ammoMag = 10;
    const t0 = 50;
    char.flags = STATE.Grounded;
    stepWeapon(s, command({ tick: t0, buttons: 1 << BUTTON.Reload }), cfg, char, 1.62, t0, shots, result);
    const end = s.reloadEndTick;
    run(s, 5, 1 << BUTTON.Reload, t0 + 1);
    expect(s.reloadEndTick).toBe(end);
  });
});

describe("damage falloff", () => {
  test("full damage inside the near band", () => {
    expect(damageAtRange(cfg, 0)).toBeCloseTo(cfg.damage, 6);
    expect(damageAtRange(cfg, 25)).toBeCloseTo(cfg.damage, 6);
  });

  test("interpolates linearly between table points", () => {
    // Halfway between 25m (×1) and 55m (×0.62) is ×0.81.
    expect(damageAtRange(cfg, 40)).toBeCloseTo(cfg.damage * 0.81, 6);
  });

  test("clamps to the last multiplier beyond the table", () => {
    expect(damageAtRange(cfg, 500)).toBeCloseTo(cfg.damage * 0.62, 6);
  });

  test("a headshot at range still beats a body shot up close", () => {
    // The property that makes aim worth more than positioning, stated as a
    // number so a falloff change cannot quietly invert it.
    const headFar = damageAtRange(cfg, 55) * 2.1;
    const bodyNear = damageAtRange(cfg, 0) * 1.0;
    expect(headFar).toBeGreaterThan(bodyNear);
  });
});

describe("determinism", () => {
  test("two independent runs of the same command stream agree exactly", () => {
    // Client and server are exactly this: the same code over the same commands.
    // If this ever fails, prediction is producing corrections on every shot.
    const a = fresh(0xfeed);
    const b = fresh(0xfeed);
    a.ammoMag = 200;
    b.ammoMag = 200;

    const firedA = run(a, 120, 1 << BUTTON.Fire);
    const firedB = run(b, 120, 1 << BUTTON.Fire);

    expect(firedA.length).toBe(firedB.length);
    for (let i = 0; i < firedA.length; i++) {
      expect(firedA[i]!.shot.dirX).toBe(firedB[i]!.shot.dirX);
      expect(firedA[i]!.shot.dirY).toBe(firedB[i]!.shot.dirY);
      expect(firedA[i]!.shot.dirZ).toBe(firedB[i]!.shot.dirZ);
      expect(firedA[i]!.shot.shotIndex).toBe(firedB[i]!.shot.shotIndex);
      expect(firedA[i]!.shot.subtick).toBe(firedB[i]!.shot.subtick);
    }
    expect(a.ammoMag).toBe(b.ammoMag);
    expect(a.fireCreditQ8).toBe(b.fireCreditQ8);
    expect(a.bloom).toBe(b.bloom);
  });
});
