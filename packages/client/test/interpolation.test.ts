/**
 * What a player actually sees when they look at a remote entity.
 *
 * This suite exists because `connection.test.ts` builds an `Interpolator`,
 * calls `push()`, and then asserts on positions taken straight from the
 * snapshot stream — it never calls `update()`. The render clock that every
 * remote player, drone and crate is drawn through therefore had no test at all,
 * and shipped for two milestones converting each snapshot arrival into a
 * velocity impulse: a remote walking at a dead-constant 5 m/s rendered with
 * ±10.1% velocity error on a lossless LAN, ±18.0% on typical broadband.
 *
 * Nothing teleported, nothing drifted, and the mean velocity was correct to
 * three decimal places, which is exactly why it survived. The quantity a player
 * perceives is not mean position error, it is whether the thing they are
 * tracking moves at a steady speed — so that is what these tests measure.
 *
 * Everything here is deterministic: a seeded xorshift for jitter, fixed frame
 * times. A test that reports a number must be able to report the same number
 * twice.
 */

import { describe, expect, test } from "bun:test";
import {
  ARCHETYPE,
  createEntitySnapshot,
  dequantizePosXZ,
  quantizePitch,
  quantizePosXZ,
  quantizePosY,
  quantizeYaw,
  TICK_MS,
  type EntitySnapshot,
} from "@steel/shared";
import { Interpolator } from "../src/net/interpolation.ts";

const REMOTE_EID = 42;

interface Link {
  /** Rendered frames per second. */
  fps: number;
  /** One-way latency, ms. */
  latency: number;
  /** Uniform ± jitter, ms. */
  jitter: number;
  /** Drop one in N snapshots. 0 is lossless. */
  lossOneIn: number;
  /** Remote's constant speed, m/s. */
  speed: number;
  seconds: number;
  /**
   * Client render clock against the server's, in parts per million. A real
   * display is a few hundred ppm off and drifts with temperature; this is the
   * term that a rate-steered clock has to absorb without accumulating error.
   */
  driftPpm?: number;
}

interface Rendered {
  meanVelocity: number;
  /** Largest deviation from the true velocity, as a fraction of it. */
  peakDeviation: number;
  /** Frames on which the remote moved backwards while walking forwards. */
  reversals: number;
  /** Mean rendered distance behind the newest snapshot, in ticks. */
  delayTicks: number;
  frames: number;
}

function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 0x100000000;
  };
}

/**
 * Where a position of `x` actually lands after the wire rounds it.
 *
 * The interpolator can only ever render what it was sent, so a bound written
 * against the true float is a bound the wire can exceed by up to half a
 * quantum. That is a bug in the test, not in the clock.
 */
function onWire(x: number): number {
  return dequantizePosXZ(quantizePosXZ(x));
}

function snapshotAt(x: number): Map<number, EntitySnapshot> {
  const s = createEntitySnapshot(REMOTE_EID);
  s.qx = quantizePosXZ(x);
  s.qy = quantizePosY(1);
  s.qz = quantizePosXZ(0);
  s.qYaw = quantizeYaw(0);
  s.qPitch = quantizePitch(0);
  s.health = 100;
  s.archetype = ARCHETYPE.Player;
  s.name = "remote";
  return new Map([[REMOTE_EID, s]]);
}

/**
 * Drive a real `Interpolator` through a simulated link and report what was
 * drawn. The remote moves in a straight line at a constant speed, so any
 * variation in rendered velocity was manufactured on this side of the wire.
 */
