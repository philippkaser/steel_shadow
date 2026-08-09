/**
 * The feel systems.
 *
 * These are the numbers CLAUDE.md is most explicit about, so they are the ones
 * worth asserting rather than eyeballing:
 *
 *   "Recoil is two independent systems: camera kick (returns to ~70%) and
 *    viewmodel kick (faster, more travel)."
 *   "Camera shake is a trauma model: shake = trauma², linear decay, sources
 *    add. Never drive a sine directly."
 *
 * `feel/recoil.ts` imports nothing from three or react precisely so this file
 * can exist — a spring that only runs inside a `useFrame` is a spring nobody
 * can check.
 */

import { beforeEach, describe, expect, test } from "bun:test";
import { ALL_WEAPONS, sustainedRoundsPerSec } from "@steel/shared";
import { CameraKick, TraumaShake, ViewmodelKick, reloadPose } from "../src/feel/recoil.ts";
import { applyWeaponFeel, feel, resetFeel } from "../src/feel/config.ts";

const DT = 1 / 120;
const DEG = 0.017453292519943295;

beforeEach(() => {
  resetFeel();
});

/**
 * Run a kick forward with no player input for `seconds`.
 *
 * `firing` matters: while the trigger is down, recovery stops at
 * `(1 − returnFrac)` of the peak; once released, the view recentres fully.
 */
function settle(kick: CameraKick, seconds: number, firing = true): number {
  let total = 0;
  for (let t = 0; t < seconds; t += DT) {
    kick.update(DT, 0, 0, firing);
    total += kick.deltaPitch;
  }
  return total;
}

