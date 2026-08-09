/**
 * The two recoil systems, and the trauma model.
 *
 * CLAUDE.md, verbatim, because both rules are violated by accident:
 *
 *   "Recoil is two independent systems: camera kick (returns to ~70%) and
 *    viewmodel kick (faster, more travel)."
 *   "Camera shake is a trauma model: shake = trauma², linear decay, sources
 *    add. Never drive a sine directly."
 *
 * They live here rather than in the render layer because they are frame-rate
 * driven state machines, not scene-graph nodes, and because a `useFrame` that
 * owns them cannot be tested. Nothing in this file imports three or react.
 *
 * ── How camera kick reaches the server ───────────────────────────────────────
 *
 * It does not, directly. Kick is applied to the player's live look angles in
 * `InputSampler`, and a command carries absolute yaw and pitch, so the kicked
 * angles ARE what the server receives. There is no unpredicted state and no
 * server→client angle push. `shared/sim/weapons.ts` documents the anti-cheat
 * cost of that choice.
 */

import { hash32 } from "@steel/shared";
import { feel } from "./config.ts";
import { approachRate } from "./smoothing.ts";

const DEG = 0.017453292519943295;

/**
 * Camera kick.
 *
 * Two accumulators, not one. `target` is where the kick wants the view to be;
 * `applied` is how much of it has actually been handed to the look angles so
 * far. The difference is what `risePerSec` walks across, and it is why a shot
 * kicks over two or three frames rather than teleporting the crosshair.
 *
 * Recovery only pulls back `returnFrac` of what was applied. The remainder is
 * permanent until the player pulls down — which is the entire reason a long
 * spray is a skill rather than a button.
 */
export class CameraKick {
  private targetPitch = 0;
  private targetYaw = 0;
  private appliedPitch = 0;
  private appliedYaw = 0;
  /** Where recovery pulls back TO, rather than to zero. */
  private restPitch = 0;
  private restYaw = 0;

  /** Deltas produced this frame, to be added to the look angles. */
  deltaPitch = 0;
  deltaYaw = 0;

  reset(): void {
    this.targetPitch = 0;
    this.targetYaw = 0;
    this.appliedPitch = 0;
    this.appliedYaw = 0;
    this.restPitch = 0;
    this.restYaw = 0;
    this.deltaPitch = 0;
    this.deltaYaw = 0;
  }

  /**
   * Add one shot's worth of kick.
   *
   * The horizontal component alternates rather than being random, and it is
   * keyed off the shot index so it matches the spray pattern's own drift
   * instead of fighting it. A purely random yaw kick makes a pattern
   * unlearnable, which defeats the point of having one.
   */
  addShot(shotIndex: number): void {
    const v = feel.view;
    this.targetPitch += v.camKickPitch * DEG;
    const sign = (hash32(shotIndex, 0x9e37) & 1) === 0 ? 1 : -1;
    // Ramp the horizontal in over the first few rounds: a first shot that
    // jumps sideways reads as a broken gun rather than as recoil.
    const ramp = Math.min(1, shotIndex / 4);
    this.targetYaw += v.camKickYaw * DEG * sign * ramp;

    this.restPitch = this.targetPitch * (1 - v.camReturnFrac);
    this.restYaw = this.targetYaw * (1 - v.camReturnFrac);
  }

