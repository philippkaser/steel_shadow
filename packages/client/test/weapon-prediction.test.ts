/**
 * Predicted firing against authoritative firing.
 *
 * The claim `shared/sim/weapons.ts` makes is that there is exactly one weapon
 * implementation and both sides run it, so a burst that spans a reconciliation
 * comes out with the same ammo count, the same spray index and the same bullet
 * directions. This is that claim, executed.
 *
 * The server here is deliberately the same shape as `Room.tick`'s inner loop —
 * read state, step character, step loadout, write state — rather than a
 * simplified stand-in, because the thing most likely to break is the ORDER of
 * those calls, not the calls themselves.
 *
 * ── Why every test runs against every weapon ─────────────────────────────────
 *
 * With one weapon, "the client and the server agree" was one property. With
 * five it is five, and the four new ones are exactly where the risk moved: a
 * burst carries a commitment across ticks, a beam carries a charge and a
 * commitment, and both are new state that a replay has to reproduce. A suite
 * that only exercised the automatic weapon would be green while the pulse
 * rifle fired four rounds on the client and three on the server.
 *
 * So the agreement tests are parameterised over `ALL_WEAPONS` and read their
 * expectations off the config. Nothing here names a number a weapon owns.
 */

import { describe, expect, test } from "bun:test";
import {
  ALL_WEAPONS,
  BUTTON,
  FireMode,
  GREYBOX_M0_WORLD,
  SLOT_COUNT,
  WEAPON_PHASE,
  activeWeapon,
  applyLoadoutFlags,
  createCharacterState,
  createFiredShot,
  createLoadoutState,
  createLoadoutStepResult,
  DEFAULT_LOADOUT,
  equipLoadout,
  dequantizeMoveAxis,
  dequantizePitch,
  dequantizeYaw,
  eyeHeight,
  quantizeMoveAxis,
  quantizePitch,
  quantizeYaw,
  stepCharacter,
  stepLoadout,
  weaponByKey,
  type CharacterState,
  type Command,
  type FiredShot,
  type LoadoutState,
  type LocalBlock,
  type WeaponConfig,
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

const PRIMARY = weaponByKey(DEFAULT_LOADOUT[0]);
const SECONDARY = weaponByKey(DEFAULT_LOADOUT[1]);

/** The server's half: one player, one loadout, the same order Room.tick uses. */
class AuthoritativeSim {
  readonly char: CharacterState = createCharacterState(SPAWN.x, SPAWN.y, SPAWN.z);
  readonly loadout: LoadoutState = createLoadoutState();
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
  private readonly result = createLoadoutStepResult();

  readonly fired: FiredShot[] = [];

  constructor(readonly configs: readonly (WeaponConfig | null)[]) {
    this.char.yaw = SPAWN.yaw;
    // Through `equipLoadout`, not by assigning the fields — that is the whole
    // point of §17.1. A test that builds weapon state by hand is a second equip
    // path, and the first time there were two of those they disagreed about one
    // integer and put every firing player in a permanent correction loop.
    equipLoadout(this.loadout, configs, SEED);
  }

  get weapon() {
    return activeWeapon(this.loadout);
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
    stepLoadout(
      this.loadout,
      this.cmd,
      this.char,
      eyeHeight(this.char.flags),
      tick,
      this.shots,
      this.result,
    );
    applyLoadoutFlags(this.char, this.loadout, tick);
    for (let i = 0; i < this.result.shotCount; i++) this.fired.push({ ...this.shots[i]! });
    this.lastProcessedTick = tick;
  }

  /** The local block the server would send after this tick. */
  block(): LocalBlock {
    const l = this.loadout;
    const w = activeWeapon(l);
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
      activeSlot: l.activeSlot,
      slotConfigIds: [l.slots[0]!.configId, l.slots[1]!.configId],
      slotAmmoMag: [l.slots[0]!.ammoMag, l.slots[1]!.ammoMag],
      slotAmmoReserve: [l.slots[0]!.ammoReserve, l.slots[1]!.ammoReserve],
      raiseTicks: l.raiseTicks,
      fireCreditQ8: w.fireCreditQ8,
      shotIndex: w.shotIndex,
      shotSeq: w.shotSeq,
      weaponPhase:
        (w.burstRemaining & WEAPON_PHASE.BurstMask) | (w.beamActive ? WEAPON_PHASE.BeamActive : 0),
      charge: w.charge,
      devFlags: 0,
      throwSelected: 0,
      throwCounts: [0, 0, 0, 0],
      cookTicks: 0,
      healthPacks: 0,
      healTicks: 0,
      channelKind: 0,
      channelTarget: 0,
      channelTicks: 0,
      cores: 0,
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
  /** Next tick `run` will simulate. Rigs start at 2 — see `rig`. */
  next: number;
}

/**
 * A client and a server holding the same pair of weapons.
 *
 * The client is NOT handed the loadout: it learns it from the first local
 * block, exactly as `GameClient` does. That is the real path, and it is also
 * the one that would silently break if `syncLoadout` stopped firing.
 */
function rig(primary: WeaponConfig = PRIMARY, secondary: WeaponConfig | null = SECONDARY): Rig {
  const predicted: { shot: FiredShot; tick: number }[] = [];
  const prediction = new Prediction(GREYBOX_M0_WORLD, (shot, tick) => {
    predicted.push({ shot: { ...shot }, tick });
  });
  prediction.reset(SPAWN.x, SPAWN.y, SPAWN.z, SPAWN.yaw);
  prediction.weaponSeed = SEED;
  const r: Rig = {
    prediction,
    server: new AuthoritativeSim([primary, secondary]),
    predicted,
    next: 1,
  };
  // One idle tick before anything is asked of the weapon, because that is what
  // actually happens: the client is welcomed, the first snapshot arrives, and
  // only then does the player pull a trigger. A rig that fired on tick 1 would
  // be testing the cold-start case in every test rather than the one test that
  // is about it — see "a client cannot predict before it has been told what it
  // is holding".
  run(r, 1, () => 0);
  return r;
}

/**
 * Run `ticks` of the given buttons with zero latency, reconciling each tick.
 * `buttonsFor` is passed a 1-based offset within THIS run, not the rig's tick.
 */
function run(r: Rig, ticks: number, buttonsFor: (tick: number) => number): void {
  for (let i = 1; i <= ticks; i++) {
    const tick = r.next++;
    const c = cmd(buttonsFor(i));
    r.prediction.predict(tick, c);
    r.server.apply(tick, c);
    r.prediction.reconcile(r.server.block(), tick);
  }
}

/**
 * Ticks of held trigger that should produce at least one round from `cfg`.
 *
 * Derived, because the five weapons span 0.05 s per round (the SMG) to a
 * 0.73 s wind-up before the first sample (the railgun), and a single literal
 * that covered both would be a literal that tested neither.
 */
function ticksToFirstRound(cfg: WeaponConfig): number {
  const interval = cfg.fireIntervalQ8 / 256;
  if (cfg.fireMode === FireMode.Beam) return cfg.beam.chargeTicks + 2;
  return Math.ceil(interval) + 2;
}

describe("the client predicts the same rounds the server authorises", () => {
  for (const cfg of ALL_WEAPONS) {
    describe(cfg.key, () => {
      test("a held trigger matches shot for shot, with no server lag", () => {
        const r = rig(cfg.slotKind === 0 ? cfg : PRIMARY, cfg.slotKind === 1 ? cfg : SECONDARY);
        // Aim the loadout at the weapon under test.
        const slot = cfg.slotKind;
        const fire = 1 << BUTTON.Fire;
        const select = 1 << (slot === 0 ? BUTTON.Slot1 : BUTTON.Slot2);
        // Select on tick 1, then hold. Long enough for the slowest weapon here
        // to charge, discharge and run its magazine dry.
        run(r, 200, (t) => (t === 1 ? select : fire));

        expect(r.predicted.length).toBe(r.server.fired.length);
        expect(r.predicted.length).toBeGreaterThan(0);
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
        const clientW = activeWeapon(r.prediction.loadout);
        expect(clientW.ammoMag).toBe(r.server.weapon.ammoMag);
        expect(clientW.ammoReserve).toBe(r.server.weapon.ammoReserve);
        expect(clientW.burstRemaining).toBe(r.server.weapon.burstRemaining);
        expect(clientW.charge).toBe(r.server.weapon.charge);
        expect(clientW.beamActive).toBe(r.server.weapon.beamActive);
        expect(r.prediction.stats.corrections).toBe(0);
      });

      test("a trigger held across 6 ticks of latency still agrees", () => {
        // The real case: the client is ~6 ticks ahead, so every reconciliation
        // replays a handful of commands that already fired rounds. Replaying
        // them must not fire them AGAIN, and must not lose them either.
        const r = rig(cfg.slotKind === 0 ? cfg : PRIMARY, cfg.slotKind === 1 ? cfg : SECONDARY);
        const fire = 1 << BUTTON.Fire;
        const select = 1 << (cfg.slotKind === 0 ? BUTTON.Slot1 : BUTTON.Slot2);
        const LAG = 6;
        const inFlight: { tick: number; c: WireCommand }[] = [];

        for (let i = 1; i <= 200; i++) {
          const tick = r.next++;
          const c = cmd(i === 1 ? select : fire);
          r.prediction.predict(tick, c);
          inFlight.push({ tick, c });
          if (inFlight.length > LAG) {
            const old = inFlight.shift()!;
            r.server.apply(old.tick, old.c);
            r.prediction.reconcile(r.server.block(), old.tick);
          }
        }

        expect(r.server.fired.length).toBeGreaterThan(0);
        for (let i = 0; i < r.server.fired.length; i++) {
          expect(r.predicted[i]!.shot.shotIndex).toBe(r.server.fired[i]!.shotIndex);
          expect(r.predicted[i]!.shot.dirX).toBe(r.server.fired[i]!.dirX);
          expect(r.predicted[i]!.shot.dirZ).toBe(r.server.fired[i]!.dirZ);
        }
        // No round was fired twice by the replay: everything beyond what the
        // server has consumed is a prediction of a command still in flight.
        expect(r.predicted.length).toBe(r.server.fired.length + countUnacked(r));
      });
    });
  }

  test("a client cannot predict before it has been told what it is holding", () => {
    // Nothing tells the client what it is holding until a snapshot arrives, and
    // that is deliberate: a loadout can change mid-raid and a handshake cannot
    // say so. The honest consequence is that a trigger pulled on the very first
    // tick of a life is not predicted — it is authorised by the server and
    // arrives with the first ack.
    //
    // What must NOT happen is that the two stay out of step afterwards. This is
    // the test that says the cost is exactly one tick.
    const predicted: { shot: FiredShot; tick: number }[] = [];
    const prediction = new Prediction(GREYBOX_M0_WORLD, (shot, tick) => {
      predicted.push({ shot: { ...shot }, tick });
    });
    prediction.reset(SPAWN.x, SPAWN.y, SPAWN.z, SPAWN.yaw);
    prediction.weaponSeed = SEED;
    const server = new AuthoritativeSim([PRIMARY, SECONDARY]);
    expect(prediction.weaponConfig).toBeNull();

    const fire = cmd(1 << BUTTON.Fire);
    prediction.predict(1, fire);
    expect(predicted.length).toBe(0);
    server.apply(1, fire);
    prediction.reconcile(server.block(), 1);

    // Equipped, and already in step: the ammo the server spent is the ammo the
    // client now believes it has.
    expect(prediction.weaponConfig?.key).toBe(PRIMARY.key);
    for (let i = 0; i < SLOT_COUNT; i++) {
      expect(prediction.loadout.slots[i]!.configId).toBe(server.loadout.slots[i]!.configId);
    }
    expect(activeWeapon(prediction.loadout).ammoMag).toBe(server.weapon.ammoMag);

    // And from here on every round agrees.
    for (let tick = 2; tick <= 40; tick++) {
      prediction.predict(tick, fire);
      server.apply(tick, fire);
      prediction.reconcile(server.block(), tick);
    }
    expect(predicted.length).toBe(server.fired.length - 1);
    expect(activeWeapon(prediction.loadout).ammoMag).toBe(server.weapon.ammoMag);
  });

  test("a magazine runs out at the same round on both sides", () => {
    const r = rig();
    run(r, 300, () => 1 << BUTTON.Fire);
    // Auto-reload on dry fire means both sides end up mid-cycle; what matters
    // is that they are in the SAME place.
    const clientW = activeWeapon(r.prediction.loadout);
    expect(clientW.ammoMag).toBe(r.server.weapon.ammoMag);
    expect(clientW.ammoReserve).toBe(r.server.weapon.ammoReserve);
  });

  test("a reload completes on the same tick on both sides", () => {
    const r = rig();
    run(r, 10, () => 1 << BUTTON.Fire);
    const spent = PRIMARY.magazine - r.server.weapon.ammoMag;
    expect(spent).toBeGreaterThan(0);

    run(r, PRIMARY.reloadTacticalTicks + 6, (i) => (i === 1 ? 1 << BUTTON.Reload : 0));

    expect(r.server.weapon.ammoMag).toBe(PRIMARY.magazine);
    const clientW = activeWeapon(r.prediction.loadout);
    expect(clientW.ammoMag).toBe(PRIMARY.magazine);
    expect(clientW.reloadEndTick).toBe(r.server.weapon.reloadEndTick);
  });

  test("the client adopts the server's ammo when the two disagree", () => {
    // The one part of weapon state that can legitimately diverge: the server
    // never received a command the client predicted a shot from. Without
    // adopting, the two magazines disagree for the rest of the raid.
    const r = rig();
    const tick = r.next++;
    r.prediction.predict(tick, cmd(1 << BUTTON.Fire));
    expect(activeWeapon(r.prediction.loadout).ammoMag).toBe(PRIMARY.magazine - 1);

    // Server says: still full, and it processed that tick.
    r.server.apply(tick, cmd(0));
    const block = r.server.block();
    block.slotAmmoMag[0] = PRIMARY.magazine;
    r.prediction.reconcile(block, tick);
    expect(activeWeapon(r.prediction.loadout).ammoMag).toBe(PRIMARY.magazine);
  });

  test("firing while moving matches, because the cone reads velocity", () => {
    // `currentCone` widens with speed, and speed comes from the character step.
    // If the weapon were stepped before movement on one side and after on the
    // other, this is where it would show.
    const r = rig();
    for (let i = 1; i <= 60; i++) {
      const tick = r.next++;
      const c = cmd(1 << BUTTON.Fire, { qMoveY: quantizeMoveAxis(1) });
      r.prediction.predict(tick, c);
      r.server.apply(tick, c);
      r.prediction.reconcile(r.server.block(), tick);
    }
    expect(r.predicted.length).toBe(r.server.fired.length);
    for (let i = 0; i < r.predicted.length; i++) {
      expect(r.predicted[i]!.shot.dirX).toBe(r.server.fired[i]!.dirX);
      expect(r.predicted[i]!.shot.dirY).toBe(r.server.fired[i]!.dirY);
    }
    expect(activeWeapon(r.prediction.loadout).bloom).toBeCloseTo(r.server.weapon.bloom, 12);
    expect(r.prediction.stats.corrections).toBe(0);
  });
});

/**
 * The swap, which is the whole of the new mechanic and the whole of the new
 * risk: it is an EDGE, and an edge that lands on a different tick on the two
 * sides puts a different gun in the player's hands than the one the server is
 * resolving rounds with.
 */
describe("swapping is predicted, and both sides land on the same tick", () => {
  test("a swap costs no correction and puts the same weapon up", () => {
    const r = rig();
    run(r, 6, () => 0);
    run(r, 40, (t) => (t === 1 ? 1 << BUTTON.Swap : 0));

    expect(r.prediction.loadout.activeSlot).toBe(r.server.loadout.activeSlot);
    expect(r.prediction.loadout.activeSlot).toBe(1);
    expect(r.prediction.weaponConfig?.key).toBe(SECONDARY.key);
    expect(r.prediction.stats.corrections).toBe(0);
  });

  test("holding the swap key does not ping-pong between slots", () => {
    // The swap is edge-triggered on the LOADOUT's own button history rather
    // than the weapon's, because stowing clears the weapon's. Held down, this
    // would otherwise swap every tick and nothing would ever finish raising.
    const r = rig();
    run(r, 60, () => 1 << BUTTON.Swap);
    expect(r.prediction.loadout.activeSlot).toBe(1);
    expect(r.server.loadout.activeSlot).toBe(1);
  });

  test("the weapon cannot fire while it is coming up", () => {
    const r = rig();
    run(r, 4, () => 0);
    const before = r.server.fired.length;
    // Swap and hold the trigger. Nothing may come out until the raise is done.
    for (let tick = 5; tick <= 5 + SECONDARY.raiseTicks - 1; tick++) {
      const c = cmd((tick === 5 ? 1 << BUTTON.Swap : 0) | (1 << BUTTON.Fire));
      r.prediction.predict(tick, c);
      r.server.apply(tick, c);
      r.prediction.reconcile(r.server.block(), tick);
    }
    expect(r.server.fired.length).toBe(before);
    expect(r.predicted.length).toBe(before);
  });

  test("stowing abandons a reload rather than banking it", () => {
    // A reload that survived a swap would make the swap a free cancel: start
    // one, switch away, switch back with it still running. That is a rule
    // nobody can see, so the reload is simply abandoned.
    const r = rig();
    run(r, 10, () => 1 << BUTTON.Fire);
    run(r, 1, () => 1 << BUTTON.Reload);
    expect(activeWeapon(r.prediction.loadout).reloadEndTick).toBeGreaterThan(0);

    run(r, 2, (t) => (t === 1 ? 1 << BUTTON.Swap : 0));
    expect(r.prediction.loadout.slots[0]!.reloadEndTick).toBe(0);
    expect(r.server.loadout.slots[0]!.reloadEndTick).toBe(0);
    // And the magazine did NOT refill — an abandoned reload gives nothing back.
    expect(r.prediction.loadout.slots[0]!.ammoMag).toBeLessThan(PRIMARY.magazine);
  });
});

/**
 * The two new fire modes, tested for the thing that makes each one what it is.
 *
 * Not for their numbers — those are data and live in the JSON — but for the
 * BEHAVIOUR, which is code and is the one thing architecture §8 allows a new
 * weapon to add.
 */
describe("burst commits, beam charges and commits", () => {
  const burstCfg = ALL_WEAPONS.find((w) => w.fireMode === FireMode.Burst)!;
  const beamCfg = ALL_WEAPONS.find((w) => w.fireMode === FireMode.Beam)!;

  test("a burst finishes even if the trigger is released after one tick", () => {
    const r = rig(burstCfg);
    // One tick of trigger, then nothing. The whole burst must still come out.
    run(r, 30, (t) => (t === 2 ? 1 << BUTTON.Fire : 0));
    expect(r.server.fired.length).toBe(burstCfg.burst.count);
    expect(r.predicted.length).toBe(burstCfg.burst.count);
  });

  test("a burst weapon cannot fire faster than its cooldown allows", () => {
    const r = rig(burstCfg);
    // Mash the trigger for two seconds: alternate pressed/released so every
    // odd tick is a fresh edge. The cooldown, not the finger, sets the cadence.
    run(r, 60, (t) => (t % 2 === 0 ? 1 << BUTTON.Fire : 0));
    const perBurst = burstCfg.burst.count;
    const burstSpanTicks =
      ((perBurst - 1) * burstCfg.fireIntervalQ8) / 256 + burstCfg.burst.cooldownTicks;
    const maxBursts = Math.ceil(60 / burstSpanTicks) + 1;
    expect(r.server.fired.length).toBeLessThanOrEqual(maxBursts * perBurst);
    expect(r.server.fired.length).toBeGreaterThanOrEqual(perBurst);
  });

  test("the beam fires nothing until it is charged, then one sample a tick", () => {
    const r = rig(beamCfg);
    const charge = beamCfg.beam.chargeTicks;
    // Just short of charged: nothing at all has come out.
    const r1 = rig(beamCfg);
    run(r1, charge - 1, () => 1 << BUTTON.Fire);
    expect(r1.server.fired.length).toBe(0);
    expect(activeWeapon(r1.prediction.loadout).charge).toBeGreaterThan(0);

    // Held past the wind-up: exactly one sample per tick from then on.
    run(r, charge + 10, () => 1 << BUTTON.Fire);
    expect(r.server.fired.length).toBe(11);
    expect(r.predicted.length).toBe(11);
  });

  test("releasing the trigger mid-charge loses the charge", () => {
    const r = rig(beamCfg);
    run(r, beamCfg.beam.chargeTicks - 2, () => 1 << BUTTON.Fire);
    const peak = activeWeapon(r.prediction.loadout).charge;
    expect(peak).toBeGreaterThan(0);
    // Long enough for the discharge rate to drain it completely.
    const drainTicks = Math.ceil(peak / beamCfg.beam.dischargePerTick) + 1;
    run(r, drainTicks, () => 0);
    expect(activeWeapon(r.prediction.loadout).charge).toBe(0);
    expect(r.server.weapon.charge).toBe(0);
    expect(r.server.fired.length).toBe(0);
  });

  test("a live beam runs to the end of the amp with the trigger released", () => {
    const r = rig(beamCfg);
    const charge = beamCfg.beam.chargeTicks;
    // Charge fully, then let go on the very tick it catches.
    const samples = Math.ceil(beamCfg.magazine / beamCfg.beam.drainPerTick);
    run(r, charge + samples + 5, (t) => (t <= charge ? 1 << BUTTON.Fire : 0));
    expect(r.server.fired.length).toBe(samples);
    expect(r.server.weapon.ammoMag).toBe(0);
    expect(r.server.weapon.beamActive).toBe(false);
    // And it vents afterwards: the price of the commitment.
    expect(r.server.weapon.ventEndTick).toBeGreaterThan(0);
    expect(activeWeapon(r.prediction.loadout).ventEndTick).toBe(r.server.weapon.ventEndTick);
  });

  test("a live beam cannot be stowed", () => {
    const r = rig(beamCfg);
    const charge = beamCfg.beam.chargeTicks;
    run(r, charge + 2, () => 1 << BUTTON.Fire);
    expect(r.server.weapon.beamActive).toBe(true);
    run(r, 3, (t) => (t === 1 ? 1 << BUTTON.Swap : 0));
    expect(r.server.loadout.activeSlot).toBe(0);
    expect(r.prediction.loadout.activeSlot).toBe(0);
  });

  test("the beam has no cone at all — that is what the wind-up buys", () => {
    // Every sample goes down exactly the commanded line. A death ray that
    // sprayed would be a very slow machine gun.
    const r = rig(beamCfg);
    run(r, beamCfg.beam.chargeTicks + 6, () => 1 << BUTTON.Fire);
    expect(r.server.fired.length).toBeGreaterThan(1);
    const first = r.server.fired[0]!;
    for (const s of r.server.fired) {
      expect(s.dirX).toBe(first.dirX);
      expect(s.dirY).toBe(first.dirY);
      expect(s.dirZ).toBe(first.dirZ);
    }
  });

  test("every weapon needs at least one tick of trigger to produce a round", () => {
    // A guard against a fire mode that fires on the tick it is selected, which
    // is what a mishandled edge looks like.
    for (const cfg of ALL_WEAPONS) {
      const r = rig(cfg.slotKind === 0 ? cfg : PRIMARY, cfg.slotKind === 1 ? cfg : SECONDARY);
      run(r, 1, () => 1 << (cfg.slotKind === 0 ? BUTTON.Slot1 : BUTTON.Slot2));
      expect(r.server.fired.length).toBe(0);
      // …and it does produce one eventually, so the check above is not vacuous.
      run(r, ticksToFirstRound(cfg), () => 1 << BUTTON.Fire);
      expect(r.server.fired.length).toBeGreaterThan(0);
    }
  });
});

/** Rounds predicted from commands the server has not consumed yet. */
function countUnacked(r: Rig): number {
  let n = 0;
  for (const p of r.predicted) {
    if (p.tick > r.server.lastProcessedTick) n++;
  }
  return n;
}