describe("camera kick", () => {
  test("a shot moves the view up, over more than one frame", () => {
    const kick = new CameraKick();
    kick.addShot(0);
    kick.update(DT, 0, 0, true);
    const first = kick.deltaPitch;
    expect(first).toBeGreaterThan(0);
    // Not the whole kick at once — that is a teleporting crosshair, not recoil.
    expect(first).toBeLessThan(feel.view.camKickPitch * DEG);
  });

  test("it settles at (1 − returnFrac) of the kick — the brief's ~70% return", () => {
    const kick = new CameraKick();
    feel.view.camReturnFrac = 0.7;
    kick.addShot(0);
    const net = settle(kick, 4);
    const applied = feel.view.camKickPitch * DEG;
    // 70% of the kick came back; 30% of it is permanent until pulled down.
    expect(net).toBeCloseTo(applied * 0.3, 4);
    expect(kick.pitchDeg).toBeCloseTo(feel.view.camKickPitch * 0.3, 3);
  });

  test("returnFrac 1 comes all the way back, returnFrac 0 not at all", () => {
    const full = new CameraKick();
    feel.view.camReturnFrac = 1;
    full.addShot(0);
    expect(settle(full, 4)).toBeCloseTo(0, 4);

    const none = new CameraKick();
    feel.view.camReturnFrac = 0;
    none.addShot(0);
    expect(settle(none, 4)).toBeCloseTo(feel.view.camKickPitch * DEG, 4);
  });

  test("a burst accumulates rather than resetting", () => {
    const kick = new CameraKick();
    for (let i = 0; i < 5; i++) kick.addShot(i);
    settle(kick, 0.5);
    const five = kick.pitchDeg;

    const one = new CameraKick();
    one.addShot(0);
    settle(one, 0.5);
    expect(five).toBeGreaterThan(one.pitchDeg * 3);
  });

  test("pulling down eats the accumulated kick instead of stacking with it", () => {
    // The property that makes a spray controllable. Without it the player's
    // correction and the recoil are independent and the gun can never be held
    // on target — it just oscillates.
    const kick = new CameraKick();
    for (let i = 0; i < 8; i++) {
      kick.addShot(i);
      kick.update(DT, 0, 0, true);
    }
    // Let the spring catch up to what those eight shots asked for BEFORE
    // measuring. `pitchDeg` chases its target at `risePerSec`, so sampling it
    // one frame after the last shot measures a transient — and how big that
    // transient is depends on the ratio of kick-per-shot to rise rate, which
    // made this test fail the moment the weapon was retuned rather than when
    // the property it names actually broke.
    for (let i = 0; i < 30; i++) kick.update(DT, 0, 0, true);
    const climbed = kick.pitchDeg;
    expect(climbed).toBeGreaterThan(0);

    // Now pull down by more than the accumulated kick.
    for (let i = 0; i < 40; i++) kick.update(DT, -climbed * DEG * 0.1, 0, true);
    expect(kick.pitchDeg).toBeLessThan(climbed * 0.5);
  });

  test("horizontal kick ramps in rather than jolting on the first round", () => {
    // A first shot that jumps sideways reads as a broken gun, not as recoil.
    const kick = new CameraKick();
    kick.addShot(0);
    kick.update(DT, 0, 0, true);
    expect(Math.abs(kick.deltaYaw)).toBe(0);
  });

  test("releasing the trigger recentres the view completely", () => {
    // The regression for permanent view drift. With the trigger held, recovery
    // stops at 30% of the climb — correct, and the brief's intent. If it stayed
    // there after release, every burst would add another 30% and the player
    // would end up staring at the ceiling with no idea why.
    const kick = new CameraKick();
    for (let i = 0; i < 12; i++) {
      kick.addShot(i);
      kick.update(DT, 0, 0, true);
    }
    settle(kick, 1, true);
    const held = kick.pitchDeg;
    expect(held).toBeGreaterThan(0);

    settle(kick, 4, false);
    expect(kick.pitchDeg).toBeCloseTo(0, 4);
  });

  test("ten bursts do not accumulate view drift", () => {
    // The complaint this comes from was "suddenly looking in a different
    // direction". It was not sudden and it was not a jump: the view had been
    // creeping upward all session, because recovery ran at 7.5°/s against a
    // climb of 15.9°/s and every burst left more behind than the gap gave back.
    //
    // Recovery has to outrun the climb, which is a config number, not a
    // structural one — hence the assertion is on the OUTCOME (drift is bounded
    // near zero across many bursts) rather than on the rate.
    const kick = new CameraKick();
    const after: number[] = [];
    for (let burst = 0; burst < 10; burst++) {
      for (let i = 0; i < 6; i++) {
        kick.addShot(i);
        kick.update(DT, 0, 0, true);
      }
      settle(kick, 0.6, false);
      after.push(kick.pitchDeg);
    }
    // Bounded, and no worse at the tenth burst than at the second.
    expect(Math.abs(after[9]!)).toBeLessThan(0.05);
    expect(Math.abs(after[9]!)).toBeLessThanOrEqual(Math.abs(after[1]!) + 1e-6);
  });

  test("recovery outruns the climb, or the view creeps up all session", () => {
    // Asserted for EVERY weapon, not just whichever one the feel store happens
    // to be describing. The inequality is a relationship between three numbers
    // that all live in the same JSON file, so with five weapons it is five
    // chances to get it wrong — and getting it wrong is invisible until someone
    // has been holding a trigger for ten seconds.
    //
    // The check was against `M1_WEAPON.rpm` and the LIVE feel store, which
    // silently became a comparison between two different guns the moment the
    // store started following the equipped weapon.
    for (const cfg of ALL_WEAPONS) {
      const sustained = sustainedRoundsPerSec(cfg);
      const climbPerSec = sustained * (cfg.recoil.camera.kick / DEG);
      // Released: must beat the climb, or the view never comes home.
      expect(cfg.recoil.camera.recentrePerSec / DEG).toBeGreaterThan(climbPerSec);
      // Held: must LOSE to it, or the spray pattern has no vertical component.
      expect(cfg.recoil.camera.returnPerSec / DEG).toBeLessThan(climbPerSec);
    }
  });

  test("every weapon's bloom can actually reach its own cap", () => {
    // §22's "a decay that races its own accumulation is a system that does
    // nothing", checked per weapon. Bloom only decays while the weapon is NOT
    // firing, so the failure this catches is subtler than the original: a
    // `bloomPerShot` so small that a whole magazine cannot reach `bloomMax`,
    // which reads as a tuned spread that is really a constant.
    for (const cfg of ALL_WEAPONS) {
      if (cfg.cone.bloomMax === 0) continue; // the beam has no cone at all
      const shotsToCap = cfg.cone.bloomMax / cfg.cone.bloomPerShot;
      expect(shotsToCap).toBeLessThanOrEqual(cfg.magazine);
    }
  });

  test("reset clears everything, as a respawn must", () => {
    const kick = new CameraKick();
    for (let i = 0; i < 10; i++) kick.addShot(i);
    settle(kick, 0.2);
    kick.reset();
    kick.update(DT, 0, 0, true);
    expect(kick.pitchDeg).toBe(0);
    expect(kick.deltaPitch).toBe(0);
  });
});

