/**
 * The M0 acceptance test: does prediction actually agree with authority?
 *
 * This is the thing M0 exists to prove. It runs a real authoritative sim and a
 * real client `Prediction` over the same command stream, delivers snapshots
 * with latency and loss, and asserts the client never has to correct — because
 * both sides are running the same function over the same bytes.
 *
 * If someone later forks the movement rule, or predicts from unquantised input,
 * or changes one side's iteration order, this test starts failing immediately
 * rather than in a playtest two milestones from now.
 */

import { describe, expect, test } from "bun:test";
import {
  BUTTON,
  GREYBOX_M0,
  GREYBOX_M0_WORLD,
  STATE,
  createCharacterState,
  createLocalBlock,
  dequantizeMoveAxis,
  dequantizePitch,
  dequantizeYaw,
  quantizeMoveAxis,
  quantizePitch,
  quantizePosXZ,
  quantizePosY,
  quantizeVel,
  quantizeYaw,
  stepCharacter,
  type CharacterState,
  type Command,
  type LocalBlock,
  type WireCommand,
} from "@steel/shared";
import { Prediction } from "../src/net/prediction.ts";

/** The server's view of one player. Mirrors what Room.tick does per client. */
class AuthoritativeSim {
  readonly state: CharacterState;
  lastProcessedTick = 0;
  private readonly cmd: Command = {
    tick: 0,
    buttons: 0,
    moveX: 0,
    moveY: 0,
    yaw: 0,
    pitch: 0,
    subtick: 0,
  };

  constructor(x: number, y: number, z: number, yaw: number) {
    this.state = createCharacterState(x, y, z);
    this.state.yaw = yaw;
  }

  apply(tick: number, c: WireCommand): void {
    this.cmd.tick = tick;
    this.cmd.buttons = c.buttons;
    this.cmd.moveX = dequantizeMoveAxis(c.qMoveX);
    this.cmd.moveY = dequantizeMoveAxis(c.qMoveY);
    this.cmd.yaw = dequantizeYaw(c.qYaw);
    this.cmd.pitch = dequantizePitch(c.qPitch);
    stepCharacter(this.state, this.cmd, GREYBOX_M0_WORLD);
    this.lastProcessedTick = tick;
  }

  /** The local player block exactly as the wire carries it. */
  block(): LocalBlock {
    const b = createLocalBlock();
    b.qx = quantizePosXZ(this.state.x);
    b.qy = quantizePosY(this.state.y);
    b.qz = quantizePosXZ(this.state.z);
    b.qvx = quantizeVel(this.state.vx);
    b.qvy = quantizeVel(this.state.vy);
    b.qvz = quantizeVel(this.state.vz);
    b.qYaw = quantizeYaw(this.state.yaw);
    b.qPitch = quantizePitch(this.state.pitch);
    b.health = 100;
    b.stateFlags = this.state.flags;
    return b;
  }
}

/** A varied but reproducible command stream — no Math.random in tests. */
function commandAt(tick: number): WireCommand {
  const yaw = Math.sin(tick * 0.017) * 3.1;
  const moveY = tick % 90 < 60 ? 1 : -1;
  const moveX = Math.sin(tick * 0.041) > 0.3 ? 1 : Math.sin(tick * 0.041) < -0.3 ? -1 : 0;
  let buttons = 0;
  if (tick % 47 === 0) buttons |= 1 << BUTTON.Jump;
  if (tick % 131 < 20) buttons |= 1 << BUTTON.Crouch;
  if (tick % 97 < 30) buttons |= 1 << BUTTON.Sprint;

  // Normalised exactly as InputSampler does before quantising.
  let mx = moveX;
  let my = moveY;
  if (mx !== 0 && my !== 0) {
    mx *= 0.7071067811865476;
    my *= 0.7071067811865476;
  }

  return {
    buttons,
    qMoveX: quantizeMoveAxis(mx),
    qMoveY: quantizeMoveAxis(my),
    qYaw: quantizeYaw(yaw),
    qPitch: quantizePitch(Math.sin(tick * 0.009) * 1.2), subtick: 0
  };
}

interface Delivered {
  block: LocalBlock;
  ackedTick: number;
  arrivesAt: number;
}

function runSession(opts: { ticks: number; latencyTicks: number; lossEvery: number }) {
  const spawn = GREYBOX_M0.spawns[0]!;
  const server = new AuthoritativeSim(spawn.x, spawn.y, spawn.z, spawn.yaw);
  server.state.flags = STATE.Grounded;

  const client = new Prediction(GREYBOX_M0_WORLD);
  client.reset(spawn.x, spawn.y, spawn.z, spawn.yaw);
  // The client's first snapshot adopts the server state; start it there so the
  // test measures steady-state agreement rather than the join.
  client.state.flags = STATE.Grounded;
  client.prevState.flags = STATE.Grounded;

  const inFlight: Delivered[] = [];

  for (let tick = 1; tick <= opts.ticks; tick++) {
    const cmd = commandAt(tick);

    // Client predicts immediately.
    client.predict(tick, cmd);

    // Server consumes the same command one tick later (network delay).
    server.apply(tick, cmd);

    // Server sends a snapshot; some are lost, all arrive late.
    if (opts.lossEvery === 0 || tick % opts.lossEvery !== 0) {
      inFlight.push({
        block: server.block(),
        ackedTick: server.lastProcessedTick,
        arrivesAt: tick + opts.latencyTicks,
      });
    }

    while (inFlight.length > 0 && inFlight[0]!.arrivesAt <= tick) {
      const d = inFlight.shift()!;
      client.reconcile(d.block, d.ackedTick);
    }
  }

  return { server, client };
}

