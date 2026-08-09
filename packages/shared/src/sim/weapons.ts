/**
 * The deterministic weapon step: fire timing, ammo, reload, spray and cone.
 *
 * THIS IS THE ONLY IMPLEMENTATION, for the same reason `movement.ts` is: the
 * client calls it to predict the shot it just took, the server calls it to
 * decide whether that shot happened. A second implementation would diverge on
 * the tick a magazine runs out and the divergence would be blamed on the
 * network.
 *
 * ── Where recoil lives, and why it is not here ────────────────────────────────
 *
 * Recoil is split, and the split is the load-bearing design decision in this
 * file:
 *
 *  - The **spray pattern and the random cone** are applied to the BULLET, here,
 *    from state both sides derive from the command stream. The server is
 *    authoritative over where the round actually went, so a client that patches
 *    out its own spray gains nothing — its rounds still go where the pattern
 *    says.
 *  - The **camera kick** is a client-side view effect (`client/src/feel/`). It
 *    moves the player's actual look angles, and because a command carries
 *    absolute yaw and pitch, the kicked angles are what the server receives and
 *    honours. There is no server→client angle push, no unpredicted state, and
 *    no second definition of "where am I aiming".
 *
 * The honest cost of that split: a modified client can ignore its own camera
 * kick and hold a steadier crosshair, and the server cannot tell. It cannot
 * escape the spray pattern, which is the larger of the two effects, but this is
 * a real anti-cheat gap and it is a deliberate trade — the alternative is
 * server-pushed view angles, which are unpredictable by construction and would
 * put a correction on the camera every time the trigger is pulled.
 *
 * Determinism rules, same as movement.ts: integer arithmetic where the value
 * accumulates, `sim/trig.ts` instead of `Math.sin`, `hash32` instead of any
 * stateful RNG, and no wall-clock time.
 */

import { FireMode, reloadTicks, type WeaponConfig } from "../config/content.ts";
import { BUTTON, STATE, TICK_DT } from "./constants.ts";
import { aimDirection, type Dir3 } from "./hitscan.ts";
import type { CharacterState, Command } from "./movement.ts";
import { hash32 } from "./rng.ts";
import { dcos, dsin } from "./trig.ts";

/** Credit accrued per tick, in the same 1/256-tick units as `fireIntervalQ8`. */
const CREDIT_PER_TICK = 256;

/** Most shots one tick may produce. 1800 RPM is one per tick; this is headroom. */
const MAX_SHOTS_PER_TICK = 4;

/**
 * Weapon state for one entity.
 *
 * Everything here is derived from the command stream, so replaying commands
 * reproduces it exactly — which is what lets reconciliation replay a burst
 * without inventing or losing a round.
 */
