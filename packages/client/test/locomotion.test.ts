/**
 * Viewmodel locomotion: bob, lean, and the landing dip.
 *
 * A view system, so nothing here can desync anything — but it runs continuously
 * rather than occasionally, which makes it the one animation a player stares at
 * for the whole session. The properties below are the ones that separate "the
 * gun is being carried" from "an idle animation is playing".
 */

import { beforeEach, describe, expect, test } from "bun:test";
import { MOVE, STATE } from "@steel/shared";
import { feel, resetFeel } from "../src/feel/config.ts";
import { type LocomotionInput, ViewmodelLocomotion } from "../src/feel/locomotion.ts";

const DT = 1 / 60;

function input(over: Partial<LocomotionInput> = {}): LocomotionInput {
  return {
    speed: 0,
    strafe: 0,
    forward: 0,
    verticalSpeed: 0,
    flags: STATE.Grounded,
    ...over,
  };
}

/**
 * Run `seconds` of walking and return the peak absolute bob seen.
 *
 * `settleSeconds` runs first and is NOT measured. Stance changes are eased now
 * rather than applied instantly, so a window that starts the moment ADS goes
 * down measures the transition into the stance rather than the stance — which
 * is a real thing to measure, just not the thing these tests are about.
 */
function peakBob(
  loco: ViewmodelLocomotion,
  over: Partial<LocomotionInput>,
  seconds = 2,
  settleSeconds = 0.5,
): number {
  for (let t = 0; t < settleSeconds; t += DT) loco.update(DT, input(over));
  let peak = 0;
  for (let t = 0; t < seconds; t += DT) {
    loco.update(DT, input(over));
    peak = Math.max(peak, Math.abs(loco.offsetX), Math.abs(loco.offsetY));
  }
  return peak;
}

beforeEach(() => {
  resetFeel();
});

/**
 * Silence the idle for a test that is measuring something else settle.
 *
 * The idle deliberately moves the gun while the player stands still, so any
 * test whose claim is "this system comes to rest" has to exclude it or it is
 * really asserting "the idle is off", which is not a thing anyone wants to be
 * true. Zeroing the amplitudes is better than loosening those assertions:
 * "the landing dip returns to zero" stays an exact claim, and it stays a claim
 * about the landing dip.
 */
function silenceIdle(): void {
  feel.view.idleSideMetres = 0;
  feel.view.idleUpMetres = 0;
  feel.view.idleYawDeg = 0;
  feel.view.idlePitchDeg = 0;
}