function render(link: Link): Rendered {
  const rnd = makeRng(0x2f6e2b1);
  const interp = new Interpolator();
  const inFlight: { at: number; tick: number; states: Map<number, EntitySnapshot> }[] = [];

  const frameMs = 1000 / link.fps;
  const clientScale = 1 + (link.driftPpm ?? 0) / 1e6;

  let nextTickAt = 0;
  let serverTick = 0;
  let sent = 0;
  const samples: { t: number; x: number }[] = [];
  let delaySum = 0;
  let delayCount = 0;

  for (let clientNow = 0; clientNow < link.seconds * 1000; clientNow += frameMs) {
    // The server's clock, which the client's only approximates.
    const now = clientNow * clientScale;

    while (nextTickAt <= now) {
      serverTick++;
      sent++;
      const x = (serverTick * TICK_MS * link.speed) / 1000;
      if (!(link.lossOneIn > 0 && sent % link.lossOneIn === 0)) {
        const delay = link.latency + (rnd() * 2 - 1) * link.jitter;
        inFlight.push({ at: nextTickAt + delay, tick: serverTick, states: snapshotAt(x) });
      }
      nextTickAt += TICK_MS;
    }

    // Jitter reorders arrivals; that is deliberate, `push` has to cope.
    for (let i = inFlight.length - 1; i >= 0; i--) {
      const p = inFlight[i]!;
      if (p.at <= now) {
        interp.push(p.tick, p.states);
        inFlight.splice(i, 1);
      }
    }

    interp.update(frameMs / 1000);
    const r = interp.remotes.get(REMOTE_EID);
    if (r !== undefined && r.visible) {
      samples.push({ t: clientNow, x: r.x });
      delaySum += interp.interpDelayTicks;
      delayCount++;
    }
  }

  // Discard the warm-up: the buffer is still filling and the clock is still
  // converging. Judder while joining is expected and is not the subject.
  const warm = samples.filter((s) => s.t > 2500);
  expect(warm.length).toBeGreaterThan(100);

  const velocities: number[] = [];
  let reversals = 0;
  for (let i = 1; i < warm.length; i++) {
    const dx = warm[i]!.x - warm[i - 1]!.x;
    const dt = (warm[i]!.t - warm[i - 1]!.t) / 1000;
    velocities.push(dx / dt);
    if (dx < 0) reversals++;
  }

  const mean = velocities.reduce((a, b) => a + b, 0) / velocities.length;
  let peak = 0;
  for (const v of velocities) {
    const d = Math.abs(v - link.speed) / link.speed;
    if (d > peak) peak = d;
  }

  return {
    meanVelocity: mean,
    peakDeviation: peak,
    reversals,
    delayTicks: delaySum / delayCount,
    frames: warm.length,
  };
}

/**
 * The measured floor.
 *
 * Positions go over the wire on a 7.81mm quantum, so a one-tick segment carries
 * up to ±0.234 m/s of quantisation noise however perfect the clock is. At 5 m/s
 * that is ±4.7%, and it is the reason none of these bounds is tighter. It is a
 * wire-format number, not a clock number: the deviation is constant in m/s, so
 * it gets proportionally worse the slower the target moves.
 */
const QUANTISATION_FLOOR = 0.047;

const LAN: Link = { fps: 144, latency: 5, jitter: 1, lossOneIn: 0, speed: 5, seconds: 12 };