describe("prediction vs authority", () => {
  test("never corrects: the client and the server compute the same thing", () => {
    const { server, client } = runSession({ ticks: 900, latencyTicks: 3, lossEvery: 0 });

    // Zero corrections is the real assertion. Any drift at all between the two
    // implementations shows up here within a handful of ticks, because the
    // threshold (2cm) is far above the 7.81mm position quantum and far below
    // anything a genuine divergence would produce.
    expect(client.stats.corrections).toBe(0);
    expect(client.stats.worstErrorM).toBeLessThan(0.008);

    // And the two really did end up in the same place.
    expect(Math.abs(client.state.x - server.state.x)).toBeLessThan(0.02);
    expect(Math.abs(client.state.y - server.state.y)).toBeLessThan(0.02);
    expect(Math.abs(client.state.z - server.state.z)).toBeLessThan(0.02);
  });

  test("survives packet loss without correcting", () => {
    // Every third snapshot dropped — far worse than the 2% dev injection.
    const { server, client } = runSession({ ticks: 900, latencyTicks: 4, lossEvery: 3 });
    expect(client.stats.corrections).toBe(0);
    expect(Math.abs(client.state.x - server.state.x)).toBeLessThan(0.02);
    expect(Math.abs(client.state.z - server.state.z)).toBeLessThan(0.02);
  });

  test("survives high latency without correcting", () => {
    // 12 ticks ≈ 400ms round trip. Prediction should not care.
    const { server, client } = runSession({ ticks: 600, latencyTicks: 12, lossEvery: 7 });
    expect(client.stats.corrections).toBe(0);
    expect(Math.abs(client.state.x - server.state.x)).toBeLessThan(0.02);
  });

  test("corrects and converges when the server genuinely disagrees", () => {
    const spawn = GREYBOX_M0.spawns[0]!;
    const server = new AuthoritativeSim(spawn.x, spawn.y, spawn.z, spawn.yaw);
    server.state.flags = STATE.Grounded;
    const client = new Prediction(GREYBOX_M0_WORLD);
    client.reset(spawn.x, spawn.y, spawn.z, spawn.yaw);
    client.state.flags = STATE.Grounded;
    client.prevState.flags = STATE.Grounded;

    for (let tick = 1; tick <= 200; tick++) {
      const cmd = commandAt(tick);
      client.predict(tick, cmd);
      server.apply(tick, cmd);
      // At tick 60 the server shoves the player 3m sideways — a knockback, a
      // teleport, or a desync. The client must accept it, not argue with it.
      if (tick === 60) server.state.z += 3;
      client.reconcile(server.block(), server.lastProcessedTick);
    }

    expect(client.stats.corrections).toBeGreaterThan(0);
    // Converged: after the correction the two agree again.
    expect(Math.abs(client.state.z - server.state.z)).toBeLessThan(0.02);
    // And the visual offset used to hide it has decayed to nothing.
    client.decayOffset(1);
    expect(Math.abs(client.offsetZ)).toBeLessThan(0.001);
  });

  test("replays unacked commands rather than dropping them", () => {
    const spawn = GREYBOX_M0.spawns[4]!;
    const server = new AuthoritativeSim(spawn.x, spawn.y, spawn.z, spawn.yaw);
    server.state.flags = STATE.Grounded;
    const client = new Prediction(GREYBOX_M0_WORLD);
    client.reset(spawn.x, spawn.y, spawn.z, spawn.yaw);
    client.state.flags = STATE.Grounded;
    client.prevState.flags = STATE.Grounded;

    // Client runs 30 ticks ahead; the server has only consumed the first.
    for (let tick = 1; tick <= 30; tick++) client.predict(tick, commandAt(tick));
    server.apply(1, commandAt(1));
    expect(client.unackedCommands).toBe(30);

    client.reconcile(server.block(), 1);
    // 29 commands still in flight, and they were re-applied on top of the
    // authoritative state rather than thrown away.
    expect(client.unackedCommands).toBe(29);

    // Catch the server up over the same commands; both must land together.
    for (let tick = 2; tick <= 30; tick++) server.apply(tick, commandAt(tick));
    expect(Math.abs(client.state.x - server.state.x)).toBeLessThan(0.02);
    expect(Math.abs(client.state.z - server.state.z)).toBeLessThan(0.02);
  });
});