describe("bob", () => {
  test("walking moves the gun", () => {
    const loco = new ViewmodelLocomotion();
    expect(peakBob(loco, { speed: MOVE.maxGroundSpeed })).toBeGreaterThan(0.005);
  });

  /**
   * The property that makes the phase distance-driven rather than time-driven.
   *
   * A time-driven sine keeps swinging when you stop, which reads as the
   * character breathing rather than walking, and it is the single most common
   * way weapon bob is wrong.
   */
  /**
   * Stated as "the phase stops advancing", not "the offset stops changing".
   *
   * Those were the same assertion while the amplitude was applied instantly.
   * They are not the same now the amplitude is eased: after you stop walking
   * the gun keeps moving for ~200 ms as the stride fades out, which is the
   * point of easing it. What must NOT happen is the cycle continuing to turn —
   * a still player whose gun is still swinging is the exact failure this test
   * is named after.
   *
   * A frozen phase with a decaying amplitude can only approach zero from the
   * side it was on. A running one crosses zero twice a cycle. So: same sign
   * throughout, and never further from zero than the frame before.
   */
  test("standing still stops the cycle dead", () => {
    silenceIdle();
    const loco = new ViewmodelLocomotion();
    peakBob(loco, { speed: MOVE.maxGroundSpeed });
    // Let the lean settle out; it is a different system and has its own tail.
    for (let t = 0; t < 1; t += DT) loco.update(DT, input({ speed: 0 }));

    const sign = Math.sign(loco.offsetX);
    let previous = Math.abs(loco.offsetX);
    expect(previous).toBeGreaterThan(0);
    for (let t = 0; t < 3; t += DT) {
      loco.update(DT, input({ speed: 0 }));
      expect(Math.sign(loco.offsetX) === sign || loco.offsetX === 0).toBe(true);
      expect(Math.abs(loco.offsetX)).toBeLessThanOrEqual(previous);
      previous = Math.abs(loco.offsetX);
    }
    // And it does get there, rather than parking at a permanent offset.
    expect(previous).toBeLessThan(1e-6);
  });

  test("walking into a wall does not bob at full amplitude", () => {
    silenceIdle();
    // Speed, not intent: the key is held but the solver reports nearly zero.
    const walking = new ViewmodelLocomotion();
    const stuck = new ViewmodelLocomotion();
    const full = peakBob(walking, { speed: MOVE.maxGroundSpeed, forward: 1 });
    const none = peakBob(stuck, { speed: 0.05, forward: 1 });
    expect(none).toBeLessThan(full * 0.25);
  });

  /**
   * Mid-air has a POSE, but no cycle.
   *
   * This used to assert the offset was zero in mid-air, which was true only
   * because there was no air animation yet — and it broke the moment one
   * arrived, which is the right outcome for a test that had quietly become an
   * assertion about a missing feature. What it is actually about is the
   * giveaway that bob is on a timer: a gun that keeps stepping while your feet
   * are nowhere near the ground. So it measures the CYCLE, not the offset.
   */
  test("mid-air holds a pose and does not keep stepping", () => {
    const loco = new ViewmodelLocomotion();
    // Steady vertical speed, so the float settles and anything left moving is
    // the walk cycle leaking into the air.
    for (let t = 0; t < 1.5; t += DT) {
      loco.update(DT, input({ speed: MOVE.maxGroundSpeed, flags: 0, verticalSpeed: -3 }));
    }
    let min = Infinity;
    let max = -Infinity;
    for (let t = 0; t < 1; t += DT) {
      loco.update(DT, input({ speed: MOVE.maxGroundSpeed, flags: 0, verticalSpeed: -3 }));
      min = Math.min(min, loco.offsetY);
      max = Math.max(max, loco.offsetY);
    }
    expect(max - min).toBeLessThan(0.001);
    // ...and the side bob, which has no air term at all, is flat.
    expect(Math.abs(loco.offsetX)).toBeLessThan(0.002);
  });

  test("sprinting swings wider and aiming nearly stops it", () => {
    const walk = peakBob(new ViewmodelLocomotion(), { speed: MOVE.maxGroundSpeed });
    const sprint = peakBob(new ViewmodelLocomotion(), {
      speed: MOVE.maxGroundSpeed,
      flags: STATE.Grounded | STATE.Sprinting,
    });
    const ads = peakBob(new ViewmodelLocomotion(), {
      speed: MOVE.maxGroundSpeed,
      flags: STATE.Grounded | STATE.Ads,
    });
    expect(sprint).toBeGreaterThan(walk);
    // A gun that swims while you are down the sights makes aiming a fight with
    // the animation instead of with the other player.
    expect(ads).toBeLessThan(walk * 0.35);
  });

  /**
   * The cadence, in footfalls per second, at full running speed.
   *
   * The complaint this comes from was "the movement sway is too fast, hectic".
   * It was: a 1.6 m cycle is 7.75 footfalls a second on an 80 cm stride, which
   * is not a gait any animal has. The bug was invisible in every other test
   * here because they all measure amplitude, direction or whether the cycle
   * stops — none of them looked at how FAST it went round.
   *
   * Asserted as a range rather than a value, because the honest claim is "a
   * person could move like this", not "2.70".
   */
  test("the cadence is one a human could actually run at", () => {
    const footfallsPerSecond = (2 * MOVE.maxGroundSpeed) / feel.view.bobCycleMetres;
    expect(footfallsPerSecond).toBeGreaterThan(2);
    expect(footfallsPerSecond).toBeLessThan(3.2);

    const strideMetres = MOVE.maxGroundSpeed / footfallsPerSecond;
    expect(strideMetres).toBeGreaterThan(1.6);
    expect(strideMetres).toBeLessThan(3);
  });

  test("the vertical runs at twice the horizontal — two footfalls per sway", () => {
    // Counted as zero-crossings of each axis over the same distance. Any other
    // ratio reads as a limp.
    const loco = new ViewmodelLocomotion();
    let lastX = 0;
    let lastY = 0;
    let crossX = 0;
    let crossY = 0;
    // Skip the first frames: both start at zero and the lean is still settling.
    for (let i = 0; i < 10; i++) loco.update(DT, input({ speed: MOVE.maxGroundSpeed }));
    lastX = loco.offsetX;
    lastY = loco.offsetY - -feel.view.bobUpMetres / 2;
    for (let t = 0; t < 3; t += DT) {
      loco.update(DT, input({ speed: MOVE.maxGroundSpeed }));
      const y = loco.offsetY - -feel.view.bobUpMetres / 2;
      if (Math.sign(loco.offsetX) !== Math.sign(lastX) && lastX !== 0) crossX++;
      if (Math.sign(y) !== Math.sign(lastY) && lastY !== 0) crossY++;
      lastX = loco.offsetX;
      lastY = y;
    }
    expect(crossY / Math.max(1, crossX)).toBeGreaterThan(1.5);
  });
});