  /**
   * Advance, and produce the look-angle delta for this frame.
   *
   * `lookDeltaPitch`/`lookDeltaYaw` are the player's own mouse movement this
   * frame. Pulling down against recoil must actually cancel it, and the only
   * way to make that true is to let the player's input eat into the
   * accumulated kick rather than being added on top of it.
   */
  /**
   * `firing` is not decoration — it decides where recovery pulls back TO.
   *
   * `returnFrac` is the brief's "returns to ~70% of origin", and it describes
   * behaviour WITHIN a spray: 30% of the climb is left standing so a long burst
   * has to be pulled down. Left as the permanent rest point it is a slow
   * disaster — every burst adds another 30%, nothing ever gives it back, and
   * after half a magazine of trigger discipline the player is aiming at the
   * ceiling and has no idea why. It reads as the view spontaneously turning.
   *
   * So while the trigger is down, recovery pulls to `(1 − returnFrac)` of the
   * peak. The moment it is released, the rest point decays to zero and the view
   * recentres completely.
   */
  update(dt: number, lookDeltaPitch: number, lookDeltaYaw: number, firing = false): void {
    const v = feel.view;

    // Two rates, because they have opposite jobs. See `recentrePerSec`.
    const recoverPerSec = firing ? v.camReturnPerSec : v.camRecentrePerSec;
    if (!firing) {
      const settle = v.camRecentrePerSec * DEG * dt;
      this.restPitch = approach(this.restPitch, 0, settle);
      this.restYaw = approach(this.restYaw, 0, settle);
    }

    // The player fighting the recoil reduces what is left to recover, so a
    // perfectly-compensated spray leaves nothing to snap back when it stops.
    if (lookDeltaPitch < 0 && this.appliedPitch > 0) {
      const eaten = Math.min(this.appliedPitch, -lookDeltaPitch);
      this.appliedPitch -= eaten;
      this.targetPitch -= eaten;
      this.restPitch = Math.max(0, this.restPitch - eaten);
    }
    if (this.appliedYaw !== 0 && Math.sign(lookDeltaYaw) === -Math.sign(this.appliedYaw)) {
      const eaten = Math.min(Math.abs(this.appliedYaw), Math.abs(lookDeltaYaw));
      const s = Math.sign(this.appliedYaw);
      this.appliedYaw -= s * eaten;
      this.targetYaw -= s * eaten;
    }

    // Recover towards the rest point, which is `1 - returnFrac` of the peak
    // while firing and zero once the trigger is up.
    const back = recoverPerSec * DEG * dt;
    this.targetPitch = approach(this.targetPitch, this.restPitch, back);
    this.targetYaw = approach(this.targetYaw, this.restYaw, back);

    // Walk what has been applied towards the target.
    const rise = v.camRisePerSec * DEG * dt;
    const nextPitch = approach(this.appliedPitch, this.targetPitch, rise);
    const nextYaw = approach(this.appliedYaw, this.targetYaw, rise);
    this.deltaPitch = nextPitch - this.appliedPitch;
    this.deltaYaw = nextYaw - this.appliedYaw;
    this.appliedPitch = nextPitch;
    this.appliedYaw = nextYaw;
  }

  /** Current accumulated kick, degrees, for the diagnostics HUD. */
  get pitchDeg(): number {
    return this.appliedPitch / DEG;
  }
}

/**
 * Viewmodel kick: position and rotation offsets for the weapon model.
 *
 * Faster and with more travel than the camera, per CLAUDE.md, and completely
 * independent of it — a shot that barely moves the camera can still throw the
 * gun around, and that combination is most of what "punchy" means.
 *
 * Sway is here rather than in the render layer because it is the same kind of
 * state: a spring driven by how fast the player is turning.
 */
export class ViewmodelKick {
  /** Offsets in view space: +x right, +y up, +z back towards the camera. */
  offsetX = 0;
  offsetY = 0;
  offsetZ = 0;
  /** Radians. */
  rotX = 0;
  rotY = 0;
  rotZ = 0;

  private targetZ = 0;
  private targetY = 0;
  private targetRotX = 0;
  private swayX = 0;
  private swayY = 0;

  reset(): void {
    this.offsetX = 0;
    this.offsetY = 0;
    this.offsetZ = 0;
    this.rotX = 0;
    this.rotY = 0;
    this.rotZ = 0;
    this.targetZ = 0;
    this.targetY = 0;
    this.targetRotX = 0;
    this.swayX = 0;
    this.swayY = 0;
  }

  addShot(): void {
    const v = feel.view;
    this.targetZ += v.vmKickBack;
    this.targetY += v.vmKickUp;
    this.targetRotX += v.vmKickRotDeg * DEG;
  }

