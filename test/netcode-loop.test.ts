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
import { DEV_STATE, DevCmd } from "@steel/shared";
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

describe("the physics playground", () => {
  async function physics() {
    const { PhysicsWorld } = await import("../packages/server-raid/src/physics.ts");
    return PhysicsWorld.create();
  }

  /**
   * The whole design rests on one property: a crate the server has marked
   * `Solid` is asleep, so its position cannot change, so the client holds it in
   * exactly the same place however stale its snapshot is. Colliding against it
   * therefore costs nothing — no corrections, no snapping. If solidity ever
   * stops implying "cannot move", walking into a crate starts yanking players.
   */
  test("walking into a crate is solid, exact, and never snaps", async () => {
    const r = runLoop({
      ticks: 400,
      latency: 3,
      jitter: 2,
      lossOneIn: 0,
      clientRateScale: 1,
      physics: await physics(),
      props: 8,
      settleTicks: 240,
      spawn: { x: -5.86, y: 0.05, z: 2.4, yaw: 0 },
    });

    // Solid: the hull never enters a crate the server called solid.
    expect(r.worstPenetrationSleepingM).toBeLessThan(0.005);
    // Exact: client and server differ only by wire quantisation.
    expect(Math.abs(r.playerX - r.serverX)).toBeLessThan(0.01);
    expect(Math.abs(r.playerZ - r.serverZ)).toBeLessThan(0.01);
    // And no snapping, which is the thing a player actually feels.
    expect(r.worstSnapBackM).toBe(0);
    expect(r.adoptions).toBe(1);
  }, 30000);

  test("solid crates hold up under latency, jitter and loss", async () => {
    const r = runLoop({
      ticks: 500,
      latency: 5,
      jitter: 3,
      lossOneIn: 8,
      clientRateScale: 1.01,
      physics: await physics(),
      props: 8,
      settleTicks: 240,
      spawn: { x: -5.86, y: 0.05, z: 6.0, yaw: 0 },
    });
    expect(r.worstPenetrationSleepingM).toBeLessThan(0.005);
    expect(r.worstSnapBackM).toBe(0);
  }, 30000);

  test("leaning on a crate pushes it — solid does not mean immovable", async () => {
    const { Position } = await import("@steel/shared");
    const r = runLoop({
      ticks: 300,
      latency: 2,
      jitter: 1,
      lossOneIn: 0,
      clientRateScale: 1,
      physics: await physics(),
      props: 8,
      settleTicks: 240,
      spawn: { x: -5.9, y: 0.05, z: 2.2, yaw: 0 },
    });

    // The crate ahead of the player was shoved well past where it settled.
    let pushed = false;
    for (const eid of r.room.propEids) {
      if (Position.z[eid]! < -3.8) pushed = true;
    }
    expect(pushed).toBe(true);
    // The player followed it rather than being stopped by a wall.
    expect(r.playerZ).toBeLessThan(0.5);
    // And pushing never yanked them.
    expect(r.worstSnapBackM).toBe(0);
  }, 30000);

  /**
   * Pushing has to feel immediate. The client cannot know where a shoved crate
   * ends up until a snapshot arrives, so if it waits to be told, the player
   * stands still for a whole round trip and then lurches. Predicting that
   * contact makes a crate yield — which is a function of the command stream, so
   * both sides derive it identically — turns that into one simulation tick.
   *
   * Measured before the fix: 167ms at 66ms rtt, 300ms at 198ms, 533ms at 396ms.
   */
  test("pushing a crate costs one tick, not one round trip", async () => {
    const physicsWorld = await physics();
    const cruise = 6.2 / 30; // metres per tick at walking speed

    for (const latency of [1, 3, 6]) {
      const r = runLoop({
        ticks: 200,
        latency,
        jitter: 2,
        lossOneIn: 0,
        clientRateScale: 1,
        physics: physicsWorld,
        props: 8,
        settleTicks: 240,
        spawn: { x: -5.86, y: 0.05, z: 2.4, yaw: 0 },
        trace: true,
      });

      const step: number[] = [];
      for (let i = 1; i < r.trace.length; i++) {
        step.push(r.trace[i - 1]!.renderZ - r.trace[i]!.renderZ);
      }
      // First tick near the crate where forward progress collapses.
      let first = -1;
      for (let i = 5; i < step.length; i++) {
        if (r.trace[i]!.renderZ < -2.2 && step[i]! < cruise * 0.25) {
          first = i;
          break;
        }
      }
      expect(first).toBeGreaterThan(0); // it really did get blocked

      let stall = 0;
      while (first + stall < step.length && step[first + stall]! < cruise * 0.25) stall++;

      // One tick, and — the point — the same at every latency.
      expect(stall).toBeLessThanOrEqual(2);
      expect(r.worstSnapBackM).toBe(0);
    }
  }, 40000);

  test("a crate can be stood on, at the same height on both sides", async () => {
    const r = runLoop({
      ticks: 150,
      latency: 2,
      jitter: 1,
      lossOneIn: 0,
      clientRateScale: 1,
      physics: await physics(),
      props: 8,
      settleTicks: 240,
      // Dropped straight down onto a settled crate.
      spawn: { x: -5.86, y: 2.2, z: -3.19, yaw: 0 },
      command: () => ({ buttons: 0, qMoveX: 0, qMoveY: 0, qYaw: 0, qPitch: 0 , subtick: 0}),
    });

    // The crate's top surface is at 0.56; the player stands on it, not in it
    // and not through it onto the floor.
    expect(r.playerY).toBeGreaterThan(0.5);
    expect(r.playerY).toBeLessThan(0.7);
    expect(Math.abs(r.playerY - r.serverY)).toBeLessThan(0.01);
    expect(r.worstSnapBackM).toBe(0);
  }, 30000);
});