describe("idle", () => {
  /** Stand still for `seconds` and return the peak excursion on each axis. */
  function stillFor(seconds: number, flags = STATE.Grounded) {
    const loco = new ViewmodelLocomotion();
    let px = 0;
    let py = 0;
    let pr = 0;
    for (let t = 0; t < seconds; t += DT) {
      loco.update(DT, input({ speed: 0, flags }));
      px = Math.max(px, Math.abs(loco.offsetX));
      py = Math.max(py, Math.abs(loco.offsetY));
      pr = Math.max(pr, Math.abs(loco.rotY));
    }
    return { px, py, pr };
  }

  test("a still frame is not a frozen frame", () => {
    const p = stillFor(6);
    expect(p.px).toBeGreaterThan(0);
    expect(p.py).toBeGreaterThan(0);
    expect(p.pr).toBeGreaterThan(0);
  });

  /**
   * Small enough that you notice its ABSENCE, not its presence.
   *
   * An idle competing with the walk bob is an idle that reads as a twitch, and
   * one competing with recoil is one that reads as a broken gun.
   */
  test("it is far smaller than walking", () => {
    const idle = stillFor(6).px;
    const walking = peakBob(new ViewmodelLocomotion(), { speed: MOVE.maxGroundSpeed });
    expect(idle).toBeLessThan(walking * 0.5);
  });

  /**
   * The property that stops it reading as a loop.
   *
   * Two sines at a golden ratio of periods never come back into phase. At any
   * integer ratio the gun visibly repeats every few seconds, and a repeat the
   * eye can catch is more distracting than no idle at all — so this compares
   * the pose one primary period apart and requires it to have MOVED ON.
   */
  test("it does not visibly repeat", () => {
    const period = feel.view.idlePeriodSeconds;
    const loco = new ViewmodelLocomotion();
    const at: number[] = [];
    let elapsed = 0;
    let nextSample = period;
    for (let t = 0; t < period * 4.5; t += DT) {
      loco.update(DT, input({ speed: 0 }));
      elapsed += DT;
      if (elapsed >= nextSample) {
        at.push(loco.offsetY);
        nextSample += period;
      }
    }
    // Sampled once per primary period: identical values would mean the whole
    // thing is one sine wearing a disguise.
    expect(at.length).toBeGreaterThanOrEqual(3);
    const spread = Math.max(...at) - Math.min(...at);
    expect(spread).toBeGreaterThan(feel.view.idleUpMetres * 0.2);
  });

  test("moving puts it away, and stopping brings it back", () => {
    const loco = new ViewmodelLocomotion();
    for (let t = 0; t < 3; t += DT) loco.update(DT, input({ speed: 0 }));
    let movingPeak = 0;
    for (let t = 0; t < 2; t += DT) {
      loco.update(DT, input({ speed: MOVE.maxGroundSpeed, flags: STATE.Grounded | STATE.Ads }));
      // ADS kills the bob, so what is left while moving is the idle fading out.
      movingPeak = Math.max(movingPeak, Math.abs(loco.offsetX));
    }
    let stillPeak = 0;
    for (let t = 0; t < 4; t += DT) {
      loco.update(DT, input({ speed: 0 }));
      stillPeak = Math.max(stillPeak, Math.abs(loco.offsetX));
    }
    expect(stillPeak).toBeGreaterThan(movingPeak);
  });

  test("aiming holds the breath without stopping it", () => {
    const hip = stillFor(6).py;
    const ads = stillFor(6, STATE.Grounded | STATE.Ads).py;
    expect(ads).toBeLessThan(hip);
    // Not zero: a held breath is still a breath, and a gun that goes perfectly
    // rigid the instant you aim reads as the animation being switched off.
    expect(ads).toBeGreaterThan(0);
  });

  test("it does not run in mid-air", () => {
    // Nothing is breathing calmly halfway through a jump, and the air pose
    // owns the frame there.
    const air = stillFor(3, 0);
    expect(air.px).toBeLessThan(1e-6);
  });
});

