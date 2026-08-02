/**
 * The whole netcode loop, in one process, with a controllable network.
 *
 * See test/support/netcode-loop.ts for the harness and why it lives outside
 * both packages.
 *
 * These tests exist because `packages/client/test/prediction.test.ts` passed
 * with flying colours while the game was visibly stuttering several times a
 * second. That test drives an idealised server which consumes exactly one
 * command per tick, so it could not see any of the three faults below. The
 * measurement that matters to a player is not "is the prediction error small",
 * it is "does the world ever move backwards under me".
 */

import { describe, expect, test } from "bun:test";
import { runLoop } from "./support/netcode-loop.ts";

/** A snap-back this large is invisible; anything approaching a tick of travel
 *  (~0.21m at walking speed) is the stutter this suite was written to kill. */
const IMPERCEPTIBLE_M = 0.02;

describe("the full loop under a realistic link", () => {
  test("a LAN-quality link with tick-phase jitter never moves the player backwards", () => {
    // 1 tick of latency, ±1 tick of jitter: this is localhost. If movement is
    // not smooth here it is not smooth anywhere.
    const r = runLoop({ ticks: 600, latency: 1, jitter: 1, lossOneIn: 0, clientRateScale: 1 });
    expect(r.worstSnapBackM).toBeLessThan(IMPERCEPTIBLE_M);
    expect(r.snapBacks).toBe(0);
    expect(r.corrections).toBe(0);
  });

  test("clock drift between client and server never moves the player backwards", () => {
    // The client's rAF clock against the server's timer deadline. Real machines
    // drift constantly, in both directions.
    for (const clientRateScale of [1.01, 0.99]) {
      const r = runLoop({ ticks: 900, latency: 2, jitter: 1, lossOneIn: 0, clientRateScale });
      expect(r.worstSnapBackM).toBeLessThan(IMPERCEPTIBLE_M);
      expect(r.snapBacks).toBe(0);
    }
  });

  test("packet loss never moves the player backwards", () => {
    const r = runLoop({ ticks: 900, latency: 3, jitter: 2, lossOneIn: 12, clientRateScale: 1 });
    expect(r.worstSnapBackM).toBeLessThan(IMPERCEPTIBLE_M);
    expect(r.snapBacks).toBe(0);
  });

  test("survives a genuinely bad link without snapping", () => {
    // 25% loss each way, ~130ms of latency, jittery. Playable is not the claim;
    // "does not yank the player around" is.
    const r = runLoop({ ticks: 900, latency: 4, jitter: 3, lossOneIn: 4, clientRateScale: 1.005 });
    expect(r.worstSnapBackM).toBeLessThan(IMPERCEPTIBLE_M);
  });
});

describe("the three faults that caused the stutter", () => {
  /**
   * Fault 1. The client used to throw away its whole command history whenever
   * it adopted the server's state. The next ack then named a tick it no longer
   * held, so it adopted again — 593 adoptions in 600 ticks, each one a jump
   * backwards to a stale position.
   */
  test("the client adopts server state exactly once — at the join", () => {
    for (const opts of [
      { ticks: 600, latency: 1, jitter: 1, lossOneIn: 0, clientRateScale: 1 },
      { ticks: 900, latency: 3, jitter: 2, lossOneIn: 12, clientRateScale: 1.01 },
      { ticks: 900, latency: 4, jitter: 3, lossOneIn: 4, clientRateScale: 0.99 },
    ]) {
      const r = runLoop(opts);
      expect(r.adoptions).toBe(1);
    }
  });

  /**
   * Fault 2. The server used to invent a command when its queue was dry, which
   * put it one simulation step ahead of the client for a tick the client had
   * already predicted. Holding instead keeps command↔step alignment exact, and
   * exact alignment is what lets corrections stay at zero.
   */
  test("a starved server never runs ahead of the client's prediction", () => {
    const r = runLoop({ ticks: 900, latency: 2, jitter: 2, lossOneIn: 10, clientRateScale: 1 });
    expect(r.corrections).toBe(0);
    expect(r.worstErrorM).toBeLessThan(0.008); // quantisation only
  });

  /**
   * Fault 3. Tick-rate steering keeps the server's input queue off empty, so
   * the hold in fault 2 stays rare. Without it a client whose clock runs slow
   * spends several percent of its ticks frozen.
   */
  test("steering keeps the server's input queue off empty under clock drift", () => {
    const opts = { ticks: 1200, latency: 2, jitter: 1, lossOneIn: 0, clientRateScale: 0.95 };
    const unsteered = runLoop({ ...opts, steer: false });
    const steered = runLoop({ ...opts, steer: true });
    expect(steered.starvedTicks).toBeLessThan(unsteered.starvedTicks * 0.6);
    // And it is a gentle loop, not a lurch: never more than a few percent off.
    expect(steered.worstSnapBackM).toBeLessThan(IMPERCEPTIBLE_M);
  });
});
