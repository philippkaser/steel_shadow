/**
 * The health-pack channel.
 *
 * This is a shared-sim rule, which means prediction and authority both run it
 * and a disagreement is a desync rather than a cosmetic bug. The cases below
 * are the ones that would produce one.
 */

import { describe, expect, test } from "bun:test";
import {
  BUTTON,
  PICKUP,
  STATE,
  createCharacterState,
  stepHeal,
  withinPickupRange,
} from "../src/index.ts";
import type { CharacterState, Command } from "../src/sim/movement.ts";

function cmd(buttons = 0): Command {
  return { tick: 0, buttons, moveX: 0, moveY: 0, yaw: 0, pitch: 0, subtick: 0 };
}

const USE = 1 << BUTTON.Use;

function withPacks(n: number): CharacterState {
  const s = createCharacterState();
  s.healthPacks = n;
  return s;
}

describe("the heal channel", () => {
  test("a press with a pack starts it and spends the pack immediately", () => {
    const s = withPacks(2);
    expect(stepHeal(s, cmd(USE))).toBe(false);
    expect(s.healthPacks).toBe(1);
    expect(s.healTicks).toBe(PICKUP.healTicks);
    expect(s.flags & STATE.Healing).not.toBe(0);
  });

  /**
   * The pack is spent at the START, not on completion.
   *
   * Otherwise a player starts the channel, dies at 0.9 s, and respawns with the
   * pack still in hand — the second was never paid for, and the commitment that
   * makes the channel interesting evaporates.
   */
  test("dying mid-channel does not refund the pack", () => {
    const s = withPacks(1);
    stepHeal(s, cmd(USE));
    expect(s.healthPacks).toBe(0);

    s.flags |= STATE.Downed;
    expect(stepHeal(s, cmd(0))).toBe(false);
    expect(s.healTicks).toBe(0);
    expect(s.healthPacks).toBe(0);
    expect(s.flags & STATE.Healing).toBe(0);
  });

  test("a press with no packs does nothing at all", () => {
    const s = withPacks(0);
    expect(stepHeal(s, cmd(USE))).toBe(false);
    expect(s.healTicks).toBe(0);
    expect(s.flags & STATE.Healing).toBe(0);
  });

  test("it completes exactly once, on the last tick", () => {
    const s = withPacks(1);
    stepHeal(s, cmd(USE));
    let completions = 0;
    for (let i = 0; i < PICKUP.healTicks + 10; i++) {
      if (stepHeal(s, cmd(0))) completions++;
    }
    expect(completions).toBe(1);
    expect(s.flags & STATE.Healing).toBe(0);
  });

  test("it takes the configured number of ticks, not one more or fewer", () => {
    const s = withPacks(1);
    stepHeal(s, cmd(USE));
    let ticks = 0;
    while (!stepHeal(s, cmd(0))) {
      ticks++;
      if (ticks > 1000) throw new Error("channel never completed");
    }
    expect(ticks + 1).toBe(PICKUP.healTicks);
  });

  /**
   * The edge trigger, and why it is not optional.
   *
   * The server fabricates a command when its input queue runs dry, and a
   * fabricated command REPEATS the last button state. A level trigger would
   * start a fresh channel on every one of those ticks and empty a full
   * inventory in three frames — and it would do it only on a laggy connection,
   * which is the worst possible way to find a bug.
   */
  test("holding the key does not start a second channel", () => {
    const s = withPacks(3);
    for (let i = 0; i < PICKUP.healTicks * 2; i++) stepHeal(s, cmd(USE));
    expect(s.healthPacks).toBe(2);
  });

  test("releasing and pressing again does start a second one", () => {
    const s = withPacks(3);
    stepHeal(s, cmd(USE));
    while (!stepHeal(s, cmd(USE))) {
      /* run the first channel out with the key still held */
    }
    expect(s.healthPacks).toBe(2);
    stepHeal(s, cmd(0)); // release
    stepHeal(s, cmd(USE)); // press again
    expect(s.healthPacks).toBe(1);
    expect(s.healTicks).toBe(PICKUP.healTicks);
  });

  test("a channel started while already healing is ignored", () => {
    const s = withPacks(3);
    stepHeal(s, cmd(USE));
    stepHeal(s, cmd(0));
    stepHeal(s, cmd(USE));
    expect(s.healthPacks).toBe(2);
  });
});

describe("pickup range", () => {
  test("is measured to the chest, so floor and crate-top are equally reachable", () => {
    const s = createCharacterState(0, 0, 0);
    // A pickup at chest height, straight ahead, inside the radius.
    expect(withinPickupRange(s, 0, 0.9, PICKUP.radiusMetres - 0.05)).toBe(true);
    // The same distance away but at the player's feet is still in range,
    // because the chest offset is small next to the radius.
    expect(withinPickupRange(s, 0, 0.5, 0.4)).toBe(true);
  });

  test("rejects anything past the radius", () => {
    const s = createCharacterState(0, 0, 0);
    expect(withinPickupRange(s, 0, 0.9, PICKUP.radiusMetres + 0.2)).toBe(false);
    expect(withinPickupRange(s, 10, 0.9, 0)).toBe(false);
  });

  test("the radius is generous enough to grab while moving", () => {
    // 6.2 m/s is `MOVE.maxGroundSpeed`, so a player crosses 0.21 m in a tick.
    // A radius under that could be stepped straight over between two ticks.
    expect(PICKUP.radiusMetres).toBeGreaterThan(0.21);
  });
});