describe("lean", () => {
  test("strafing right tips the gun, and left mirrors it", () => {
    const right = new ViewmodelLocomotion();
    const left = new ViewmodelLocomotion();
    for (let t = 0; t < 1; t += DT) {
      right.update(DT, input({ speed: MOVE.maxGroundSpeed, strafe: 1 }));
      left.update(DT, input({ speed: MOVE.maxGroundSpeed, strafe: -1 }));
    }
    expect(right.rotZ).toBeLessThan(0);
    expect(left.rotZ).toBeGreaterThan(0);
    expect(right.rotZ).toBeCloseTo(-left.rotZ, 6);
  });

  test("it eases in rather than snapping the frame a key is pressed", () => {
    const loco = new ViewmodelLocomotion();
    loco.update(DT, input({ speed: MOVE.maxGroundSpeed, strafe: 1 }));
    const firstFrame = Math.abs(loco.rotZ);
    for (let t = 0; t < 1; t += DT) {
      loco.update(DT, input({ speed: MOVE.maxGroundSpeed, strafe: 1 }));
    }
    expect(firstFrame).toBeLessThan(Math.abs(loco.rotZ) * 0.5);
  });

  test("moving forward pushes the gun out, backing up pulls it in", () => {
    const fwd = new ViewmodelLocomotion();
    const back = new ViewmodelLocomotion();
    for (let t = 0; t < 1; t += DT) {
      fwd.update(DT, input({ speed: MOVE.maxGroundSpeed, forward: 1 }));
      back.update(DT, input({ speed: MOVE.maxGroundSpeed, forward: -1 }));
    }
    expect(fwd.offsetZ).toBeLessThan(0);
    expect(back.offsetZ).toBeGreaterThan(0);
  });
});