export interface WeaponState {
  configId: number;
  ammoMag: number;
  ammoReserve: number;
  /** 1/256-tick units of accrued fire credit. */
  fireCreditQ8: number;
  /** Index into the spray pattern. Reset by a long enough pause. */
  shotIndex: number;
  /**
   * Rounds this weapon has fired, ever. Wraps at 65536. NEVER reset.
   *
   * The random cone is derived from this and not from `shotIndex`, and the
   * difference is the whole of a bug that read as "the gun does not shoot where
   * the crosshair is". `shotIndex` returns to 0 after every pause, so
   * `hash32(seed, shotIndex)` produced the SAME cone sequence for every burst
   * of the raid — the first round of every burst landed up to a full cone
   * off-centre, in the same direction, all match. That is not randomness, it is
   * a fixed per-player bias, and it is exactly the thing a player would call
   * broken aim.
   *
   * It has to be command-stream derived (so the two sides agree) and monotonic
   * (so it does not repeat), which is why it is a counter and not the tick —
   * the client's tick and the server's tick are different numbers.
   */
  shotSeq: number;
  lastFireTick: number;
  /** 0 when not reloading. */
  reloadEndTick: number;
  /**
   * 0 when not venting. The beam's cooldown after the amp runs dry.
   *
   * Separate from `reloadEndTick` and not merged into it, because the two do
   * different things when they expire: a reload moves ammunition, a vent moves
   * nothing. Sharing the field would have the amp refill itself for free every
   * time it burned out, which is the opposite of a cost.
   *
   * Predicted rather than replicated, exactly like `reloadEndTick`: both are
   * pure functions of the command stream, both are rewound and replayed by
   * reconciliation with the rest of the weapon.
   */
  ventEndTick: number;
  /** Accumulated random-cone bloom, radians. */
  bloom: number;
  /** Previous tick's buttons, for edge-triggered semi-auto and reload. */
  lastButtons: number;
  /**
   * Rounds still owed by a committed burst (`FireMode.Burst`).
   *
   * The burst is a COMMITMENT: the press buys `burst.count` rounds and the
   * trigger has no further say. That is what makes a burst rifle a burst rifle
   * — one you can cut short is a semi-auto with a worse trigger — and it is
   * also what makes it predictable, because the whole burst is decided on the
   * tick of the press and a replay reproduces it from `lastButtons` alone.
   */
  burstRemaining: number;
  /**
   * Ticks of accumulated charge (`FireMode.Beam`), 0..`beam.chargeTicks`.
   *
   * Whole ticks rather than 1/256ths, unlike fire credit, and the difference is
   * not an inconsistency: fire credit is quantising a RATE that has to come out
   * exact over thousands of rounds, and this is counting a wind-up the player
   * watches. A tick of granularity on a 22-tick wind-up is 4%, and it buys a
   * byte on the wire instead of two.
   */
  charge: number;
  /**
   * The beam is live and committed. Runs until the magazine is dry.
   *
   * Not a function of the trigger: releasing does nothing. When the magazine
   * runs out the beam stops and `ventEndTick` takes over.
   */
  beamActive: boolean;
  /**
   * Per-player, per-raid cone seed, issued by the server in S_WELCOME.
   *
   * The cone has to be reproducible on both sides — the client draws a tracer
   * along it and the server decides what it hit, and those must be the same
   * line. Deriving it from `hash32(seed, shotIndex)` costs nothing on the wire.
   * Seeding it per player per raid rather than globally is what stops the cone
   * from being a memorisable extension of the spray pattern.
   */
  seed: number;
}

export function createWeaponState(configId = 0, seed = 0): WeaponState {
  return {
    configId,
    ammoMag: 0,
    ammoReserve: 0,
    fireCreditQ8: 0,
    shotIndex: 0,
    shotSeq: 0,
    lastFireTick: -1000,
    reloadEndTick: 0,
    ventEndTick: 0,
    bloom: 0,
    lastButtons: 0,
    burstRemaining: 0,
    charge: 0,
    beamActive: false,
    seed,
  };
}

/**
 * Put a weapon in a player's hands. THE ONE IMPLEMENTATION.
 *
 * This exists because there were briefly two — the server built its state in
 * `Room.equipM1Weapon` and the client built its own in `Prediction.equip` — and
 * they disagreed about one field. The server started at zero fire credit and
 * the client started fully credited, so the client fired its first round three
 * ticks before the server did, the magazines diverged by one, and the
 * reconciliation that resolved the disagreement did it by MOVING THE PLAYER.
 * The result was a correction on nearly every snapshot, on a perfect link,
 * while standing still.
 *
 * That is the whole argument for "any gameplay rule implemented twice will
 * diverge", demonstrated on a single integer.
 *
 * A weapon is issued READY: `fireCreditQ8` starts at one full interval so the
 * first trigger pull fires immediately rather than after a wind-up nobody asked
 * for. `finishStep` maintains that invariant for the rest of its life.
 */
export function equipWeapon(s: WeaponState, cfg: WeaponConfig, seed: number): WeaponState {
  s.configId = cfg.id;
  s.seed = seed;
  s.ammoMag = cfg.magazine;
  s.ammoReserve = cfg.reserve;
  s.fireCreditQ8 = cfg.fireIntervalQ8;
  s.shotIndex = 0;
  s.shotSeq = 0;
  s.lastFireTick = -1000;
  s.reloadEndTick = 0;
  s.ventEndTick = 0;
  s.bloom = 0;
  s.lastButtons = 0;
  s.burstRemaining = 0;
  s.charge = 0;
  s.beamActive = false;
  return s;
}

/**
 * Put a weapon away.
 *
 * Everything the trigger was in the middle of is abandoned: a half-finished
 * reload, an unspent burst, a part-charged amp. A weapon that keeps its state
 * across a swap turns the swap into a free cancel — reload half a magazine,
 * switch away, switch back with the reload still running — and every one of
 * those is a rule the player has to be told rather than one they can feel.
 *
 * The exception is deliberate and lives in `canStow`: a LIVE beam cannot be
 * put away at all. Committing to the beam means committing to it.
 */
