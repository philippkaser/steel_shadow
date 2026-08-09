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
  /** Accumulated random-cone bloom, radians. */
  bloom: number;
  /** Previous tick's buttons, for edge-triggered semi-auto and reload. */
  lastButtons: number;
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
    bloom: 0,
    lastButtons: 0,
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
  s.bloom = 0;
  s.lastButtons = 0;
  return s;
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
  dst.bloom = src.bloom;
  dst.lastButtons = src.lastButtons;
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
}

const dirScratch: Dir3 = { x: 0, y: 0, z: -1 };

/** Reloading is weapon state; the replicated flag is derived, never stored twice. */
export function isReloading(s: WeaponState, tick: number): boolean {
  return s.reloadEndTick > tick;
}

/** Fold the weapon's contribution into the replicated state flags. */
export function applyWeaponFlags(char: CharacterState, s: WeaponState, tick: number): void {
  if (isReloading(s, tick)) char.flags |= STATE.Reloading;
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
): WeaponStepResult {
  result.shotCount = 0;
  result.reloadPhase = -1;
  result.dryFire = false;

  // A dead player's trigger does nothing, on BOTH sides. Letting the client
  // predict shots the server refuses means the magazines disagree for the rest
  // of the raid, and every disagreement is another reconciliation.
  // `STATE.Downed` is replicated, so the client knows within one round trip.
  const buttons = (char.flags & STATE.Downed) !== 0 ? 0 : cmd.buttons;
  const prevButtons = s.lastButtons;
  s.lastButtons = buttons;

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

  // 2. The spray pattern resets after a long enough pause. This is the entire
  //    reason burst discipline is a skill, so it is a config number.
  if (s.shotIndex !== 0 && tick - s.lastFireTick > cfg.sprayResetTicks) {
    s.shotIndex = 0;
  }

  const reloading = isReloading(s, tick);
  const reloadPressed =
    (buttons & (1 << BUTTON.Reload)) !== 0 && (prevButtons & (1 << BUTTON.Reload)) === 0;

  // 3. Reload requests. Edge-triggered, so holding R does not restart it every
  //    tick, and refused when there is nothing to gain.
  if (!reloading && reloadPressed && s.ammoMag < cfg.magazine && s.ammoReserve > 0) {
    s.reloadEndTick = tick + reloadTicks(cfg, s.ammoMag);
    result.reloadPhase = RELOAD_PHASE.Start;
    // Fire credit is NOT reset: a reload interrupted by nothing still leaves the
    // weapon ready the instant it finishes, which is what players expect.
    return finishStep(s, cfg, tick, result);
  }

  if (isReloading(s, tick)) return finishStep(s, cfg, tick, result);

  // 4. Fire.
  const auto = cfg.fireMode === FireMode.Auto;
  const held = (buttons & (1 << BUTTON.Fire)) !== 0;
  const pressed = held && (prevButtons & (1 << BUTTON.Fire)) === 0;
  const wantsFire = auto ? held : pressed;

  const creditAtStart = s.fireCreditQ8;
  s.fireCreditQ8 += CREDIT_PER_TICK;

  if (wantsFire && s.ammoMag === 0) {
    result.dryFire = pressed;
    // Empty and the trigger is down: start the reload rather than making the
    // player press R. Cheap, and every shooter does it.
    if (s.ammoReserve > 0 && pressed) {
      s.reloadEndTick = tick + reloadTicks(cfg, 0);
      result.reloadPhase = RELOAD_PHASE.Start;
    }
    return finishStep(s, cfg, tick, result);
  }

  if (!wantsFire) return finishStep(s, cfg, tick, result);

  const speed = Math.sqrt(char.vx * char.vx + char.vz * char.vz);

  let fired = 0;
  while (
    fired < MAX_SHOTS_PER_TICK &&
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

    s.ammoMag--;
    s.shotIndex++;
    s.shotSeq = (s.shotSeq + 1) & 0xffff;
    s.lastFireTick = tick;
    s.fireCreditQ8 -= cfg.fireIntervalQ8;
    s.bloom += cfg.cone.bloomPerShot;
    if (s.bloom > cfg.cone.bloomMax) s.bloom = cfg.cone.bloomMax;

    fired++;
  }

  result.shotCount = fired;
  return finishStep(s, cfg, tick, result);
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
  return { shotCount: 0, reloadPhase: -1, dryFire: false };
}