describe("input bursts", () => {
  /**
   * A frame hitch makes the client emit several commands in one frame. The
   * server used to cap its queue at 5 and drop the oldest, silently discarding
   * commands the client had already predicted — a guaranteed correction. It now
   * catches up by running the extra steps instead.
   */
  test("a client running fast loses no commands and is never corrected", () => {
    const r = runLoop({ ticks: 900, latency: 2, jitter: 2, lossOneIn: 0, clientRateScale: 1.06 });
    expect(r.corrections).toBe(0);
    expect(r.adoptions).toBe(1);
    expect(r.worstSnapBackM).toBeLessThan(IMPERCEPTIBLE_M);
  });
});

describe("dev powers are simulated state, not a server-side branch", () => {
  /**
   * Noclip and freeze go through the SHARED movement step, via
   * `CharacterState.devFlags`, and the flags are replicated in the local block
   * on every ack rather than only inside a correction. So the client predicts
   * them.
   *
   * The alternative — a server that quietly moves a noclipping player itself —
   * is the death bug again (architecture.md §17.2): the client keeps predicting
   * the rule it knows, the server applies a different one, and every tick is a
   * correction for as long as the power is on.
   *
   * One correction at the toggle is unavoidable and expected: nothing in the
   * command stream says "you now fly", so the client cannot know until told.
   * What must not happen is corrections that keep coming afterwards.
   */
  const DEV_AT = 120;

  test("noclip is predicted — the toggle costs one correction, not one per tick", () => {
    const r = runLoop({
      ticks: 600,
      latency: 3,
      jitter: 1,
      lossOneIn: 0,
      clientRateScale: 1,
      dev: [{ tick: DEV_AT, cmd: DevCmd.ToggleDev, arg: DEV_STATE.Noclip }],
    });
    expect(r.clientDevFlags).toBe(DEV_STATE.Noclip);
    expect(r.corrections).toBeLessThanOrEqual(2);
    // Holding W walks into the greybox's north wall and stops there; noclip
    // flies through it. BOTH sides must end up well outside the room — a client
    // that was not predicting noclip would still be pressed against the wall at
    // z ≈ −14.6, while the server was 100 m away.
    expect(r.serverZ).toBeLessThan(-50);
    expect(r.playerZ).toBeLessThan(-50);
    // They do not land on the same number, and should not: the client predicts
    // `latency + jitter` ticks ahead of the server by design, which at 6.2 m/s
    // is about a metre. Position equality is only expected where something
    // (here, the wall) is holding both sides still.
    expect(Math.abs(r.playerZ - r.serverZ)).toBeLessThan(1.5);
  });

  test("freeze stops the player on both sides at once", () => {
    const r = runLoop({
      ticks: 400,
      latency: 3,
      jitter: 1,
      lossOneIn: 0,
      clientRateScale: 1,
      dev: [{ tick: DEV_AT, cmd: DevCmd.ToggleDev, arg: DEV_STATE.Frozen }],
    });
    expect(r.clientDevFlags).toBe(DEV_STATE.Frozen);
    expect(r.corrections).toBeLessThanOrEqual(2);
    expect(Math.abs(r.playerZ - r.serverZ)).toBeLessThan(0.05);
    // And the freeze actually held: 280 ticks of holding W after it went on.
    expect(r.worstSnapBackM).toBeLessThan(IMPERCEPTIBLE_M);
  });

  test("a dev command from a client on a server without STEEL_DEV=1 does nothing", () => {
    const r = runLoop({
      ticks: 300,
      latency: 3,
      jitter: 1,
      lossOneIn: 0,
      clientRateScale: 1,
      dev: [{ tick: DEV_AT, cmd: DevCmd.ToggleDev, arg: DEV_STATE.Noclip }],
      devEnabled: false,
    });
    expect(r.clientDevFlags).toBe(0);
    expect(r.corrections).toBe(0);
  });
});