export function stowWeapon(s: WeaponState): WeaponState {
  s.reloadEndTick = 0;
  s.ventEndTick = 0;
  s.burstRemaining = 0;
  s.charge = 0;
  s.beamActive = false;
  s.bloom = 0;
  s.shotIndex = 0;
  // Not `lastButtons`: it is cleared, so that coming back to a weapon with the
  // trigger already held reads as a fresh press. Otherwise swapping to the
  // pulse rifle mid-hold would fire a burst nobody asked for.
  s.lastButtons = 0;
  return s;
}

/** Can this weapon be put away right now? See `stowWeapon`. */
export function canStow(s: WeaponState): boolean {
  return !s.beamActive;
}

export function copyWeaponState(src: WeaponState, dst: WeaponState): WeaponState {
  dst.configId = src.configId;
  dst.ammoMag = src.ammoMag;
  dst.ammoReserve = src.ammoReserve;
  dst.fireCreditQ8 = src.fireCreditQ8;
  dst.shotIndex = src.shotIndex;
  dst.shotSeq = src.shotSeq;
  dst.lastFireTick = src.lastFireTick;
  dst.reloadEndTick = src.reloadEndTick;
  dst.ventEndTick = src.ventEndTick;
  dst.bloom = src.bloom;
  dst.lastButtons = src.lastButtons;
  dst.burstRemaining = src.burstRemaining;
  dst.charge = src.charge;
  dst.beamActive = src.beamActive;
  dst.seed = src.seed;
  return dst;
}

/** One round leaving the barrel. Direction is a unit vector in world space. */
export interface FiredShot {
  shotIndex: number;
  originX: number;
  originY: number;
  originZ: number;
  dirX: number;
  dirY: number;
  dirZ: number;
  /** Where within the tick it happened, 0–255 mapping to 0–33.33 ms. */
  subtick: number;
}

export function createFiredShot(): FiredShot {
  return {
    shotIndex: 0,
    originX: 0,
    originY: 0,
    originZ: 0,
    dirX: 0,
    dirY: 0,
    dirZ: -1,
    subtick: 0,
  };
}

export const RELOAD_PHASE = { Start: 0, Finish: 1, Cancel: 2 } as const;

/** What one weapon step produced, beyond the mutated state. */
export interface WeaponStepResult {
  shotCount: number;
  /** `RELOAD_PHASE` value, or -1 if nothing happened. */
  reloadPhase: number;
  /** True on the tick the trigger was pulled with an empty magazine. */
  dryFire: boolean;
  /**
   * The beam caught this tick, and the beam died this tick.
   *
   * Edges rather than a level, because what the client does with them is
   * one-shot: a discharge crack, a light, a shove. The LEVEL is `beamActive`
   * on the state, which is what the continuous visual reads.
   */
  beamStarted: boolean;
  beamEnded: boolean;
  /** A burst was committed to this tick. One thump of audio, not three. */
  burstStarted: boolean;
}

const dirScratch: Dir3 = { x: 0, y: 0, z: -1 };

/** Reloading is weapon state; the replicated flag is derived, never stored twice. */
export function isReloading(s: WeaponState, tick: number): boolean {
  return s.reloadEndTick > tick;
}

/** Venting: the beam's post-burnout cooldown. Nothing can be done meanwhile. */
export function isVenting(s: WeaponState, tick: number): boolean {
  return s.ventEndTick > tick;
}

/**
 * The weapon is unavailable — reloading, venting, or still coming up.
 *
 * One predicate rather than three tests scattered around, because every caller
 * that cares wants the same answer ("can this thing do anything right now") and
 * three copies of that disjunction is three places for a new state to be
 * forgotten. `raiseTicks` belongs to the loadout rather than the weapon, so it
 * is passed in rather than read.
 */
export function isBusy(s: WeaponState, tick: number, raiseTicks = 0): boolean {
  return raiseTicks > 0 || isReloading(s, tick) || isVenting(s, tick);
}

/**
 * Fold the weapon's contribution into the replicated state flags.
 *
 * A venting amp and a raising weapon both set `Reloading`, and that is not a
 * shortcut. The flag's job is to tell every OTHER client "this player cannot
 * shoot back right now", which is exactly as true of all three; and the state
 * byte has no bits left (see `SERVER_OWNED_STATE`). The owning client, which
 * is the only one that needs to tell them apart, gets the timers in its local
 * block and does not consult this flag for the animation.
 */