describe("viewmodel kick", () => {
  test("is a SECOND system — independent of the camera in both directions", () => {
    // CLAUDE.md: "Recoil is two independent systems: camera kick (returns to
    // ~70%) and viewmodel kick (faster, more travel)." Independence is the
    // property worth asserting, because coupling them to one spring is the
    // classic mistake and it makes the gun feel welded to the camera.
    //
    // Deliberately NOT a comparison of their config numbers: the camera's rates
    // are degrees per second and the viewmodel's are approach rates per second.
    // An earlier version of this test compared them numerically and passed for
    // no reason at all.
    const vm = new ViewmodelKick();
    vm.addShot();
    for (let i = 0; i < 6; i++) vm.update(DT, 0, 0);
    const withDefaults = vm.offsetZ;

    // Move every camera number and the viewmodel must not notice.
    feel.view.camKickPitch *= 4;
    feel.view.camRisePerSec *= 4;
    feel.view.camReturnPerSec *= 4;
    feel.view.camRecentrePerSec *= 4;
    const vm2 = new ViewmodelKick();
    vm2.addShot();
    for (let i = 0; i < 6; i++) vm2.update(DT, 0, 0);
    expect(vm2.offsetZ).toBe(withDefaults);

    // And the reverse: a camera kick is unaffected by the viewmodel's config.
    resetFeel();
    const cam = new CameraKick();
    cam.addShot(0);
    cam.update(DT, 0, 0, true);
    const camDelta = cam.deltaPitch;
    feel.view.vmKickBack *= 8;
    feel.view.vmRisePerSec *= 8;
    const cam2 = new CameraKick();
    cam2.addShot(0);
    cam2.update(DT, 0, 0, true);
    expect(cam2.deltaPitch).toBe(camDelta);
  });

  test("the viewmodel returns fully — only the camera keeps a residual", () => {
    // The camera deliberately holds `1 − returnFrac` of the climb during a
    // spray; that is the brief's ~70% return and it is what makes a long burst
    // need correcting. The gun in your hands has no such thing — a viewmodel
    // that crept upward would simply drift off the bottom of the screen.
    const vm = new ViewmodelKick();
    for (let i = 0; i < 10; i++) {
      vm.addShot();
      vm.update(DT, 0, 0);
    }
    for (let t = 0; t < 3; t += DT) vm.update(DT, 0, 0);
    expect(vm.offsetZ).toBeCloseTo(0, 5);
    expect(vm.offsetY).toBeCloseTo(0, 5);
    expect(vm.rotX).toBeCloseTo(0, 5);
  });

  test("a shot pushes the model back and up, then it returns", () => {
    const vm = new ViewmodelKick();
    vm.addShot();
    for (let i = 0; i < 4; i++) vm.update(DT, 0, 0);
    expect(vm.offsetZ).toBeGreaterThan(0);
    expect(vm.rotX).toBeGreaterThan(0);

    for (let t = 0; t < 3; t += DT) vm.update(DT, 0, 0);
    expect(vm.offsetZ).toBeCloseTo(0, 4);
    expect(vm.rotX).toBeCloseTo(0, 4);
  });

  test("sway lags a turn and settles when the turn stops", () => {
    const vm = new ViewmodelKick();
    for (let i = 0; i < 30; i++) vm.update(DT, 0, 0.02);
    const swaying = vm.offsetX;
    expect(Math.abs(swaying)).toBeGreaterThan(0);

    for (let t = 0; t < 2; t += DT) vm.update(DT, 0, 0);
    expect(Math.abs(vm.offsetX)).toBeLessThan(Math.abs(swaying) * 0.1);
  });

  /**
   * The direction, not just the magnitude.
   *
   * Every sway test above this one wraps its assertion in `Math.abs`, which is
   * how the horizontal sign stayed wrong through M1 and M2 while the suite
   * stayed green: the gun LED the turn instead of trailing it, and "the weapon
   * sways the wrong way" is a thing a player notices immediately and a test
   * measuring only magnitude cannot see at all.
   *
   * Yaw is a rotation about +Y, so turning RIGHT decreases it.
   */
  test("turning right leaves the gun on the LEFT of the view — it trails", () => {
    const vm = new ViewmodelKick();
    for (let i = 0; i < 30; i++) vm.update(DT, 0, -0.02);
    expect(vm.offsetX).toBeLessThan(0);
  });

  test("turning left leaves the gun on the RIGHT of the view", () => {
    const vm = new ViewmodelKick();
    for (let i = 0; i < 30; i++) vm.update(DT, 0, 0.02);
    expect(vm.offsetX).toBeGreaterThan(0);
  });

  test("looking up drops the gun, looking down raises it", () => {
    const up = new ViewmodelKick();
    for (let i = 0; i < 30; i++) up.update(DT, 0.02, 0);
    expect(up.offsetY).toBeLessThan(0);

    const down = new ViewmodelKick();
    for (let i = 0; i < 30; i++) down.update(DT, -0.02, 0);
    expect(down.offsetY).toBeGreaterThan(0);
  });

  test("the gun rolls and turns INTO the sway, not against it", () => {
    const vm = new ViewmodelKick();
    for (let i = 0; i < 30; i++) vm.update(DT, 0, -0.02);
    // Trailing left, so the muzzle swings back towards centre (+yaw) and the
    // model rolls the other way. Opposite signs is the whole shape of it.
    expect(vm.rotY).toBeGreaterThan(0);
    expect(vm.rotZ).toBeLessThan(0);
  });

  test("sway rotation is bounded by its configured angle at full sway", () => {
    const vm = new ViewmodelKick();
    for (let i = 0; i < 200; i++) vm.update(DT, 0, 5);
    const DEG = Math.PI / 180;
    // The config says degrees AT THE LIMIT, so the limit is what it must hit —
    // this is what stops a multiplier creeping back into the spring.
    expect(Math.abs(vm.rotY)).toBeLessThanOrEqual(feel.view.vmSwayYawDeg * DEG + 1e-9);
    expect(Math.abs(vm.rotZ)).toBeLessThanOrEqual(feel.view.vmSwayRollDeg * DEG + 1e-9);
  });

  test("sway is clamped, so a flick does not throw the gun off screen", () => {
    const vm = new ViewmodelKick();
    for (let i = 0; i < 200; i++) vm.update(DT, 0, 5);
    expect(Math.abs(vm.offsetX)).toBeLessThanOrEqual(feel.view.vmSwayMax + 1e-9);
  });
});

