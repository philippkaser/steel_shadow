/**
 * What the weapon does while you MOVE.
 *
 * Bob, strafe lean, the jump, the arc, and the dip on landing. A third
 * independent system alongside
 * camera kick and viewmodel kick, and independent for the same reason those two
 * are independent of each other: a gun that bobbed as a function of the recoil
 * spring would settle differently depending on whether you had just fired, and
 * that coupling is impossible to tune out afterwards.
 *
 * ── This is a VIEW effect and touches nothing else ──────────────────────────
 *
 * CLAUDE.md: "Camera shake never touches the angles a command carries. It is
 * applied at render time only." The same applies here with more force, because
 * bob is continuous rather than occasional: a weapon bob that moved the aim
 * would mean walking forward slowly swept your crosshair in a figure of eight.
 * Everything below writes to the viewmodel group, never to `yaw`/`pitch`, and
 * nothing here is replicated — every input to it is already in the character
 * state both sides simulate.
 *
 * ── Phase comes from DISTANCE, not from time ────────────────────────────────
 *
 * The single decision that makes bob read as walking rather than as an idle
 * animation. A time-driven sine keeps swinging when you stop and stands still
 * when you are sprinting; a distance-driven one advances exactly as far as your
 * feet do, so it stops dead when you stop, slows when you slow, and doubles
 * when you sprint — for free, with no state machine and no blend.
 *
 * The vertical component runs at TWICE the horizontal, which is the whole trick
 * behind a walk cycle: two footfalls per full sway. Any other ratio reads as a
 * limp.
 */

import { MOVE, STATE } from "@steel/shared";
import { feel } from "./config.ts";

const DEG = Math.PI / 180;
const TAU = 6.283185307179586;

/** Everything the locomotion animation reads. Plain numbers, no ECS, no engine. */
export interface LocomotionInput {
  /** Horizontal speed, m/s. */
  speed: number;
  /** Strafe intent, -1 (left) to +1 (right), from the command, not the velocity. */
  strafe: number;
  /** Forward intent, -1 (back) to +1 (forward). */
  forward: number;
  /** Vertical velocity, m/s. Positive is up. */
  verticalSpeed: number;
  /** `STATE` bitfield from the simulated character. */
  flags: number;
}

export class ViewmodelLocomotion {
  /** Offsets in view space: +x right, +y up, +z back towards the camera. */
  offsetX = 0;
  offsetY = 0;
  offsetZ = 0;
  rotX = 0;
  rotY = 0;
  rotZ = 0;

  /** Metres walked, modulo the cycle. The phase of the whole animation. */
  private distance = 0;
  /** Smoothed strafe and forward intent, so a keypress does not snap the gun. */
  private lean = 0;
  private pitchLean = 0;
  /** Landing impact, 1 at touchdown decaying to 0. */
  private landing = 0;
  /** Takeoff impulse, 1 the frame the feet leave decaying to 0. */
  private takeoff = 0;
  /** Smoothed vertical-velocity lag, in units of `airFloatReferenceMps`. */
  private float = 0;
  /** Seconds of idle. The ONE time-driven phase in this file — see `update`. */
  private idleTime = 0;
  /** How much of the idle is showing, 0..1. Fades against movement. */
  private idleBlend = 0;
  /** Vertical speed on the previous frame, for detecting the landing edge. */
  private wasAirborne = false;
  private fallSpeed = 0;

  reset(): void {
    this.offsetX = 0;
    this.offsetY = 0;
    this.offsetZ = 0;
    this.rotX = 0;
    this.rotY = 0;
    this.rotZ = 0;
    this.distance = 0;
    this.lean = 0;
    this.pitchLean = 0;
    this.landing = 0;
    this.takeoff = 0;
    this.float = 0;
    this.idleTime = 0;
    this.idleBlend = 0;
    this.wasAirborne = false;
    this.fallSpeed = 0;
  }