export function applyWeaponFlags(
  char: CharacterState,
  s: WeaponState,
  tick: number,
  raiseTicks = 0,
): void {
  if (isBusy(s, tick, raiseTicks)) char.flags |= STATE.Reloading;
  else char.flags &= ~STATE.Reloading;
}

/**
 * Current random-cone half-angle, radians.
 *
 * Base cone (hip or ADS), plus accumulated bloom, plus a movement penalty, plus
 * a flat penalty for being airborne. Crouching scales the whole thing. Every
 * term is a config number so the feel lab can move it.
 */
export function currentCone(
  cfg: WeaponConfig,
  s: WeaponState,
  flags: number,
  speed: number,
): number {
  const ads = (flags & STATE.Ads) !== 0;
  let cone = (ads ? cfg.cone.adsBase : cfg.cone.hipBase) + s.bloom;
  cone += speed * cfg.cone.movePerMetrePerSec;
  if ((flags & STATE.Grounded) === 0) cone += cfg.cone.airborneAdd;
  if ((flags & STATE.Crouched) !== 0) cone *= cfg.cone.crouchMult;
  return cone;
}

/**
 * Spray offset for a shot, radians, as `[yaw, pitch]`.
 * Past the end of the pattern the last entry repeats — a 40-round burst from a
 * 30-entry pattern must not walk off the array.
 */
export function sprayOffset(cfg: WeaponConfig, shotIndex: number): readonly [number, number] {
  const n = cfg.spray.length;
  return cfg.spray[shotIndex < n ? shotIndex : n - 1]!;
}

/**
 * Random cone offset for a shot, radians, as `[yaw, pitch]`.
 *
 * Derived, not drawn: it has to come out identical on the client that predicts
 * the tracer and the server that resolves the hit, and passing it on the wire
 * would be four bytes per shot for something both sides can compute.
 *
 * Keyed on `shotSeq` — the MONOTONIC counter — and not on `shotIndex`. Keying
 * it on the spray index made the cone a fixed function of "which round of the
 * burst this is", so every burst in the raid drew the identical sequence and
 * the first round was always thrown the same way. See `WeaponState.shotSeq`.
 *
 * Two hashes: one for the radius, one for the angle. `sqrt` on the radius makes
 * it uniform by area, otherwise shots crowd the centre.
 */
export function coneOffset(
  seed: number,
  shotSeq: number,
  cone: number,
  out: [number, number],
): [number, number] {
  const h1 = hash32(seed, shotSeq, 0x51ed);
  const h2 = hash32(seed, shotSeq, 0x9e37);
  // Uniform by area: sqrt of a uniform radius, otherwise shots crowd the centre.
  const r = cone * Math.sqrt((h1 >>> 8) / 16777216);
  const theta = ((h2 >>> 8) / 16777216) * 6.283185307179586;
  // The cone feeds the authoritative ray, so it goes through the same
  // deterministic trig as everything else — `Math.cos` differs in the last ulp
  // between engines and the two sides would draw different lines.
  out[0] = r * dcos(theta);
  out[1] = r * dsin(theta);
  return out;
}

const coneScratch: [number, number] = [0, 0];

/**
 * Advance one weapon by one tick.
 *
 * `char` supplies the aim angles, the eye position and the state flags; it is
 * not mutated here — `applyWeaponFlags` does that, separately, so the caller
 * controls the order.
 */