describe("the reload pose", () => {
  const pose = () => ({ offsetY: 0, offsetZ: 0, rotX: 0, rotZ: 0 });

  test("is exactly neutral at both ends", () => {
    for (const p of [0, 1]) {
      const r = reloadPose(p, pose());
      expect(r.offsetY).toBe(0);
      expect(r.offsetZ).toBe(0);
      expect(r.rotX).toBe(0);
      expect(r.rotZ).toBe(0);
    }
  });

  test("the gun is all the way down through the magazine change", () => {
    const v = feel.view;
    // Anywhere inside the hold phase is the bottom of the dip.
    const mid = v.reloadDownFrac + v.reloadHoldFrac * 0.5;
    const r = reloadPose(mid, pose());
    expect(r.offsetY).toBeCloseTo(-v.reloadDipMetres, 6);
    expect(r.offsetZ).toBeCloseTo(v.reloadPullMetres, 6);
  });

  test("it goes down, holds, and comes back — three phases, not one dip", () => {
    const v = feel.view;
    const early = reloadPose(v.reloadDownFrac * 0.5, pose()).offsetY;
    const bottom = reloadPose(v.reloadDownFrac + v.reloadHoldFrac * 0.5, pose()).offsetY;
    const late = reloadPose(1 - (1 - v.reloadDownFrac - v.reloadHoldFrac) * 0.5, pose()).offsetY;
    expect(bottom).toBeLessThan(early);
    expect(late).toBeGreaterThan(bottom);
    expect(late).toBeLessThan(0);
  });

  /**
   * The animation is a function of PROGRESS, so it cannot drift out of step
   * with the ammo however long the reload is. A tactical and an empty reload
   * differ by about half a second and both have to land their return on the
   * frame the magazine refills.
   */
  test("is continuous — no jump anywhere across the reload", () => {
    let previous = reloadPose(0, pose()).offsetY;
    for (let i = 1; i <= 200; i++) {
      const now = reloadPose(i / 200, pose()).offsetY;
      expect(Math.abs(now - previous)).toBeLessThan(feel.view.reloadDipMetres * 0.2);
      previous = now;
    }
  });

  test("survives a config whose phase fractions sum past 1", () => {
    const v = feel.view;
    const down = v.reloadDownFrac;
    const hold = v.reloadHoldFrac;
    v.reloadDownFrac = 0.8;
    v.reloadHoldFrac = 0.8;
    try {
      // Degrades to "no time to return", never to a negative duration and a
      // pose that flips inside out.
      for (let i = 0; i <= 20; i++) {
        const r = reloadPose(i / 20, pose());
        expect(Number.isFinite(r.offsetY)).toBe(true);
        expect(r.offsetY).toBeLessThanOrEqual(0);
        expect(r.offsetY).toBeGreaterThanOrEqual(-v.reloadDipMetres - 1e-9);
      }
    } finally {
      v.reloadDownFrac = down;
      v.reloadHoldFrac = hold;
    }
  });
});