  /**
   * `vmRisePerSec` and `vmReturnPerSec` are APPROACH RATES (1/s), not
   * velocities.
   *
   * The camera's equivalents are absolute degrees per second, because "the
   * crosshair climbs at N deg/s" is how recoil is reasoned about. A viewmodel
   * offset is 5 cm, so an absolute rate would have to be a number nobody can
   * picture — and picking one turns into a magic multiplier bolted onto the
   * config value, which is exactly what CLAUDE.md forbids. A fractional rate
   * makes both halves of the spring dimensionless and leaves the config
   * numbers meaning one thing each.
   *
   * All three rates below go through `approachRate`, which is `1 - exp(-r·dt)`
   * and not the `min(1, r·dt)` they used to be. The difference is not cosmetic
   * here: `vmRisePerSec` is 110, so `min(1, 110·dt)` clamps to **1** on every
   * frame longer than 9 ms. The rise was therefore not a spring at all at
   * 60 fps — it was an assignment — and it only started behaving like one above
   * 110 fps, which means the gun's kick had a different shape on every machine
   * and got SOFTER the faster your computer was. Same defect as the FOV punch
   * (CLAUDE.md, "a decay toward zero is exponential"), just pointing the other
   * way because this one is a rise.
   */
  update(dt: number, lookDeltaPitch: number, lookDeltaYaw: number): void {
    const v = feel.view;

    const back = approachRate(v.vmReturnPerSec, dt);
    this.targetZ += (0 - this.targetZ) * back;
    this.targetY += (0 - this.targetY) * back;
    this.targetRotX += (0 - this.targetRotX) * back;

    const rise = approachRate(v.vmRisePerSec, dt);
    this.offsetZ += (this.targetZ - this.offsetZ) * rise;
    this.offsetY += (this.targetY - this.offsetY) * rise;
    this.rotX += (this.targetRotX - this.rotX) * rise;

    // Sway LAGS the turn: the gun trails behind a fast flick and settles.
    //
    // The horizontal sign was wrong and it made the gun LEAD the turn instead,
    // which reads as the weapon pulling the camera rather than being carried by
    // it. Yaw is a rotation about +Y, so turning right DECREASES it — a right
    // flick gives a negative `lookDeltaYaw`, and the gun has to end up on the
    // negative (left) side of the view to be trailing. Negating it put the gun
    // on the right, leading. Vertical was already correct, which is why only
    // the horizontal looked wrong.
    const rate = dt > 0 ? 1 / dt : 0;
    const wantX = clamp(lookDeltaYaw * rate * v.vmSwayPerRadPerSec, -v.vmSwayMax, v.vmSwayMax);
    const wantY = clamp(-lookDeltaPitch * rate * v.vmSwayPerRadPerSec, -v.vmSwayMax, v.vmSwayMax);
    const swayK = approachRate(v.vmSwayReturnPerSec, dt);
    this.swayX += (wantX - this.swayX) * swayK;
    this.swayY += (wantY - this.swayY) * swayK;

    // Rotation is expressed as the angle AT THE SWAY LIMIT, so the config
    // numbers are degrees rather than a radians-per-metre coefficient with a
    // multiplier hidden in this line.
    const swayFrac = v.vmSwayMax > 0 ? this.swayX / v.vmSwayMax : 0;
    this.offsetX = this.swayX;
    this.rotY = -swayFrac * v.vmSwayYawDeg * DEG;
    this.rotZ = swayFrac * v.vmSwayRollDeg * DEG;
    this.offsetY += this.swayY;
  }
}

/**
 * The reload pose: where the gun sits at a given point in the reload.
 *
 * A pure function of progress, not a spring, and that is the point — the
 * reload has a fixed duration the sim already decided, so the animation must
 * be a function of how far through it is rather than something that settles at
 * its own rate. A spring would drift out of step with the ammo on the reload
 * that matters most, the empty one, which is the longest.
 *
 * Three phases, from the config's two fractions: down, hold (the magazine
 * change), and up. `reloadProgress` is 0..1 across the whole thing.
 */
export interface ReloadPose {
  offsetY: number;
  offsetZ: number;
  rotX: number;
  rotZ: number;
}

/** Smoothstep. Eases both ends so the dip has no corner in it. */
function ease(t: number): number {
  const c = Math.max(0, Math.min(1, t));
  return c * c * (3 - 2 * c);
}

export function reloadPose(progress: number, out: ReloadPose): ReloadPose {
  const v = feel.view;
  if (progress <= 0 || progress >= 1) {
    out.offsetY = 0;
    out.offsetZ = 0;
    out.rotX = 0;
    out.rotZ = 0;
    return out;
  }

  const down = Math.max(0.001, v.reloadDownFrac);
  const hold = Math.max(0, v.reloadHoldFrac);
  // Whatever is left after down and hold is the return. Clamped so a config
  // where the two fractions sum past 1 degrades to "no return time" rather
  // than to a negative duration and a pose that flips inside out.
  const up = Math.max(0.001, 1 - down - hold);

  let amount: number;
  if (progress < down) amount = ease(progress / down);
  else if (progress < down + hold) amount = 1;
  else amount = 1 - ease((progress - down - hold) / up);

  out.offsetY = -v.reloadDipMetres * amount;
  out.offsetZ = v.reloadPullMetres * amount;
  out.rotX = -v.reloadPitchDeg * DEG * amount;
  out.rotZ = v.reloadRollDeg * DEG * amount;
  return out;
}