export function stepWeapon(
  s: WeaponState,
  cmd: Command,
  cfg: WeaponConfig,
  char: CharacterState,
  eyeY: number,
  tick: number,
  out: FiredShot[],
  result: WeaponStepResult,
  raiseTicks = 0,
): WeaponStepResult {
  result.shotCount = 0;
  result.reloadPhase = -1;
  result.dryFire = false;
  result.beamStarted = false;
  result.beamEnded = false;
  result.burstStarted = false;

  // A dead player's trigger does nothing, on BOTH sides. Letting the client
  // predict shots the server refuses means the magazines disagree for the rest
  // of the raid, and every disagreement is another reconciliation.
  // `STATE.Downed` is replicated, so the client knows within one round trip.
  const downed = (char.flags & STATE.Downed) !== 0;
  const buttons = downed ? 0 : cmd.buttons;
  const prevButtons = s.lastButtons;
  s.lastButtons = buttons;

  // Dying mid-beam stops the beam. It is the one thing that can, and it has to
  // be: the beam ignores the trigger by design, so without this a corpse would
  // go on carving up the room until its amp ran out.
  if (downed && s.beamActive) {
    endBeam(s, cfg, tick, result);
  }

  // 1. Finish a reload that has come due. Ammo moves from reserve to magazine
  //    here and nowhere else.
  if (s.reloadEndTick !== 0 && tick >= s.reloadEndTick) {
    const want = cfg.magazine - s.ammoMag;
    const take = want < s.ammoReserve ? want : s.ammoReserve;
    s.ammoMag += take;
    s.ammoReserve -= take;
    s.reloadEndTick = 0;
    result.reloadPhase = RELOAD_PHASE.Finish;
  }
  // A vent that has come due just ends. It moves nothing — that is the point.
  if (s.ventEndTick !== 0 && tick >= s.ventEndTick) s.ventEndTick = 0;

  // 2. The spray pattern resets after a long enough pause. This is the entire
  //    reason burst discipline is a skill, so it is a config number.
  if (s.shotIndex !== 0 && tick - s.lastFireTick > cfg.sprayResetTicks) {
    s.shotIndex = 0;
  }

  const held = (buttons & (1 << BUTTON.Fire)) !== 0;
  const pressed = held && (prevButtons & (1 << BUTTON.Fire)) === 0;
  const beam = cfg.fireMode === FireMode.Beam;

  // A live beam outranks everything below: it cannot be reloaded out of, it
  // cannot be interrupted, and it does not consult the trigger again.
  if (!s.beamActive) {
    const reloadPressed =
      (buttons & (1 << BUTTON.Reload)) !== 0 && (prevButtons & (1 << BUTTON.Reload)) === 0;

    // 3. Reload requests. Edge-triggered, so holding R does not restart it every
    //    tick, and refused when there is nothing to gain.
    if (
      !isBusy(s, tick, raiseTicks) &&
      reloadPressed &&
      s.ammoMag < cfg.magazine &&
      s.ammoReserve > 0
    ) {
      s.reloadEndTick = tick + reloadTicks(cfg, s.ammoMag);
      // Reloading abandons a charge and an unspent burst, for the same reason
      // stowing does: a state that survives an unrelated action is a rule the
      // player has to be told rather than one they can feel.
      s.charge = 0;
      s.burstRemaining = 0;
      result.reloadPhase = RELOAD_PHASE.Start;
      // Fire credit is NOT reset: a reload interrupted by nothing still leaves the
      // weapon ready the instant it finishes, which is what players expect.
      return finishStep(s, cfg, tick, result);
    }

    if (isBusy(s, tick, raiseTicks)) {
      // A weapon that is unavailable also loses its charge — a wind-up you can
      // bank across a reload is a wind-up that only costs you once.
      if (s.charge > 0) s.charge = 0;
      s.burstRemaining = 0;
      return finishStep(s, cfg, tick, result);
    }
  }

  // 4. Fire. Each mode answers two questions and nothing else: does the weapon
  //    want to put rounds out this tick, and how many is it still owed. The
  //    loop below is shared, so a mode can never grow its own copy of the spray,
  //    the cone or the sub-tick stamp.
  let wantsFire = false;
  /** Rounds this mode will allow out this tick, before credit and ammo. */
  let allowance = MAX_SHOTS_PER_TICK;

  switch (cfg.fireMode) {
    case FireMode.Auto:
      wantsFire = held;
      break;

    case FireMode.Semi:
      wantsFire = pressed;
      allowance = 1;
      break;

    case FireMode.Burst: {
      // The press COMMITS to the whole burst; the trigger is not consulted
      // again until it is spent. `cooldownTicks` is measured from the last
      // round out, so the cadence is the same whether the burst was clean or
      // ran the magazine dry mid-way.
      if (
        s.burstRemaining === 0 &&
        pressed &&
        s.ammoMag > 0 &&
        tick - s.lastFireTick > cfg.burst.cooldownTicks
      ) {
        s.burstRemaining = cfg.burst.count;
        result.burstStarted = true;
      }
      wantsFire = s.burstRemaining > 0;
      allowance = s.burstRemaining;
      break;
    }

    case FireMode.Beam: {
      // The amp only winds up when there is something in the magazine to
      // discharge. Reloading, venting and raising are already handled — the
      // `isBusy` branch above returns before this switch and zeroes the charge
      // on the way past, which is the stronger behaviour and the right place
      // for it.
      //
      // An empty magazine was not handled anywhere, and it did not merely cost
      // nothing — it left the weapon lying. The charge climbed to
      // `chargeTicks`, clamped, and STAYED pegged for as long as the trigger
      // was down, so the orb sat at full brightness in front of the player's
      // face and the HUD showed a fully wound amp on a gun that could do
      // nothing at all. It was also the only dry trigger in the game that
      // neither clicked nor started a reload, because with `wantsFire` false
      // this branch never reached the empty-magazine path below.
      if (s.beamActive) {
        wantsFire = true;
        // Exactly one sample per tick. The beam is continuous, so "rate of
        // fire" is not a thing it has — `drainPerTick` is what decides how
        // long it lasts, and that is a far more honest knob for a death ray
        // than an rpm nobody could hear.
        allowance = 1;
      } else if (held && s.ammoMag > 0) {
        s.charge++;
        if (s.charge >= cfg.beam.chargeTicks) {
          s.charge = cfg.beam.chargeTicks;
          s.beamActive = true;
          result.beamStarted = true;
          wantsFire = true;
          allowance = 1;
        }
      } else {
        if (s.charge > 0) {
          // Releasing bleeds the charge away faster than holding built it, so
          // feathering the trigger buys nothing. This is the entire cost of the
          // weapon's accuracy: it has no cone at all, and it makes you announce
          // yourself for three quarters of a second first.
          s.charge -= cfg.beam.dischargePerTick;
          if (s.charge < 0) s.charge = 0;
        }
        // A dry amp with the trigger down is a dry trigger, and gets the click
        // and the auto-reload every other weapon gets. Nothing reaches here
        // while the weapon is busy, so the vent still swallows the press.
        if (held && s.ammoMag === 0) wantsFire = true;
      }
      break;
    }
  }

  const creditAtStart = s.fireCreditQ8;
  s.fireCreditQ8 += CREDIT_PER_TICK;

  if (wantsFire && s.ammoMag === 0) {
    result.dryFire = pressed;
    if (s.beamActive) endBeam(s, cfg, tick, result);
    // Empty and the trigger is down: start the reload rather than making the
    // player press R. Cheap, and every shooter does it.
    if (s.ammoReserve > 0 && pressed && !isVenting(s, tick)) {
      s.reloadEndTick = tick + reloadTicks(cfg, 0);
      result.reloadPhase = RELOAD_PHASE.Start;
    }
    return finishStep(s, cfg, tick, result);
  }

  if (!wantsFire) return finishStep(s, cfg, tick, result);

  const speed = Math.sqrt(char.vx * char.vx + char.vz * char.vz);
  if (allowance > MAX_SHOTS_PER_TICK) allowance = MAX_SHOTS_PER_TICK;

  let fired = 0;
  while (
    fired < allowance &&
    s.fireCreditQ8 >= cfg.fireIntervalQ8 &&
    s.ammoMag > 0 &&
    fired < out.length
  ) {
    const shot = out[fired]!;
    const shotIndex = s.shotIndex;

    const cone = currentCone(cfg, s, char.flags, speed);
    const [sprayYaw, sprayPitch] = sprayOffset(cfg, shotIndex);
    const [coneYaw, conePitch] = coneOffset(s.seed, s.shotSeq, cone, coneScratch);

    let pitch = cmd.pitch + sprayPitch + conePitch;
    if (pitch > 1.5707963267948966) pitch = 1.5707963267948966;
    else if (pitch < -1.5707963267948966) pitch = -1.5707963267948966;
    aimDirection(cmd.yaw + sprayYaw + coneYaw, pitch, dirScratch);

    shot.shotIndex = shotIndex;
    shot.originX = char.x;
    shot.originY = char.y + eyeY;
    shot.originZ = char.z;
    shot.dirX = dirScratch.x;
    shot.dirY = dirScratch.y;
    shot.dirZ = dirScratch.z;
    shot.subtick = subtickFor(creditAtStart, cfg.fireIntervalQ8, fired, cmd.subtick);

    // The beam eats the amp `drainPerTick` at a time and cannot go negative;
    // everything else spends exactly one round.
    if (beam) {
      s.ammoMag -= cfg.beam.drainPerTick;
      if (s.ammoMag < 0) s.ammoMag = 0;
    } else {
      s.ammoMag--;
    }
    if (s.burstRemaining > 0) s.burstRemaining--;
    s.shotIndex++;
    s.shotSeq = (s.shotSeq + 1) & 0xffff;
    s.lastFireTick = tick;
    s.fireCreditQ8 -= cfg.fireIntervalQ8;
    s.bloom += cfg.cone.bloomPerShot;
    if (s.bloom > cfg.cone.bloomMax) s.bloom = cfg.cone.bloomMax;

    fired++;
  }

  // The amp is dry: the beam stops here, and the weapon vents. Checked after
  // the loop rather than inside it so the last sample still goes out.
  if (s.beamActive && s.ammoMag === 0) endBeam(s, cfg, tick, result);

  result.shotCount = fired;
  return finishStep(s, cfg, tick, result);
}

