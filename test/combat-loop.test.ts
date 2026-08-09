/**
 * The netcode loop with the gun in it.
 *
 * `netcode-loop.test.ts` proved M0's movement holds under a bad link. It could
 * not see M1's failures, for one reason: its client never equipped a weapon, so
 * every code path added in M1 — predicted firing, ammo reconciliation, the
 * death state — was dark. Three faults hid behind that and all three reached a
 * play session as "extreme disconnects, jumps and teleportation":
 *
 *  1. Client and server started a weapon with different fire credit, so the
 *     client fired its first round three ticks early, the magazines diverged by
 *     one, and — because ammo divergence forced a full positional correction —
 *     the player was yanked backwards 30 times a second, forever.
 *  2. A dead player's command was CONSUMED AND ACKED and then not simulated.
 *     "One client command is one simulation step, always" is the hardest rule in
 *     CLAUDE.md, and death broke it for 90 consecutive ticks.
 *  3. A weapon disagreement escalated into a position correction, so a
 *     cosmetic-scale desync moved the player.
 *
 * These tests exist so none of that can come back quietly.
 */

import { describe, expect, test } from "bun:test";
import { BUTTON, M1_WEAPON, quantizeMoveAxis, quantizePitch, quantizeYaw, type WireCommand } from "@steel/shared";
import { runLoop } from "./support/netcode-loop.ts";

/** Imperceptible, in metres. Below this nobody can see a correction. */
const IMPERCEPTIBLE_M = 0.02;

/** Walk forward holding the trigger — the single most ordinary thing in an FPS. */
function walkAndFire(): WireCommand {
  return {
    buttons: 1 << BUTTON.Fire,
    qMoveX: 0,
    qMoveY: quantizeMoveAxis(1),
    qYaw: quantizeYaw(0),
    qPitch: quantizePitch(0),
    subtick: 0,
  };
}

/** Stand still and hold the trigger. Isolates the weapon from movement. */
function standAndFire(): WireCommand {
  return {
    buttons: 1 << BUTTON.Fire,
    qMoveX: 0,
    qMoveY: 0,
    qYaw: quantizeYaw(0),
    qPitch: quantizePitch(0),
    subtick: 0,
  };
}

describe("firing does not desynchronise the player", () => {
  test("holding the trigger on a clean link costs zero corrections", () => {
    // The regression for fault 1. Before the fix this produced a correction on
    // essentially every snapshot, on a PERFECT link, without the player moving
    // an inch — because the two sides disagreed about the magazine and the
    // disagreement was resolved by moving the player.
    const r = runLoop({
      ticks: 600,
      latency: 1,
      jitter: 0,
      lossOneIn: 0,
      clientRateScale: 1,
      weapon: true,
      command: standAndFire,
    });
    expect(r.corrections).toBe(0);
    expect(r.ammoCorrections).toBe(0);
    expect(r.snapBacks).toBe(0);
  });

  test("client and server agree on the magazine, shot for shot", () => {
    const r = runLoop({
      ticks: 600,
      latency: 2,
      jitter: 1,
      lossOneIn: 0,
      clientRateScale: 1,
      weapon: true,
      command: standAndFire,
    });
    expect(r.clientAmmo).toBe(r.serverAmmo);
  });

  test("walking and firing together is still smooth", () => {
    const r = runLoop({
      ticks: 600,
      latency: 2,
      jitter: 1,
      lossOneIn: 0,
      clientRateScale: 1,
      weapon: true,
      command: walkAndFire,
    });
    expect(r.corrections).toBe(0);
    expect(r.snapBacks).toBe(0);
    expect(r.worstSnapBackM).toBeLessThan(IMPERCEPTIBLE_M);
  });

  test("and under clock drift, jitter and packet loss", () => {
    for (const clientRateScale of [1.01, 0.99]) {
      const r = runLoop({
        ticks: 900,
        latency: 3,
        jitter: 2,
        lossOneIn: 12,
        clientRateScale,
        weapon: true,
        command: walkAndFire,
      });
      expect(r.worstSnapBackM).toBeLessThan(IMPERCEPTIBLE_M);
      expect(r.snapBacks).toBe(0);
      expect(r.clientAmmo).toBe(r.serverAmmo);
    }
  });

  test("a genuinely bad link does not yank the player around", () => {
    const r = runLoop({
      ticks: 900,
      latency: 4,
      jitter: 3,
      lossOneIn: 4,
      clientRateScale: 1.005,
      weapon: true,
      command: walkAndFire,
    });
    expect(r.worstSnapBackM).toBeLessThan(IMPERCEPTIBLE_M);
  });
});