describe("jumping", () => {
  /** Leave the ground at `speed` m/s upward. */
  function takeOff(loco: ViewmodelLocomotion, speed = 6): void {
    loco.update(DT, input({ flags: STATE.Grounded }));
    loco.update(DT, input({ flags: 0, verticalSpeed: speed }));
  }

  test("leaving the ground drops the gun — the arms have not caught up", () => {
    const loco = new ViewmodelLocomotion();
    takeOff(loco);
    expect(loco.offsetY).toBeLessThan(0);
    expect(loco.rotX).toBeGreaterThan(0);
  });

  /**
   * Walking off a ledge is a fall, not a jump.
   *
   * Without the upward check every kerb in the map would kick like a leap,
   * which is worse than no takeoff animation at all — it would fire constantly
   * while nothing about the movement felt like a jump.
   */
  test("stepping off a ledge does not kick", () => {
    const jumped = new ViewmodelLocomotion();
    const stepped = new ViewmodelLocomotion();
    takeOff(jumped, 6);
    stepped.update(DT, input({ flags: STATE.Grounded }));
    stepped.update(DT, input({ flags: 0, verticalSpeed: -0.2 }));
    expect(Math.abs(stepped.offsetY)).toBeLessThan(Math.abs(jumped.offsetY) * 0.35);
  });

  test("a bigger jump kicks harder, and it is capped", () => {
    const small = new ViewmodelLocomotion();
    const big = new ViewmodelLocomotion();
    const huge = new ViewmodelLocomotion();
    takeOff(small, 2);
    takeOff(big, 6);
    takeOff(huge, 90);
    expect(big.offsetY).toBeLessThan(small.offsetY);
    // Capped, or a fall down a lift shaft folds the gun through the floor.
    expect(huge.offsetY).toBeGreaterThan(-1);
  });

  /**
   * The whole arc from one rule: the gun lags the body.
   *
   * Rising it hangs low, falling it rides high, and the sign flips through the
   * apex on its own. A pose keyed on "am I jumping" would need blending at
   * both ends and would still be wrong on a fall nobody jumped into.
   */
  test("rising hangs the gun low and falling rides it high", () => {
    const rising = new ViewmodelLocomotion();
    const falling = new ViewmodelLocomotion();
    for (let t = 0; t < 1; t += DT) {
      rising.update(DT, input({ flags: 0, verticalSpeed: 5 }));
      falling.update(DT, input({ flags: 0, verticalSpeed: -5 }));
    }
    expect(rising.offsetY).toBeLessThan(0);
    expect(falling.offsetY).toBeGreaterThan(0);
  });

  test("the takeoff kick fades rather than persisting into the arc", () => {
    const loco = new ViewmodelLocomotion();
    takeOff(loco, 6);
    const atTakeoff = loco.offsetY;
    // Hold at the apex, where the float contributes nothing.
    for (let t = 0; t < 1.5; t += DT) {
      loco.update(DT, input({ flags: 0, verticalSpeed: 0 }));
    }
    expect(Math.abs(loco.offsetY)).toBeLessThan(Math.abs(atTakeoff) * 0.1);
  });

  test("the air pose clears once back on the ground", () => {
    silenceIdle();
    const loco = new ViewmodelLocomotion();
    for (let t = 0; t < 1; t += DT) loco.update(DT, input({ flags: 0, verticalSpeed: -5 }));
    for (let t = 0; t < 2; t += DT) loco.update(DT, input({ flags: STATE.Grounded }));
    expect(loco.offsetY).toBeCloseTo(0, 4);
    expect(loco.rotX).toBeCloseTo(0, 4);
  });
});

describe("landing", () => {
  /** Fall at `speed` for a moment, then touch down. */
  function land(loco: ViewmodelLocomotion, speed: number): number {
    for (let i = 0; i < 10; i++) {
      loco.update(DT, input({ flags: 0, verticalSpeed: -speed }));
    }
    loco.update(DT, input({ flags: STATE.Grounded }));
    return loco.consumeLandingImpact();
  }

  test("a landing reports an impact, and a harder one reports more", () => {
    const soft = land(new ViewmodelLocomotion(), 2);
    const hard = land(new ViewmodelLocomotion(), 7);
    expect(soft).toBeGreaterThan(0);
    expect(hard).toBeGreaterThan(soft);
  });

  test("the impact is read once and then gone", () => {
    const loco = new ViewmodelLocomotion();
    expect(land(loco, 7)).toBeGreaterThan(0);
    // Consuming twice would shake the camera twice for one landing.
    expect(loco.consumeLandingImpact()).toBe(0);
  });

  test("it is capped, so a fall from orbit is not an infinite dip", () => {
    expect(land(new ViewmodelLocomotion(), 500)).toBeLessThanOrEqual(1);
  });

  /**
   * Measured from the speed we were FALLING at, not the frame's velocity.
   *
   * By the time the solver reports `Grounded` the vertical velocity has been
   * zeroed, so reading it on the landing frame makes every landing equally
   * soft — which is the same shape of bug as reading a hitbox after the entity
   * has already moved.
   */
  test("walking along the ground never triggers a landing", () => {
    const loco = new ViewmodelLocomotion();
    for (let t = 0; t < 2; t += DT) {
      loco.update(DT, input({ speed: MOVE.maxGroundSpeed }));
    }
    expect(loco.consumeLandingImpact()).toBe(0);
  });

  test("the dip decays back to nothing", () => {
    silenceIdle();
    const loco = new ViewmodelLocomotion();
    land(loco, 7);
    loco.update(DT, input());
    expect(loco.offsetY).toBeLessThan(0);
    for (let t = 0; t < 3; t += DT) loco.update(DT, input());
    expect(loco.offsetY).toBeCloseTo(0, 6);
    expect(loco.rotX).toBeCloseTo(0, 6);
  });
});

