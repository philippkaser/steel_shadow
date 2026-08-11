import { describe, expect, test } from "bun:test";
import { GREYBOX_M0_WORLD } from "../src/map/greybox.ts";
import { BUTTON, MOVE, STATE, TICK_DT } from "../src/sim/constants.ts";
import { StaticAabbWorld, type Aabb } from "../src/sim/collision.ts";
import {
  copyCharacterState,
  createCharacterState,
  stepCharacter,
  type CharacterState,
  type Command,
} from "../src/sim/movement.ts";
import {
  dequantizeMoveAxis,
  dequantizePitch,
  dequantizeYaw,
  quantizeMoveAxis,
  quantizePitch,
  quantizeYaw,
} from "../src/protocol/quantize.ts";

function box(minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number): Aabb {
  return { minX, minY, minZ, maxX, maxY, maxZ };
}

const flatWorld = new StaticAabbWorld([box(-100, -1, -100, 100, 0, 100)]);

function cmd(over: Partial<Command> = {}): Command {
  return { tick: 0, buttons: 0, moveX: 0, moveY: 0, yaw: 0, pitch: 0, subtick: 0, ...over };
}

/** Round a command through the wire, as the client is required to do. */
function quantised(c: Command): Command {
  return {
    tick: c.tick,
    buttons: c.buttons,
    moveX: dequantizeMoveAxis(quantizeMoveAxis(c.moveX)),
    moveY: dequantizeMoveAxis(quantizeMoveAxis(c.moveY)),
    yaw: dequantizeYaw(quantizeYaw(c.yaw)),
    pitch: dequantizePitch(quantizePitch(c.pitch)),
    subtick: c.subtick,
  };
}

function grounded(): CharacterState {
  const s = createCharacterState(0, 0, 0);
  s.flags = STATE.Grounded;
  return s;
}

describe("character step", () => {
  test("reaches, but does not exceed, the configured ground speed", () => {
    const s = grounded();
    const c = cmd({ moveY: 1 });
    for (let i = 0; i < 120; i++) stepCharacter(s, c, flatWorld);
    const speed = Math.sqrt(s.vx * s.vx + s.vz * s.vz);
    expect(speed).toBeGreaterThan(MOVE.maxGroundSpeed * 0.98);
    expect(speed).toBeLessThanOrEqual(MOVE.maxGroundSpeed + 1e-6);
  });

  test("yaw 0 means forward is −Z, and strafing is perpendicular to it", () => {
    const s = grounded();
    for (let i = 0; i < 60; i++) stepCharacter(s, cmd({ moveY: 1 }), flatWorld);
    expect(s.z).toBeLessThan(-1);
    expect(Math.abs(s.x)).toBeLessThan(1e-9);

    const t = grounded();
    for (let i = 0; i < 60; i++) stepCharacter(t, cmd({ moveX: 1 }), flatWorld);
    expect(t.x).toBeGreaterThan(1);
    expect(Math.abs(t.z)).toBeLessThan(1e-9);
  });

  test("diagonal movement is not faster than straight movement", () => {
    const straight = grounded();
    const diagonal = grounded();
    // The client normalises the stick before quantising; the sim also clamps.
    const inv = 0.7071067811865476;
    for (let i = 0; i < 120; i++) {
      stepCharacter(straight, cmd({ moveY: 1 }), flatWorld);
      stepCharacter(diagonal, cmd({ moveX: inv, moveY: inv }), flatWorld);
    }
    const s1 = Math.sqrt(straight.vx ** 2 + straight.vz ** 2);
    const s2 = Math.sqrt(diagonal.vx ** 2 + diagonal.vz ** 2);
    expect(Math.abs(s1 - s2)).toBeLessThan(0.01);
  });

  test("crouching and sprinting scale speed as configured", () => {
    const measure = (buttons: number, mult: number) => {
      const s = grounded();
      const c = cmd({ moveY: 1, buttons });
      for (let i = 0; i < 200; i++) stepCharacter(s, c, flatWorld);
      const speed = Math.sqrt(s.vx * s.vx + s.vz * s.vz);
      expect(speed).toBeGreaterThan(MOVE.maxGroundSpeed * mult * 0.97);
      expect(speed).toBeLessThanOrEqual(MOVE.maxGroundSpeed * mult + 1e-6);
    };
    measure(1 << BUTTON.Crouch, MOVE.crouchSpeedMult);
    measure(1 << BUTTON.Sprint, MOVE.sprintSpeedMult);
  });

  test("jump leaves the ground and gravity brings it back", () => {
    const s = grounded();
    stepCharacter(s, cmd({ buttons: 1 << BUTTON.Jump }), flatWorld);
    expect(s.flags & STATE.Grounded).toBe(0);
    expect(s.y).toBeGreaterThan(0);

    let ticks = 0;
    while ((s.flags & STATE.Grounded) === 0 && ticks < 300) {
      stepCharacter(s, cmd(), flatWorld);
      ticks++;
    }
    expect(s.flags & STATE.Grounded).toBe(STATE.Grounded);
    // ~0.58s of hang time at 6.4 m/s and 22 m/s². If this changes, jump feel changed.
    expect(ticks * TICK_DT).toBeGreaterThan(0.4);
    expect(ticks * TICK_DT).toBeLessThan(0.8);
  });

  test("cannot stand up under a low ceiling", () => {
    const world = new StaticAabbWorld([
      box(-100, -1, -100, 100, 0, 100),
      box(-2, 1.4, -2, 2, 2, 2), // 1.4m clearance: crouch fits, standing does not
    ]);
    const s = grounded();
    stepCharacter(s, cmd({ buttons: 1 << BUTTON.Crouch }), world);
    expect(s.flags & STATE.Crouched).toBe(STATE.Crouched);
    // Release crouch — the hull must stay small because the ceiling is there.
    stepCharacter(s, cmd(), world);
    expect(s.flags & STATE.Crouched).toBe(STATE.Crouched);
  });

  test("coyote time allows a jump just after walking off a ledge", () => {
    const world = new StaticAabbWorld([box(-100, -1, -100, 0, 0, 100)]);
    const s = createCharacterState(-0.2, 0.0, 0);
    s.flags = STATE.Grounded;
    // Walk until the hull actually clears the edge, rather than for a fixed
    // number of ticks: the exact tick it leaves on is a function of the hull
    // radius and the solver, and pinning it here makes this a test of that
    // arithmetic instead of a test of coyote time. It shifted by one when
    // `sweepBox` started reporting flush contacts (see the note there), and the
    // fixed count had landed exactly one tick outside the window.
    let walked = 0;
    while ((s.flags & STATE.Grounded) !== 0 && walked < 20) {
      stepCharacter(s, cmd({ moveX: 1 }), world);
      walked++;
    }
    expect(s.flags & STATE.Grounded).toBe(0);
    expect(s.coyoteTicks).toBeGreaterThan(0);
    expect(s.coyoteTicks).toBeLessThanOrEqual(MOVE.coyoteTicks);
    const before = s.vy;
    stepCharacter(s, cmd({ moveX: 1, buttons: 1 << BUTTON.Jump }), world);
    expect(s.vy).toBeGreaterThan(before);
  });

  test("stays inside the world bounds the protocol can express", () => {
    const s = createCharacterState(255, 0.05, 255);
    s.flags = STATE.Grounded;
    const world = new StaticAabbWorld([box(-300, -1, -300, 300, 0, 300)]);
    for (let i = 0; i < 200; i++) stepCharacter(s, cmd({ moveX: 1, moveY: 1 }), world);
    expect(s.x).toBeLessThanOrEqual(256);
    expect(s.z).toBeLessThanOrEqual(256);
  });
});

