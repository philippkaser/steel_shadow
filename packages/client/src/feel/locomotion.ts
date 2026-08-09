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
import { approach, approachRate } from "./smoothing.ts";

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
  /**
   * Takeoff and landing, as attack-decay ENVELOPES rather than steps.
   *
   * `*Impulse` is the decaying target an impact sets; `*Shown` chases it at
   * `impactAttackPerSec`. Two lines each, and the result is an impact that
   * strikes without any single frame teleporting — a step function is a
   * discontinuity even when it is only 13 cm, and at 30 fps it pops.
   */
  private takeoffImpulse = 0;
  private takeoffShown = 0;
  /** Smoothed vertical-velocity lag, in units of `airFloatReferenceMps`. */
  private float = 0;
  /** Seconds of idle. The ONE time-driven phase in this file — see `update`. */
  private idleTime = 0;
  /** How much of the idle is showing, 0..1. Fades against movement. */
  private idleBlend = 0;
  /**
   * How much of the walk cycle is showing, 0..1. The single eased amplitude.
   *
   * Every reason the stride should be smaller multiplies into this one number —
   * how fast you are going, sprint, crouch, ADS, and being off the ground — and
   * then the PRODUCT is eased once. That is both cheaper and better behaved
   * than easing each factor: crouch-aiming while sprinting stops mid-transition
   * arrives at the same place either way, but five springs can cross zero at
   * different moments and wobble on the way.
   *
   * It is also the only place a transition can hide. Anything that scales the
   * bob and is *not* in here is a step function by construction — which is
   * exactly what the speed factor and the grounded gate used to be.
   *
   * Starts at ZERO, and `reset()` returns it there: a player who has just
   * spawned is standing still, and starting at 1 gave every spawn and every
   * respawn a 1.6 cm dip as the amplitude eased down to the stride nobody was
   * taking.
   */
  private stride = 0;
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
    // Both halves of both envelopes. `landingDip` was missing here: the
    // outputs above are zeroed directly, so the first frame after a respawn
    // looked correct and the SECOND one re-applied a dip from the death that
    // had just been reset away.
    this.takeoffImpulse = 0;
    this.takeoffShown = 0;
    this.landingImpulse = 0;
    this.landingDip = 0;
    this.float = 0;
    this.idleTime = 0;
    this.idleBlend = 0;
    this.stride = 0;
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
        this.takeoffImpulse = Math.min(
          1,
          input.verticalSpeed / Math.max(0.5, v.airFloatReferenceMps),
        );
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
      this.landingImpulse = this.landing;
      this.fallSpeed = 0;
    }

    // ── mid-air float ──────────────────────────────────────────────────────
    // The gun LAGS the body, which is one rule for the whole arc: rising it
    // hangs low, at the top it settles, falling it rides high. Zeroed on the
    // ground so the float cannot fight the bob or the landing dip.
    const wantFloat = grounded
      ? 0
      : Math.max(-1.5, Math.min(1.5, -input.verticalSpeed / Math.max(0.5, v.airFloatReferenceMps)));
    this.float = approach(this.float, wantFloat, v.airFloatApproachPerSec, dt);
    // Attack chases a decaying target: it rises fast, then follows the target
    // down. Two lines for a full envelope, and no frame is a step.
    this.takeoffImpulse = Math.max(0, this.takeoffImpulse - v.jumpKickDecayPerSec * dt);
    this.takeoffShown = approach(this.takeoffShown, this.takeoffImpulse, v.impactAttackPerSec, dt);
    this.landingImpulse = Math.max(0, this.landingImpulse - v.landingDecayPerSec * dt);
    this.landingDip = approach(this.landingDip, this.landingImpulse, v.impactAttackPerSec, dt);

    // ── bob ────────────────────────────────────────────────────────────────
    // Advanced by distance travelled, so the cycle is tied to the feet. Only
    // while grounded: bobbing in mid-air is the classic tell that a bob is
    // driven by a timer.
    // Distance only advances on the ground — the phase is where your feet are,
    // and in mid-air they are nowhere. It FREEZES rather than resetting, so the
    // stride picks up where it left off on landing instead of restarting from
    // the top of the cycle, which would be a second cut on the same edge.
    this.distance += (grounded ? input.speed : 0) * dt;
    const cycle = Math.max(0.05, v.bobCycleMetres);
    const phase = (this.distance / cycle) * TAU;

    // Every input to the stride is a STEP. A key goes down and the stance
    // multiplier changes in one frame; the ground solver reaches full speed in
    // about one tick, so `speed` steps too; and `grounded` is a boolean. Used
    // directly, each of those is a visible cut — the bob snapped out of
    // existence the frame you jumped and snapped back the frame you landed, and
    // because the phase FREEZES in mid-air it snapped back at whatever point of
    // the sine it left off at, which is up to the full side amplitude in one
    // frame. The higher the framerate the worse it looked, which is the
    // signature of a step and is what the `continuity` tests measure.
    //
    // So: assemble the whole product, then ease it once.
    let strideTarget = Math.min(1, input.speed / MOVE.maxGroundSpeed);
    if (sprinting) strideTarget *= v.bobSprintMult;
    if (crouched) strideTarget *= v.bobCrouchMult;
    if (ads) strideTarget *= v.bobAdsMult;
    if (!grounded) strideTarget = 0;
    this.stride = approach(this.stride, strideTarget, v.strideBlendPerSec, dt);

    const amount = this.stride;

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
    const leanRate = approachRate(v.leanApproachPerSec, dt);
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
    this.idleBlend = approach(this.idleBlend, idleWanted, v.idleFadePerSec, dt);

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
      this.takeoffShown * v.jumpKickMetres +
      this.float * v.airFloatMetres +
      idleY;
    // Moving forward pushes the gun away, backing up pulls it in. Small, and
    // the reason a corridor feels like it has depth.
    this.offsetZ = -this.pitchLean * v.leanForwardMetres;

    this.rotZ = -this.lean * v.leanRollDeg * DEG;
    this.rotY = this.lean * v.leanYawDeg * DEG + idleYaw;
    this.rotX =
      this.landingDipCurrent() * v.landingPitchDeg * DEG +
      this.takeoffShown * v.jumpKickPitchDeg * DEG +
      this.float * v.airFloatPitchDeg * DEG +
      idlePitch;

    // The dip is driven entirely by the envelope above now — attack chasing a
    // decaying impulse — so there is nothing left to decay here.
  }

  /** Current landing dip, 0..1. Chases `landingImpulse` at the attack rate. */
  private landingDip = 0;
  private landingImpulse = 0;
  private landingDipCurrent(): number {
    // Squared, so a small step off a kerb barely registers and a real drop
    // slams — the same shape as the trauma model, and for the same reason.
    return this.landingDip * this.landingDip;
  }
}