/**
 * Stop a live beam and start the vent.
 *
 * One place, because there are three ways for a beam to end — the amp running
 * dry, the player dying, and the shot loop finding an empty magazine — and
 * three copies of "clear the flag, clear the charge, start the timer" is three
 * chances to forget one of the three.
 */
function endBeam(
  s: WeaponState,
  cfg: WeaponConfig,
  tick: number,
  result: WeaponStepResult,
): void {
  s.beamActive = false;
  s.charge = 0;
  if (cfg.beam.ventTicks > 0) s.ventEndTick = tick + cfg.beam.ventTicks;
  result.beamEnded = true;
}

/**
 * Where within the tick shot `n` happened, 0–255.
 *
 * Credit rises linearly from `creditAtStart` to `creditAtStart + 256` across the
 * tick, so shot n crosses its threshold at a knowable fraction. When the weapon
 * was already over-credited — the trigger was pulled after a pause — the
 * crossing is in the past, and the honest answer is the moment the player
 * actually clicked, which the command carries. `docs/architecture.md` §3: a
 * 33 ms quantisation is 8–13% of a kill, and this byte is what removes it.
 */
function subtickFor(
  creditAtStart: number,
  intervalQ8: number,
  n: number,
  cmdSubtick: number,
): number {
  const needed = (n + 1) * intervalQ8 - creditAtStart;
  if (needed <= 0) return cmdSubtick & 0xff;
  const frac = needed / CREDIT_PER_TICK;
  if (frac >= 1) return 255;
  return Math.round(frac * 255);
}