describe("the render clock", () => {
  test("a remote at constant velocity renders at constant velocity on a LAN", () => {
    const r = render(LAN);

    // The old positional chase measured 10.1% here. The floor is 4.7%. A bound
    // of 8% is comfortably clear of the floor and cannot be passed by anything
    // that reintroduces a per-arrival impulse.
    expect(r.peakDeviation).toBeLessThan(0.08);
    expect(r.meanVelocity).toBeCloseTo(5, 1);
    expect(r.reversals).toBe(0);
  });

  test("judder does not depend on the display's refresh rate", () => {
    // A clock steered by position produces an impulse whose size scales with
    // the frame time, so the same link judders differently at 60 and 144fps.
    // A rate-steered clock does not, and that difference is the property here.
    for (const fps of [60, 90, 144, 240]) {
      const r = render({ ...LAN, fps });
      expect(r.peakDeviation).toBeLessThan(0.08);
      expect(r.reversals).toBe(0);
    }
  });

  test("holds velocity through jitter, loss and a genuinely bad link", () => {
    const good = render({ ...LAN, latency: 25, jitter: 5 });
    expect(good.peakDeviation).toBeLessThan(0.09);
    expect(good.reversals).toBe(0);

    // Typical broadband with the 2% loss dev builds inject anyway.
    const typical = render({ ...LAN, latency: 40, jitter: 12, lossOneIn: 50 });
    expect(typical.peakDeviation).toBeLessThan(0.12);
    expect(typical.reversals).toBe(0);

    // 8% loss, 90ms, heavy jitter. "Playable" is not the claim; "does not
    // stutter" is. The old clock measured 23.2% here.
    const bad = render({ ...LAN, latency: 90, jitter: 30, lossOneIn: 12 });
    expect(bad.peakDeviation).toBeLessThan(0.2);
    expect(bad.reversals).toBe(0);
  });

  test("absorbs clock drift without accumulating position error", () => {
    // ±500ppm is a real display against a real server timer. The rate has the
    // authority to track it, so the mean must stay correct — a clock that
    // silently ran slow would render every remote permanently behind.
    for (const driftPpm of [500, -500, 2000, -2000]) {
      const r = render({ ...LAN, driftPpm });
      expect(r.meanVelocity).toBeCloseTo(5, 1);
      expect(r.peakDeviation).toBeLessThan(0.08);
      expect(r.reversals).toBe(0);
    }
  });

  test("keeps the interpolation buffer at roughly the brief's 100ms", () => {
    // Steering the rate must not buy smoothness with delay: 100ms is
    // INTERP_BUFFER_TICKS and it is the dominant term in peeker's advantage.
    const r = render(LAN);
    expect(r.delayTicks).toBeGreaterThan(2);
    expect(r.delayTicks).toBeLessThan(4);
  });

  test("cuts rather than creeps when the clock is far out", () => {
    // A backgrounded tab stops being scheduled and comes back seconds behind.
    // Steering back at ±15% would be many seconds of visibly wrong-speed
    // motion, so past RESYNC_TICKS the clock jumps instead.
    const interp = new Interpolator();
    const frameDt = 1 / 144;

    for (let tick = 1; tick <= 30; tick++) {
      interp.push(tick, snapshotAt((tick * TICK_MS * 5) / 1000));
      interp.update(frameDt);
    }
    const before = interp.remotes.get(REMOTE_EID)!.x;

    // The stall: 300 ticks (10 seconds) arrive with no frames rendered.
    for (let tick = 31; tick <= 330; tick++) {
      interp.push(tick, snapshotAt((tick * TICK_MS * 5) / 1000));
    }
    interp.update(frameDt);
    const after = interp.remotes.get(REMOTE_EID)!.x;

    // It caught up in one frame rather than crawling, and it did not overshoot
    // past the newest sample it holds.
    expect(after).toBeGreaterThan(before + 5);
    expect(after).toBeLessThanOrEqual(onWire((330 * TICK_MS * 5) / 1000) + 1e-6);
  });

  test("never renders ahead of the newest snapshot it holds", () => {
    // Extrapolation is deliberately not a thing here — velocity is not even
    // replicated. Rendering past the newest sample would be inventing motion.
    const interp = new Interpolator();
    for (let tick = 1; tick <= 120; tick++) {
      interp.push(tick, snapshotAt((tick * TICK_MS * 5) / 1000));
      for (let f = 0; f < 5; f++) {
        interp.update(1 / 144);
        const r = interp.remotes.get(REMOTE_EID);
        if (r?.visible) {
          expect(r.x).toBeLessThanOrEqual(onWire((tick * TICK_MS * 5) / 1000) + 1e-6);
        }
      }
    }
  });

  test("a stationary remote is perfectly still", () => {
    // The clock wobble applied to a stopped entity is invisible because both
    // samples agree — but a bug that fed the clock into position directly
    // would show up here and nowhere else.
    const interp = new Interpolator();
    const xs: number[] = [];
    for (let tick = 1; tick <= 200; tick++) {
      interp.push(tick, snapshotAt(3));
      interp.update(1 / 144);
      const r = interp.remotes.get(REMOTE_EID);
      if (r?.visible) xs.push(r.x);
    }
    for (const x of xs) expect(Math.abs(x - 3)).toBeLessThan(0.01);
  });
});
