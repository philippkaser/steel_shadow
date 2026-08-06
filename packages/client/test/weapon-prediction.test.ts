/**
 * Predicted firing against authoritative firing.
 *
 * The claim `shared/sim/weapons.ts` makes is that there is exactly one weapon
 * implementation and both sides run it, so a burst that spans a reconciliation
 * comes out with the same ammo count, the same spray index and the same bullet
 * directions. This is that claim, executed.
 *
 * The server here is deliberately the same shape as `Room.tick`'s inner loop —
 * read state, step character, step weapon, write state — rather than a
 * simplified stand-in, because the thing most likely to break is the ORDER of
 * those calls, not the calls themselves.
 */

import { describe, expect, test } from "bun:test";
import {
  BUTTON,
  GREYBOX_M0_WORLD,
  M1_WEAPON,
  applyWeaponFlags,
  createCharacterState,
  createFiredShot,
  createWeaponState,
  createWeaponStepResult,
  equipWeapon,
  dequantizeMoveAxis,
  dequantizePitch,
  dequantizeYaw,
  eyeHeight,
  quantizeMoveAxis,
  quantizePitch,
  quantizeYaw,
  stepCharacter,
  stepWeapon,
  type CharacterState,
  type Command,
  type FiredShot,
  type LocalBlock,
  type WeaponState,
  type WireCommand,
} from "@steel/shared";
import {
  quantizePosXZ,
  quantizePosY,
  quantizeVel,
} from "@steel/shared/protocol/quantize.ts";
import { Prediction } from "../src/net/prediction.ts";

const SPAWN = { x: 0, y: 0.05, z: 0, yaw: 0 };
const SEED = 0xc0ffee;

/** The server's half: one player, one weapon, the same order Room.tick uses. */
class AuthoritativeSim {
  readonly char: CharacterState = createCharacterState(SPAWN.x, SPAWN.y, SPAWN.z);
  readonly weapon: WeaponState = createWeaponState(M1_WEAPON.id, SEED);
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
  private readonly shots: FiredShot[] = Array.from({ length: 4 }, createFiredShot);
  private readonly result = createWeaponStepResult();

  readonly fired: FiredShot[] = [];

  constructor() {
    this.char.yaw = SPAWN.yaw;
    // Through `equipWeapon`, not by assigning the fields — that is the whole
    // point of §17.1. A test that builds weapon state by hand is a second equip
    // path, and the first time there were two of those they disagreed about one
    // integer and put every firing player in a permanent correction loop.
    equipWeapon(this.weapon, M1_WEAPON, SEED);
  }

  apply(tick: number, c: WireCommand): void {
    this.cmd.tick = tick;
    this.cmd.buttons = c.buttons;
    this.cmd.moveX = dequantizeMoveAxis(c.qMoveX);
    this.cmd.moveY = dequantizeMoveAxis(c.qMoveY);
    this.cmd.yaw = dequantizeYaw(c.qYaw);
    this.cmd.pitch = dequantizePitch(c.qPitch);
    this.cmd.subtick = c.subtick;

    stepCharacter(this.char, this.cmd, GREYBOX_M0_WORLD);
    stepWeapon(
      this.weapon,
      this.cmd,
      M1_WEAPON,
      this.char,
      eyeHeight(this.char.flags),
      tick,
      this.shots,
      this.result,
    );
    applyWeaponFlags(this.char, this.weapon, tick);
    for (let i = 0; i < this.result.shotCount; i++) this.fired.push({ ...this.shots[i]! });
    this.lastProcessedTick = tick;
  }

  /** The local block the server would send after this tick. */
  block(): LocalBlock {
    return {
      qx: quantizePosXZ(this.char.x),
      qy: quantizePosY(this.char.y),
      qz: quantizePosXZ(this.char.z),
      qvx: quantizeVel(this.char.vx),
      qvy: quantizeVel(this.char.vy),
      qvz: quantizeVel(this.char.vz),
      qYaw: quantizeYaw(this.char.yaw),
      qPitch: quantizePitch(this.char.pitch),
      health: 100,
      stateFlags: this.char.flags,
      weaponSlot: M1_WEAPON.id,
      ammoMag: this.weapon.ammoMag,
      ammoReserve: this.weapon.ammoReserve,
      fireCreditQ8: this.weapon.fireCreditQ8,
      shotIndex: this.weapon.shotIndex,
      shotSeq: this.weapon.shotSeq,
      devFlags: 0,
    healthPacks: 0,
    healTicks: 0,
    };
  }
}