describe("reset", () => {
  /**
   * Asserted one frame AFTER the reset, not on the reset itself.
   *
   * `reset()` writes the six outputs to zero directly, so reading them
   * immediately proves nothing about the internal state that produces them —
   * and that is exactly how `landingDip` came to be missing from the list. The
   * frame after a respawn re-applied a dip from the death that had just been
   * reset away. Every private accumulator has to be cleared, and the only way
   * to see whether one was not is to run the thing.
   */
  test("clears everything, as a respawn must", () => {
    silenceIdle();
    const loco = new ViewmodelLocomotion();
    // Land hard mid-stride, mid-lean, so every accumulator holds something.
    for (let t = 0; t < 1; t += DT) {
      loco.update(DT, input({ speed: MOVE.maxGroundSpeed, strafe: 1, forward: 1 }));
    }
    for (let t = 0; t < 0.6; t += DT) {
      loco.update(DT, input({ speed: MOVE.maxGroundSpeed, flags: 0, verticalSpeed: -9 }));
    }
    loco.update(DT, input({ speed: MOVE.maxGroundSpeed }));

    loco.reset();
    expect(loco.offsetX).toBe(0);
    expect(loco.offsetY).toBe(0);
    expect(loco.offsetZ).toBe(0);
    expect(loco.rotX).toBe(0);
    expect(loco.rotY).toBe(0);
    expect(loco.rotZ).toBe(0);
    expect(loco.consumeLandingImpact()).toBe(0);

    // The frame the respawned player actually sees. A standing player holding
    // no keys has nothing to animate, so every channel must still be zero.
    loco.update(DT, input());
    expect(Math.abs(loco.offsetX)).toBeLessThan(1e-9);
    expect(Math.abs(loco.offsetY)).toBeLessThan(1e-9);
    expect(Math.abs(loco.offsetZ)).toBeLessThan(1e-9);
    expect(Math.abs(loco.rotX)).toBeLessThan(1e-9);
    expect(Math.abs(loco.rotY)).toBeLessThan(1e-9);
    expect(Math.abs(loco.rotZ)).toBeLessThan(1e-9);
  });
});

/**
 * ── Continuity ──────────────────────────────────────────────────────────────
 *
 * The claim these tests exist to protect is that there is no state change in
 * this system that a player sees as a CUT. Every other test in this file
 * measures a single behaviour in isolation; this one measures the seams between
 * them, which is where the step functions were: stance was applied the frame a
 * key went down, and the landing dip was written straight to full amplitude.
 * Both looked fine in a screenshot and popped in motion.
 *
 * The property is stated as a REFINEMENT rather than as a threshold, because a
 * threshold cannot tell the two cases apart. Halve the timestep and a continuous
 * animation moves half as far per frame; a step function moves exactly as far,
 * because a step is not a rate. Running the identical wall-clock timeline at
 * 60 Hz and at 240 Hz and comparing the largest single-frame movement is
 * therefore a direct test of "is anything in here discontinuous", with no number
 * to keep in sync with the config.
 */

