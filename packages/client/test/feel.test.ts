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
import { CameraKick, TraumaShake, ViewmodelKick } from "../src/feel/recoil.ts";
import { feel, resetFeel } from "../src/feel/config.ts";

const DT = 1 / 120;
const DEG = 0.017453292519943295;

beforeEach(() => {
  resetFeel();
});

/** Run a kick forward with no player input for `seconds`. */
function settle(kick: CameraKick, seconds: number): number {
  let total = 0;
  for (let t = 0; t < seconds; t += DT) {
    kick.update(DT, 0, 0);
    total += kick.deltaPitch;
  }
  return total;
}

describe("camera kick", () => {
  test("a shot moves the view up, over more than one frame", () => {
    const kick = new CameraKick();
    kick.addShot(0);
    kick.update(DT, 0, 0);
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
      kick.update(DT, 0, 0);
    }
    const climbed = kick.pitchDeg;
    expect(climbed).toBeGreaterThan(0);

    // Now pull down by more than the accumulated kick.
    for (let i = 0; i < 40; i++) kick.update(DT, -climbed * DEG * 0.1, 0);
    expect(kick.pitchDeg).toBeLessThan(climbed * 0.5);
  });

  test("horizontal kick ramps in rather than jolting on the first round", () => {
    // A first shot that jumps sideways reads as a broken gun, not as recoil.
    const kick = new CameraKick();
    kick.addShot(0);
    kick.update(DT, 0, 0);
    expect(Math.abs(kick.deltaYaw)).toBe(0);
  });

  test("reset clears everything, as a respawn must", () => {
    const kick = new CameraKick();
    for (let i = 0; i < 10; i++) kick.addShot(i);
    settle(kick, 0.2);
    kick.reset();
    kick.update(DT, 0, 0);
    expect(kick.pitchDeg).toBe(0);
    expect(kick.deltaPitch).toBe(0);
  });
});

describe("viewmodel kick", () => {
  test("is a SECOND system — faster and with more travel than the camera", () => {
    // CLAUDE.md calls these two independent. Coupling them to one spring makes
    // the gun feel welded to the camera instead of held.
    expect(feel.view.vmRisePerSec).toBeGreaterThan(feel.view.camRisePerSec);
    expect(feel.view.vmReturnPerSec).toBeGreaterThan(feel.view.camReturnPerSec);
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

  test("sway is clamped, so a flick does not throw the gun off screen", () => {
    const vm = new ViewmodelKick();
    for (let i = 0; i < 200; i++) vm.update(DT, 0, 5);
    expect(Math.abs(vm.offsetX)).toBeLessThanOrEqual(feel.view.vmSwayMax + 1e-9);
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
    s.update(0.25);
    expect(s.level).toBeCloseTo(1 - rate * 0.25, 6);
    s.update(0.25);
    expect(s.level).toBeCloseTo(1 - rate * 0.5, 6);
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