describe("death", () => {
  test("dying does not put the player in a correction loop", () => {
    // The regression for fault 2. The server used to ack a dead player's
    // commands without simulating them, so for the whole 90-tick death window
    // the client predicted movement the server never performed. The player
    // experienced being stuck on nothing while being yanked backwards, and then
    // a teleport when the respawn landed.
    //
    // A death is allowed exactly ONE correction — the moment the client learns
    // it is down, which is a real round trip and cannot be predicted away.
    const r = runLoop({
      ticks: 300,
      latency: 2,
      jitter: 1,
      lossOneIn: 0,
      clientRateScale: 1,
      weapon: true,
      command: walkAndFire,
      killAtTick: 60,
    });
    // One for the death, one for the respawn teleport. Not ninety.
    expect(r.corrections).toBeLessThanOrEqual(2);
  });

  test("a dead player is frozen on BOTH sides, not just the server's", () => {
    // The specific thing that produced "stuck on seemingly nothing": the server
    // froze and the client did not, so the client walked away from its own body
    // and was dragged back every snapshot.
    const r = runLoop({
      ticks: 60,
      latency: 2,
      jitter: 0,
      lossOneIn: 0,
      clientRateScale: 1,
      weapon: true,
      command: walkAndFire,
      killAtTick: 20,
      trace: true,
    });

    // After the client has learned it is down, its predicted position must stop
    // moving — the same as the server's.
    const late = r.trace.slice(-15);
    const spread = Math.max(...late.map((t) => t.stateZ)) - Math.min(...late.map((t) => t.stateZ));
    expect(spread).toBeLessThan(0.01);
  });

  test("the client is TOLD it is down, even standing perfectly still", () => {
    // The subtle half of fault 2, and the one that survived the first fix.
    // `STATE.Downed` used to reach the client only inside a position
    // correction — so a player killed while standing still never diverged,
    // never got corrected, and never found out. They kept predicting as a live
    // player, the HUD kept saying they were fine, and the freeze was not
    // predicted at all; it only looked right because they were not moving.
    const r = runLoop({
      ticks: 90,
      latency: 2,
      jitter: 0,
      lossOneIn: 0,
      clientRateScale: 1,
      weapon: true,
      command: standAndFire,
      killAtTick: 30,
      trace: true,
    });
    expect(r.clientDowned).toBe(true);
    expect(r.corrections).toBe(0);
  });

  test("a dead player cannot fire, on either side", () => {
    // Otherwise the client burns ammo the server refuses, and every refused
    // round is another magazine disagreement to reconcile.
    const alive = runLoop({
      ticks: 60,
      latency: 1,
      jitter: 0,
      lossOneIn: 0,
      clientRateScale: 1,
      weapon: true,
      command: standAndFire,
    });
    const dead = runLoop({
      ticks: 60,
      latency: 1,
      jitter: 0,
      lossOneIn: 0,
      clientRateScale: 1,
      weapon: true,
      command: standAndFire,
      killAtTick: 10,
    });
    // 60 ticks is comfortably inside one magazine at any rate this weapon has
    // shipped with, so the counts are a direct comparison rather than a point
    // in an auto-reload cycle.
    const aliveSpent = M1_WEAPON.magazine - alive.clientAmmo;
    const deadSpent = M1_WEAPON.magazine - dead.clientAmmo;
    // Derived from the rate. Hardcoding "> 10" made this a test about 680 RPM
    // rather than about death, and it failed on a retune instead of on a bug.
    const roundsIn60Ticks = Math.floor(60 / ((30 * 60) / M1_WEAPON.rpm));
    expect(aliveSpent).toBeGreaterThanOrEqual(roundsIn60Ticks);
    expect(deadSpent).toBeLessThan(aliveSpent);
    expect(dead.clientAmmo).toBe(dead.serverAmmo);
  });

  test("the magazines still agree across a death and a respawn", () => {
    const r = runLoop({
      ticks: 300,
      latency: 3,
      jitter: 2,
      lossOneIn: 10,
      clientRateScale: 1.005,
      weapon: true,
      command: walkAndFire,
      killAtTick: 60,
    });

    /**
     * The client may be AHEAD by rounds it has predicted and the server has not
     * consumed yet. It may never be behind, and the gap may never grow.
     *
     * This asserted exact equality and was a rate-dependent coin toss: the loop
     * runs the client at 1.005x, so after 300 ticks it is a tick and a half
     * ahead, and whether that straddles a shot boundary depends entirely on how
     * many ticks a shot takes. It passed at 680 RPM and at 240, and failed at
     * 220, 260 and 300 — which looked like a desync the retune had introduced
     * and was in fact the test measuring in-flight prediction as if it were
     * divergence.
     *
     * The real property is that prediction runs ahead by a BOUNDED amount and
     * never falls behind. A genuine desync breaks both halves of that: it grows,
     * and it goes in whichever direction the bug points.
     */
    expect(r.clientAmmo).toBeLessThanOrEqual(r.serverAmmo);
    expect(r.serverAmmo - r.clientAmmo).toBeLessThanOrEqual(1);
  });
});