describe("determinism — the property prediction depends on", () => {
  test("the same command stream produces bit-identical state", () => {
    const run = () => {
      const s = grounded();
      for (let i = 0; i < 400; i++) {
        stepCharacter(
          s,
          quantised(
            cmd({
              tick: i,
              moveX: Math.sin(i * 0.11),
              moveY: Math.cos(i * 0.07),
              yaw: i * 0.031,
              pitch: Math.sin(i * 0.02) * 1.2,
              buttons: i % 37 === 0 ? 1 << BUTTON.Jump : 0,
            }),
          ),
          GREYBOX_M0_WORLD,
        );
      }
      return s;
    };
    const a = run();
    const b = run();
    expect(b.x).toBe(a.x);
    expect(b.y).toBe(a.y);
    expect(b.z).toBe(a.z);
    expect(b.vx).toBe(a.vx);
    expect(b.vy).toBe(a.vy);
    expect(b.vz).toBe(a.vz);
    expect(b.flags).toBe(a.flags);
  });

  test("replaying from a mid-stream snapshot reproduces the same end state", () => {
    // This is exactly what reconciliation does: restore an earlier state, then
    // re-apply the commands after it. If it does not land in the same place,
    // every correction introduces error instead of removing it.
    const commands: Command[] = [];
    for (let i = 0; i < 200; i++) {
      commands.push(
        quantised(
          cmd({
            tick: i,
            moveX: Math.sin(i * 0.23),
            moveY: Math.cos(i * 0.17),
            yaw: i * 0.05,
            buttons: i % 23 === 0 ? 1 << BUTTON.Jump : 0,
          }),
        ),
      );
    }

    const direct = grounded();
    let checkpoint: CharacterState | null = null;
    for (let i = 0; i < commands.length; i++) {
      if (i === 120) checkpoint = copyCharacterState(direct, createCharacterState());
      stepCharacter(direct, commands[i]!, GREYBOX_M0_WORLD);
    }

    const replayed = copyCharacterState(checkpoint!, createCharacterState());
    for (let i = 120; i < commands.length; i++) {
      stepCharacter(replayed, commands[i]!, GREYBOX_M0_WORLD);
    }

    expect(replayed.x).toBe(direct.x);
    expect(replayed.y).toBe(direct.y);
    expect(replayed.z).toBe(direct.z);
    expect(replayed.flags).toBe(direct.flags);
  });
});