function cmd(buttons: number, over: Partial<WireCommand> = {}): WireCommand {
  return {
    buttons,
    qMoveX: quantizeMoveAxis(0),
    qMoveY: quantizeMoveAxis(0),
    qYaw: quantizeYaw(0),
    qPitch: quantizePitch(0),
    subtick: 0,
    ...over,
  };
}

interface Rig {
  prediction: Prediction;
  server: AuthoritativeSim;
  predicted: { shot: FiredShot; tick: number }[];
}

function rig(): Rig {
  const predicted: { shot: FiredShot; tick: number }[] = [];
  const prediction = new Prediction(GREYBOX_M0_WORLD, (shot, tick) => {
    predicted.push({ shot: { ...shot }, tick });
  });
  prediction.reset(SPAWN.x, SPAWN.y, SPAWN.z, SPAWN.yaw);
  prediction.equip(M1_WEAPON, SEED);
  return { prediction, server: new AuthoritativeSim(), predicted };
}

describe("the client predicts the same rounds the server authorises", () => {
  test("a held burst matches shot for shot, with no server lag", () => {
    const r = rig();
    const fire = 1 << BUTTON.Fire;

    for (let tick = 1; tick <= 60; tick++) {
      const c = cmd(fire);
      r.prediction.predict(tick, c);
      r.server.apply(tick, c);
      r.prediction.reconcile(r.server.block(), tick);
    }

    expect(r.predicted.length).toBe(r.server.fired.length);
    // Rate-derived: the claim is "a held burst is many rounds and every one
    // agrees", not "a held burst is sixteen rounds".
    expect(r.predicted.length).toBeGreaterThanOrEqual(
      Math.floor(60 / ((30 * 60) / M1_WEAPON.rpm)),
    );
    for (let i = 0; i < r.predicted.length; i++) {
      const p = r.predicted[i]!.shot;
      const s = r.server.fired[i]!;
      expect(p.shotIndex).toBe(s.shotIndex);
      // Bit-identical, not merely close. The whole point of shared/sim.
      expect(p.dirX).toBe(s.dirX);
      expect(p.dirY).toBe(s.dirY);
      expect(p.dirZ).toBe(s.dirZ);
      expect(p.subtick).toBe(s.subtick);
    }
    expect(r.prediction.weapon.ammoMag).toBe(r.server.weapon.ammoMag);
    expect(r.prediction.stats.corrections).toBe(0);
  });

  test("a burst spanning 6 ticks of latency still agrees", () => {
    // The real case: the client is ~6 ticks ahead, so every reconciliation
    // replays a handful of commands that already fired rounds. Replaying them
    // must not fire them AGAIN, and must not lose them either.
    const r = rig();
    const fire = 1 << BUTTON.Fire;
    const LAG = 6;
    const inFlight: { tick: number; c: WireCommand }[] = [];

    for (let tick = 1; tick <= 90; tick++) {
      const c = cmd(fire);
      r.prediction.predict(tick, c);
      inFlight.push({ tick, c });

      if (inFlight.length > LAG) {
        const old = inFlight.shift()!;
        r.server.apply(old.tick, old.c);
        r.prediction.reconcile(r.server.block(), old.tick);
      }
    }

    // Every round the server authorised was predicted, in the same order.
    // Rate-derived, for the same reason as the burst above.
    expect(r.server.fired.length).toBeGreaterThanOrEqual(
      Math.floor(90 / ((30 * 60) / M1_WEAPON.rpm)),
    );
    for (let i = 0; i < r.server.fired.length; i++) {
      expect(r.predicted[i]!.shot.shotIndex).toBe(r.server.fired[i]!.shotIndex);
      expect(r.predicted[i]!.shot.dirX).toBe(r.server.fired[i]!.dirX);
      expect(r.predicted[i]!.shot.dirZ).toBe(r.server.fired[i]!.dirZ);
    }
    // No round was fired twice by the replay.
    expect(r.predicted.length).toBe(r.server.fired.length + countUnacked(r, LAG));
  });

  test("a magazine runs out at the same round on both sides", () => {
    const r = rig();
    const fire = 1 << BUTTON.Fire;
    for (let tick = 1; tick <= 200; tick++) {
      const c = cmd(fire);
      r.prediction.predict(tick, c);
      r.server.apply(tick, c);
      r.prediction.reconcile(r.server.block(), tick);
    }
    // Auto-reload on dry fire means both sides end up mid-cycle; what matters
    // is that they are in the SAME place.
    expect(r.prediction.weapon.ammoMag).toBe(r.server.weapon.ammoMag);
    expect(r.prediction.weapon.ammoReserve).toBe(r.server.weapon.ammoReserve);
  });

  test("a reload completes on the same tick on both sides", () => {
    const r = rig();
    for (let tick = 1; tick <= 10; tick++) {
      const c = cmd(1 << BUTTON.Fire);
      r.prediction.predict(tick, c);
      r.server.apply(tick, c);
      r.prediction.reconcile(r.server.block(), tick);
    }
    const spent = M1_WEAPON.magazine - r.server.weapon.ammoMag;
    expect(spent).toBeGreaterThan(0);

    for (let tick = 11; tick <= 11 + M1_WEAPON.reloadTacticalTicks + 5; tick++) {
      const c = cmd(tick === 11 ? 1 << BUTTON.Reload : 0);
      r.prediction.predict(tick, c);
      r.server.apply(tick, c);
      r.prediction.reconcile(r.server.block(), tick);
    }

    expect(r.server.weapon.ammoMag).toBe(M1_WEAPON.magazine);
    expect(r.prediction.weapon.ammoMag).toBe(M1_WEAPON.magazine);
    expect(r.prediction.weapon.reloadEndTick).toBe(r.server.weapon.reloadEndTick);
  });

  test("the client adopts the server's ammo when the two disagree", () => {
    // The one part of weapon state that can legitimately diverge: the server
    // never received a command the client predicted a shot from. Without
    // adopting, the two magazines disagree for the rest of the raid.
    const r = rig();
    r.prediction.predict(1, cmd(1 << BUTTON.Fire));
    expect(r.prediction.weapon.ammoMag).toBe(M1_WEAPON.magazine - 1);

    // Server says: still full, and it processed tick 1.
    const block = r.server.block();
    block.ammoMag = M1_WEAPON.magazine;
    r.prediction.reconcile(block, 1);
    expect(r.prediction.weapon.ammoMag).toBe(M1_WEAPON.magazine);
  });

  test("firing while moving matches, because the cone reads velocity", () => {
    // `currentCone` widens with speed, and speed comes from the character step.
    // If the weapon were stepped before movement on one side and after on the
    // other, this is where it would show.
    const r = rig();
    const buttons = (1 << BUTTON.Fire) | 0;
    for (let tick = 1; tick <= 60; tick++) {
      const c = cmd(buttons, { qMoveY: quantizeMoveAxis(1) });
      r.prediction.predict(tick, c);
      r.server.apply(tick, c);
      r.prediction.reconcile(r.server.block(), tick);
    }
    expect(r.predicted.length).toBe(r.server.fired.length);
    for (let i = 0; i < r.predicted.length; i++) {
      expect(r.predicted[i]!.shot.dirX).toBe(r.server.fired[i]!.dirX);
      expect(r.predicted[i]!.shot.dirY).toBe(r.server.fired[i]!.dirY);
    }
    expect(r.prediction.weapon.bloom).toBeCloseTo(r.server.weapon.bloom, 12);
    expect(r.prediction.stats.corrections).toBe(0);
  });
});

/** Rounds predicted from commands the server has not consumed yet. */
function countUnacked(r: Rig, lag: number): number {
  let n = 0;
  for (const p of r.predicted) {
    if (p.tick > r.server.lastProcessedTick) n++;
  }
  void lag;
  return n;
}