describe("trauma shake", () => {
  test("shake is trauma SQUARED, not trauma", () => {
    // The whole reason one number can serve a rifle round and a grenade: at
    // trauma 0.3 the shake is 9% of maximum, at 0.9 it is 81%.
    const low = new TraumaShake();
    const high = new TraumaShake();
    low.add(0.3);
    high.add(0.6);
    // Sample at the same phase by stepping both identically.
    low.update(DT);
    high.update(DT);
    const ratio = Math.abs(high.pitch) / Math.abs(low.pitch);
    // (0.6/0.3)² = 4, minus one frame of decay on each.
    expect(ratio).toBeGreaterThan(3.5);
    expect(ratio).toBeLessThan(4.5);
  });

  test("sources add, and the total is clamped at 1", () => {
    const s = new TraumaShake();
    s.add(0.4);
    expect(s.level).toBeCloseTo(0.4, 6);
    s.add(0.4);
    expect(s.level).toBeCloseTo(0.8, 6);
    s.add(0.9);
    expect(s.level).toBe(1);
  });

  test("decay is linear, not exponential", () => {
    // Exponential decay never actually reaches zero, so a long fight leaves a
    // permanent low-level tremor. Linear ends.
    const s = new TraumaShake();
    s.add(1);
    const rate = feel.view.traumaDecayPerSec;
    // Both samples derived from the rate so they stay INSIDE the decay window.
    // Fixed 0.25 s steps sampled past zero the moment the gun got heavier and
    // the decay rate went up, and a clamped zero is not evidence of anything.
    const step = 0.4 / rate;
    s.update(step);
    expect(s.level).toBeCloseTo(0.6, 6);
    s.update(step);
    expect(s.level).toBeCloseTo(0.2, 6);
  });

  test("it reaches exactly zero and stops moving the camera", () => {
    const s = new TraumaShake();
    s.add(0.5);
    for (let t = 0; t < 3; t += DT) s.update(DT);
    expect(s.level).toBe(0);
    expect(s.pitch).toBe(0);
    expect(s.yaw).toBe(0);
    expect(s.roll).toBe(0);
  });

  test("is not a sine — pitch, yaw and roll are uncorrelated", () => {
    // A periodic shake reads as a mechanical fault in the game rather than as
    // an impact, and three axes moving in lockstep is the tell.
    const s = new TraumaShake();
    s.add(1);
    let sameSign = 0;
    let samples = 0;
    for (let i = 0; i < 200; i++) {
      s.add(0.05);
      s.update(DT);
      if (Math.sign(s.pitch) === Math.sign(s.yaw)) sameSign++;
      samples++;
    }
    // Correlated axes would sit near 100%.
    expect(sameSign / samples).toBeLessThan(0.85);
  });

  test("stays inside the configured maximum", () => {
    const s = new TraumaShake();
    s.add(1);
    const maxRad = feel.view.shakeMaxDeg * DEG;
    for (let i = 0; i < 300; i++) {
      s.add(1);
      s.update(DT);
      expect(Math.abs(s.pitch)).toBeLessThanOrEqual(maxRad + 1e-9);
      expect(Math.abs(s.offsetX)).toBeLessThanOrEqual(feel.view.shakeMaxOffset + 1e-9);
    }
  });

  test("is deterministic — the same trauma at the same time shakes the same", () => {
    const a = new TraumaShake();
    const b = new TraumaShake();
    a.add(0.8);
    b.add(0.8);
    for (let i = 0; i < 50; i++) {
      a.update(DT);
      b.update(DT);
      expect(a.pitch).toBe(b.pitch);
    }
  });
});