/**
 * Close the tick: cool the cone, and never bank more than one shot of credit.
 *
 * **Bloom decays only while the weapon is not firing**, and that is a
 * correction, not a preference. Decaying every tick puts the cooling rate in a
 * race against the heating rate, and at 680 RPM — 11.3 shots per second — the
 * config then has to satisfy `bloomPerShot × 11.3 > decayPerSec` or bloom never
 * accumulates at all. Both the original numbers and the first pass of the
 * retune failed that inequality by a small margin, so the whole bloom system
 * did nothing in either, silently, while reading as a tuned feature in the feel
 * lab. A gun does not cool down while you are holding the trigger.
 *
 * The credit clamp stops a weapon idle for two seconds firing its first four
 * rounds on consecutive ticks. During sustained fire the loop above has already
 * left credit below the interval, so it is a no-op exactly when it should be.
 */
function finishStep(
  s: WeaponState,
  cfg: WeaponConfig,
  tick: number,
  result: WeaponStepResult,
): WeaponStepResult {
  // "Not firing" is measured from the last round out of the barrel, not from
  // this tick's shot count. At 680 RPM a round leaves every 1.6 ticks, so
  // roughly a third of the ticks in a sustained burst produce nothing — gating
  // on shotCount alone would cool the gun on those and reintroduce the same
  // race in weaker form. One fire interval of silence, plus a tick of slack.
  const intervalTicks = cfg.fireIntervalQ8 / CREDIT_PER_TICK;
  if (tick - s.lastFireTick > intervalTicks + 1 && s.bloom > 0) {
    s.bloom -= cfg.cone.decayPerSec * TICK_DT;
    if (s.bloom < 0) s.bloom = 0;
  }
  if (s.fireCreditQ8 > cfg.fireIntervalQ8) s.fireCreditQ8 = cfg.fireIntervalQ8;
  return result;
}

export function createWeaponStepResult(): WeaponStepResult {
  return {
    shotCount: 0,
    reloadPhase: -1,
    dryFire: false,
    beamStarted: false,
    beamEnded: false,
    burstStarted: false,
  };
}