  /**
   * How hard this landing was, 0..1, or 0 if the player did not just land.
   *
   * Exposed so the loop can feed the camera's trauma model from it rather than
   * this system growing its own shake. Sources add — that is the trauma model's
   * whole design — and a landing that shook the camera through a private path
   * would not add to a landing during a firefight.
   */
  consumeLandingImpact(): number {
    const impact = this.landing;
    this.landing = 0;
    return impact;
  }

  update(dt: number, input: LocomotionInput): void {
    const v = feel.view;
    const grounded = (input.flags & STATE.Grounded) !== 0;
    const ads = (input.flags & STATE.Ads) !== 0;
    const sprinting = (input.flags & STATE.Sprinting) !== 0;
    const crouched = (input.flags & STATE.Crouched) !== 0;

    // ── landing ────────────────────────────────────────────────────────────
    // Detected on the falling→grounded EDGE, using the speed we were falling at
    // rather than the frame's velocity: by the time the solver reports
    // `Grounded` the vertical velocity has already been zeroed, so reading it
    // here would make every landing equally soft.
    if (!grounded) {
      // ── takeoff ─────────────────────────────────────────────────────────
      // The grounded→airborne edge, and only when actually going UP: walking
      // off a ledge is a fall, not a jump, and giving it the same kick would
      // make every kerb feel like a leap. Scaled by how hard the jump was, so
      // a low-gravity or crouch-jump variant costs no extra code.
      if (!this.wasAirborne && input.verticalSpeed > 0.5) {
        this.takeoff = Math.min(1, input.verticalSpeed / Math.max(0.5, v.airFloatReferenceMps));
      }
      this.fallSpeed = Math.max(this.fallSpeed, -input.verticalSpeed);
      this.wasAirborne = true;
    } else if (this.wasAirborne) {
      this.wasAirborne = false;
      // Normalised against the speed reached falling `landingReferenceMetres`,
      // so "1" means a drop worth a full-strength dip rather than an arbitrary
      // velocity nobody can picture.
      const reference = Math.sqrt(2 * 9.81 * Math.max(0.01, v.landingReferenceMetres));
      this.landing = Math.min(1, this.fallSpeed / reference);
      this.landingDip = this.landing;
      this.fallSpeed = 0;
    }

    // ── mid-air float ──────────────────────────────────────────────────────
    // The gun LAGS the body, which is one rule for the whole arc: rising it
    // hangs low, at the top it settles, falling it rides high. Zeroed on the
    // ground so the float cannot fight the bob or the landing dip.
    const wantFloat = grounded
      ? 0
      : Math.max(-1.5, Math.min(1.5, -input.verticalSpeed / Math.max(0.5, v.airFloatReferenceMps)));
    this.float += (wantFloat - this.float) * (1 - Math.exp(-v.airFloatApproachPerSec * dt));
    this.takeoff = Math.max(0, this.takeoff - v.jumpKickDecayPerSec * dt);

    // ── bob ────────────────────────────────────────────────────────────────
    // Advanced by distance travelled, so the cycle is tied to the feet. Only
    // while grounded: bobbing in mid-air is the classic tell that a bob is
    // driven by a timer.
    const speed = grounded ? input.speed : 0;
    this.distance += speed * dt;
    const cycle = Math.max(0.05, v.bobCycleMetres);
    const phase = (this.distance / cycle) * TAU;

    // Scale with how fast you are actually going, so walking into a wall (speed
    // ~0 with the key held) does not bob at full amplitude.
    let amount = Math.min(1, speed / MOVE.maxGroundSpeed);
    if (sprinting) amount *= v.bobSprintMult;
    if (crouched) amount *= v.bobCrouchMult;
    // ADS is the one place bob has to nearly vanish. A gun that swims while you
    // are looking down the sights makes aiming feel like a fight with the
    // animation rather than with the other player.
    if (ads) amount *= v.bobAdsMult;

    const bobX = Math.sin(phase) * v.bobSideMetres * amount;
    // Twice the rate: two footfalls per sway. `abs` on the vertical so both
    // steps push the gun the same way rather than one up and one down.
    const bobY = -Math.abs(Math.cos(phase)) * v.bobUpMetres * amount;

    // ── lean ───────────────────────────────────────────────────────────────
    // From the INTENT (the command's move axes), not from the velocity. Intent
    // changes the instant the key does; velocity lags by the acceleration
    // curve, so leaning off velocity makes the gun respond late to every
    // direction change, which reads as sluggishness rather than as weight.
    // Exponential for the same reason the FOV punch is: a `min(1, rate*dt)`
    // approach snaps straight to the target on any frame longer than
    // `1/rate`, so the ease-in silently disappears on a struggling machine —
    // which is the frame you least want an animation to change character on.
    const leanRate = 1 - Math.exp(-v.leanApproachPerSec * dt);
    this.lean += (input.strafe * amount - this.lean) * leanRate;
    this.pitchLean += (input.forward * amount - this.pitchLean) * leanRate;

    // ── idle ───────────────────────────────────────────────────────────────
    //
    // The one TIME-driven phase in this file, and the exception proves the
    // rule: bob is distance-driven because it is walking, and walking is a
    // thing your feet do. Idle is breathing, and breathing carries on whether
    // you are moving or not — so a clock is the correct source here and would
    // be the wrong one three lines up.
    //
    // Two sines at a golden ratio of periods. The point is that they never
    // come back into phase, so the motion has no loop the eye can catch — at
    // any integer ratio the gun visibly repeats every few seconds, which is
    // more distracting than no idle at all.
    this.idleTime += dt;
    const idleWanted = grounded ? 1 - Math.min(1, amount) : 0;
    this.idleBlend += (idleWanted - this.idleBlend) * (1 - Math.exp(-v.idleFadePerSec * dt));

    const period = Math.max(0.2, v.idlePeriodSeconds);
    const slow = (this.idleTime / period) * TAU;
    const fast = (this.idleTime / (period * 0.618)) * TAU;
    const idleStrength = this.idleBlend * (ads ? v.idleAdsMult : 1);
    const idleX = Math.sin(slow) * v.idleSideMetres * idleStrength;
    const idleY = Math.sin(fast) * v.idleUpMetres * idleStrength;
    const idleYaw = Math.sin(fast * 0.5) * v.idleYawDeg * DEG * idleStrength;
    const idlePitch = Math.cos(slow) * v.idlePitchDeg * DEG * idleStrength;

    this.offsetX = bobX + idleX + this.lean * v.leanSideMetres;
    this.offsetY =
      bobY -
      this.landingDipCurrent() * v.landingDipMetres -
      this.takeoff * v.jumpKickMetres +
      this.float * v.airFloatMetres +
      idleY;
    // Moving forward pushes the gun away, backing up pulls it in. Small, and
    // the reason a corridor feels like it has depth.
    this.offsetZ = -this.pitchLean * v.leanForwardMetres;

    this.rotZ = -this.lean * v.leanRollDeg * DEG;
    this.rotY = this.lean * v.leanYawDeg * DEG + idleYaw;
    this.rotX =
      this.landingDipCurrent() * v.landingPitchDeg * DEG +
      this.takeoff * v.jumpKickPitchDeg * DEG +
      this.float * v.airFloatPitchDeg * DEG +
      idlePitch;

    // The dip decays on its own clock, after being read this frame.
    this.landingDip = Math.max(0, this.landingDip - v.landingDecayPerSec * dt);
  }

  /** Current landing dip, 0..1. Separate from `landing`, which is the impulse. */
  private landingDip = 0;
  private landingDipCurrent(): number {
    // Squared, so a small step off a kerb barely registers and a real drop
    // slams — the same shape as the trauma model, and for the same reason.
    return this.landingDip * this.landingDip;
  }
}