describe("the feel store", () => {
  test("sim values are not editable by default — only the offline lab", () => {
    // Changing a sim number on a connected client changes what it PREDICTS,
    // not what the server does, which shows up as corrections rather than as a
    // different gun. See feel/config.ts.
    expect(feel.simEditable).toBe(false);
  });

  test("reset restores the weapon's own numbers", () => {
    feel.view.camKickPitch = 99;
    resetFeel();
    expect(feel.view.camKickPitch).not.toBe(99);
  });
});

/**
 * The kick must have the same SHAPE on every machine.
 *
 * This is the property that `Math.min(1, rate * dt)` silently broke. The rise
 * rate is 110/s, so that expression clamps to 1 on any frame longer than 9 ms —
 * meaning at 30 and 60 fps the viewmodel kick was not a spring at all, it was
 * an assignment, and it only began behaving like a spring above 110 fps. The
 * measured peak went 0.180 → 0.210 → 0.206 → 0.201 across 30/60/144/240 fps:
 * a 17% spread, and NOT monotonic, so the gun hit hardest at 60 and got weaker
 * in both directions from there. With `1 - exp(-rate * dt)` the same four
 * framerates give 0.182 → 0.185 → 0.193 → 0.194.
 *
 * What is asserted is the PEAK, because that is the part a player sees, and
 * because it is the only part of this spring a 30 Hz frame can resolve at all:
 * the rise has a 6 ms half-life, so its transient is far below Nyquist at
 * 30 fps and comparing the two curves through it would be comparing sampling
 * artefacts. The return, at 5/s, is resolved everywhere and is checked
 * separately below.
 */