/**
 * The heal pose.
 *
 * Shares `ease` with the reload and nothing else. The reload is down-hold-up
 * with the magazine beat at the bottom; healing is down, STAY down for as long
 * as the channel lasts, then up — a different shape, because it is a different
 * action, and giving them one function with a mode flag would make both harder
 * to tune than either is worth.
 */
export function healPose(progress: number, out: ReloadPose): ReloadPose {
  const v = feel.view;
  if (progress <= 0 || progress >= 1) {
    out.offsetY = 0;
    out.offsetZ = 0;
    out.rotX = 0;
    out.rotZ = 0;
    return out;
  }
  const settle = Math.max(0.001, Math.min(0.49, v.healSettleFrac));
  let amount: number;
  if (progress < settle) amount = ease(progress / settle);
  else if (progress > 1 - settle) amount = ease((1 - progress) / settle);
  else amount = 1;

  out.offsetY = -v.healDipMetres * amount;
  out.offsetZ = 0;
  out.rotX = 0;
  out.rotZ = -v.healRollDeg * DEG * amount;
  return out;
}

/**
 * Trauma-based camera shake.
 *
 * `shake = trauma²` with linear decay, sources add, and the displacement comes
 * from smoothed value noise rather than a sine — a sine is periodic, and a
 * periodic camera shake reads as a mechanical fault in the game rather than as
 * an impact. Noise is sampled at three different offsets so pitch, yaw and roll
 * are uncorrelated.
 */
export class TraumaShake {
  private trauma = 0;
  private time = 0;
  private readonly seed = 0x51ee7;

  /** Output, applied on top of the look angles at render time only. */
  pitch = 0;
  yaw = 0;
  roll = 0;
  offsetX = 0;
  offsetY = 0;

  add(amount: number): void {
    this.trauma = Math.min(1, this.trauma + amount);
  }

  reset(): void {
    this.trauma = 0;
    this.pitch = 0;
    this.yaw = 0;
    this.roll = 0;
    this.offsetX = 0;
    this.offsetY = 0;
  }

  get level(): number {
    return this.trauma;
  }

  update(dt: number): void {
    const v = feel.view;
    this.time += dt;
    this.trauma = Math.max(0, this.trauma - v.traumaDecayPerSec * dt);
    if (this.trauma <= 0) {
      this.pitch = 0;
      this.yaw = 0;
      this.roll = 0;
      this.offsetX = 0;
      this.offsetY = 0;
      return;
    }

    // The square is the whole point: it makes a small trauma nearly invisible
    // and a large one violent, so a single round and a grenade can share one
    // number without one of them being wrong.
    const shake = this.trauma * this.trauma;
    const t = this.time * v.shakeFrequency;
    const maxRad = v.shakeMaxDeg * DEG;
    this.pitch = shake * maxRad * noise(this.seed, t);
    this.yaw = shake * maxRad * noise(this.seed ^ 0x1111, t);
    this.roll = shake * maxRad * 1.4 * noise(this.seed ^ 0x2222, t);
    this.offsetX = shake * v.shakeMaxOffset * noise(this.seed ^ 0x3333, t);
    this.offsetY = shake * v.shakeMaxOffset * noise(this.seed ^ 0x4444, t);
  }
}

/** Smoothed value noise in [-1, 1], deterministic per seed. */
function noise(seed: number, t: number): number {
  const i = Math.floor(t);
  const f = t - i;
  const a = gradient(seed, i);
  const b = gradient(seed, i + 1);
  // Smoothstep, so the derivative is continuous and the shake has no kinks.
  const s = f * f * (3 - 2 * f);
  return a + (b - a) * s;
}

function gradient(seed: number, i: number): number {
  return ((hash32(seed, i) >>> 8) / 8388608) - 1;
}

function approach(current: number, target: number, maxStep: number): number {
  const d = target - current;
  if (d > maxStep) return current + maxStep;
  if (d < -maxStep) return current - maxStep;
  return target;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}