/** The timeline, as a function of elapsed seconds. One script, any timestep. */
function script(t: number): Partial<LocomotionInput> {
  const walk = MOVE.maxGroundSpeed;
  // Every segment boundary below is a transition that used to be, or could
  // become, a cut: entering and leaving each stance, both edges of a jump, a
  // strafe reversal through zero, and coming to a stop.
  if (t < 0.6) return {}; // stand
  if (t < 1.8) return { speed: walk, forward: 1 }; // walk
  if (t < 2.8) return { speed: walk, forward: 1, flags: STATE.Grounded | STATE.Sprinting };
  if (t < 3.6) return { speed: walk * 0.5, forward: 1, flags: STATE.Grounded | STATE.Crouched };
  if (t < 4.6) return { speed: walk * 0.5, forward: 1, flags: STATE.Grounded | STATE.Ads };
  if (t < 5.1) return { speed: walk, forward: 1 }; // out of ADS
  // Jump. Constant rise and fall speeds so the takeoff and landing impulses are
  // the SAME at both timesteps — otherwise this would be comparing two
  // different jumps and the ratio would mean nothing.
  if (t < 5.4) return { speed: walk, forward: 1, verticalSpeed: 6.5, flags: 0 };
  if (t < 5.9) return { speed: walk, forward: 1, verticalSpeed: -8, flags: 0 };
  if (t < 6.9) return { speed: walk, forward: 1 }; // land, keep walking
  if (t < 7.5) return { speed: walk, strafe: -1 }; // strafe left
  if (t < 8.1) return { speed: walk, strafe: 1 }; // reverse, through zero
  if (t < 8.7) return { speed: walk * 0.4, forward: -1 }; // back up
  return {}; // stop dead
}

const TIMELINE_SECONDS = 9.5;

/**
 * The six things this system writes. Named rather than positional so a failure
 * says `offsetX` instead of `[0]` — which channel stepped is the whole
 * diagnostic, and `offsetX 1.20` needed no further investigation.
 */
const CHANNELS = ["offsetX", "offsetY", "offsetZ", "rotX", "rotY", "rotZ"] as const;
type Channel = (typeof CHANNELS)[number];

/** Largest single-frame movement in each channel over the whole timeline. */
function maxFrameDeltas(dt: number): Record<Channel, number> {
  const loco = new ViewmodelLocomotion();
  const peak = { offsetX: 0, offsetY: 0, offsetZ: 0, rotX: 0, rotY: 0, rotZ: 0 };
  const previous = { ...peak };
  for (const c of CHANNELS) previous[c] = loco[c];
  for (let t = 0; t < TIMELINE_SECONDS; t += dt) {
    loco.update(dt, input(script(t)));
    for (const c of CHANNELS) {
      peak[c] = Math.max(peak[c], Math.abs(loco[c] - previous[c]));
      previous[c] = loco[c];
    }
  }
  return peak;
}

describe("continuity", () => {
  /**
   * The test. Four times the framerate, at most half the movement per frame —
   * and in practice a third or less, because the attack envelopes are the
   * fastest thing here and even they are exponential. A single step function
   * anywhere in `update` puts one channel at a ratio of 1.0 and fails this.
   */
  test("no transition is a step: refining the timestep refines the motion", () => {
    const coarse = maxFrameDeltas(1 / 60);
    const fine = maxFrameDeltas(1 / 240);
    const stepped = CHANNELS.filter((c) => fine[c] >= coarse[c] * 0.5).map(
      (c) => `${c} ${(fine[c] / coarse[c]).toFixed(2)}`,
    );
    expect(stepped).toEqual([]);
  });

  /**
   * And the same timeline at 60 Hz never moves the gun far enough in one frame
   * to read as a jump. The ceiling is set by the fastest thing in the system,
   * which is the landing: `impactAttackPerSec` covers ~60% of an impact in one
   * 60 Hz frame and the dip is squared, so the bound is about
   * `landingDipMetres x 0.6^2` = 4.7 cm. Six centimetres is that with room —
   * still under a third of the length of the gun, and the one frame in the
   * timeline that gets near it is the one where the player hits the floor,
   * which is allowed to be abrupt. Everything else is an order of magnitude
   * below.
   */
  test("nothing moves far enough in one 60Hz frame to read as a cut", () => {
    const peak = maxFrameDeltas(1 / 60);
    const tooFar = CHANNELS.filter((c) =>
      c.startsWith("offset") ? peak[c] >= 0.06 : peak[c] >= 6 * (Math.PI / 180),
    ).map((c) => `${c} ${peak[c].toFixed(4)}`);
    expect(tooFar).toEqual([]);
  });
});