describe("frame-rate independence", () => {
  function peakKick(dt: number, seconds = 0.5): number {
    const vm = new ViewmodelKick();
    vm.addShot();
    let peak = 0;
    for (let t = 0; t < seconds; t += dt) {
      vm.update(dt, 0, 0);
      peak = Math.max(peak, vm.offsetZ);
    }
    return peak;
  }

  /**
   * ── What "framerate independent" can and cannot mean at 30 fps ─────────────
   *
   * This was one assertion — 10% spread across 30/60/144/240 — and it was
   * measuring two things at once. It came apart when the weapons arrived: the
   * SMG's rise rate is 165/s, a 6 ms time constant, and one 33 ms frame is five
   * of those. No integrator can report the peak of a curve it samples once,
   * long after the peak has passed, and demanding that it does is demanding the
   * spring be slower rather than that it be correct.
   *
   * So the claim is split into the two things it was conflating, and BOTH are
   * checked for every weapon rather than for whichever one the store happens to
   * hold:
   *
   *  1. Across framerates that can actually resolve the rise (60 fps and up),
   *     the peak agrees within 10%.
   *  2. Across ALL framerates including 30, the peak is MONOTONIC in the
   *     timestep — coarser sampling never reports a bigger kick.
   *
   * The second is the one that catches the original bug, and it catches it
   * better than the spread did. `min(1, rate*dt)` clamps to 1 on any frame
   * longer than `1/rate`, which makes the kick an ASSIGNMENT at low framerates
   * and a spring at high ones — so the measured peak went 0.180 → 0.210 →
   * 0.206 → 0.201 across 30/60/144/240: not monotonic, and hardest at 60. A
   * spread test tolerates that if the numbers happen to be close. Monotonicity
   * does not.
   */
  test("the peak of the viewmodel kick does not depend on framerate", () => {
    for (const cfg of ALL_WEAPONS) {
      applyWeaponFeel(cfg);
      const peaks = [1 / 30, 1 / 60, 1 / 144, 1 / 240].map((dt) => peakKick(dt));

      // 1. The resolvable range. 60 fps is a 16.7 ms frame, which is at worst
      //    three time constants of the fastest rise here — enough to place the
      //    peak, if not to sit exactly on it.
      const fine = peaks.slice(1);
      const hi = Math.max(...fine);
      for (const p of fine) expect(p).toBeGreaterThan(hi * 0.9);

      // 2. Monotonic across the whole range, including 30. This is the property
      //    the clamped form violated.
      for (let i = 1; i < peaks.length; i++) {
        expect(peaks[i]!).toBeGreaterThanOrEqual(peaks[i - 1]! - 1e-12);
      }
      // And 30 fps still gets most of the kick — it is under-sampled, not
      // absent. Below this the gun would visibly hit softer on a slow machine.
      expect(peaks[0]!).toBeGreaterThan(hi * 0.75);
    }
  });

  /**
   * The return is the long half of the motion — 5/s, a 139 ms half-life — and
   * it is what makes the gun settle rather than snap back. Unlike the rise it
   * is comfortably resolved at 30 fps, so it can be compared as a trajectory.
   */
  test("the kick returns on the same schedule at any framerate", () => {
    function tailAt(dt: number, times: number[]): number[] {
      const vm = new ViewmodelKick();
      vm.addShot();
      const out: number[] = [];
      let t = 0;
      let i = 0;
      while (i < times.length) {
        vm.update(dt, 0, 0);
        t += dt;
        if (t >= times[i]!) {
          out.push(vm.offsetZ);
          i++;
        }
      }
      return out;
    }
    const times = [0.15, 0.25, 0.35, 0.45, 0.6];
    for (const cfg of ALL_WEAPONS) {
      applyWeaponFeel(cfg);
      const reference = tailAt(1 / 240, times);
      const scale = reference[0]!;
      expect(scale).toBeGreaterThan(0);
      for (const dt of [1 / 30, 1 / 60, 1 / 144]) {
        const got = tailAt(dt, times);
        const worst = Math.max(...got.map((x, k) => Math.abs(x - reference[k]!)));
        // Against the first sample rather than each value: the last one is a
        // few microns and a relative test there measures the noise floor.
        //
        // The tolerance is DERIVED from the weapon's own return rate rather
        // than being a flat 20%, because what is left after the exponential
        // form is right is pure sampling error and its size is `rate × dt` —
        // one frame's worth of the curve. A flat number was really the VK-9's
        // rate in disguise, and it failed the moment a weapon returned faster.
        // Measured, the error sits at about 0.6 of this bound for all five, so
        // there is margin without the bound being meaningless.
        expect(worst).toBeLessThan(scale * feel.view.vmReturnPerSec * dt);
      }
    }
  });
});
