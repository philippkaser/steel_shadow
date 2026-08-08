/**
 * Snapshot interpolation for remote entities.
 *
 * Remotes are rendered ~100ms in the past (INTERP_BUFFER_MS) so there is always
 * a pair of received snapshots to interpolate between. This is the single
 * biggest term in peeker's advantage — architecture.md §10.8 proposes making it
 * adaptive; that change is not accepted, so the buffer is the brief's fixed
 * 100ms and the cost is stated rather than hidden.
 *
 * There is no clock synchronisation here on purpose. Instead the render tick is
 * a free-running float whose RATE is steered toward
 * `newestReceivedTick - INTERP_BUFFER_TICKS`. It degrades gracefully under
 * jitter and has no failure mode where a bad clock estimate stalls everything.
 *
 * Rate, not position: the target steps discretely and a positional correction
 * would convert every step into a velocity impulse the player sees as judder.
 * `update` carries the measurement. `test/interpolation.test.ts` is what keeps
 * it fixed — it asserts on rendered velocity, which is the only quantity a
 * player can actually perceive here.
 */

import {
  INTERP_BUFFER_TICKS,
  TICK_HZ,
  copyEntitySnapshot,
  createEntitySnapshot,
  dequantizePitch,
  dequantizePosXZ,
  dequantizePosY,
  dequantizeQuat,
  dequantizeYaw,
  type EntitySnapshot,
} from "@steel/shared";

const BUFFER_TICKS = 24;

/**
 * Cutoff of the low-pass on the render clock's error, per second.
 *
 * The error carries two things superimposed: a sawtooth at the snapshot
 * cadence, which is an artefact of `newest` being a whole number that steps on
 * arrival, and genuine clock drift, which is what we actually want to correct.
 * 3/s sits an order of magnitude below the sawtooth and an order above any real
 * drift, so it separates them. See `update` for what happens without it.
 */
const ERROR_SMOOTHING_PER_SEC = 3;

/**
 * Playback rate change per tick of smoothed error.
 *
 * 0.35 closes a one-tick error in about a second. Higher starts letting the
 * residual sawtooth through as the speed wobble this was written to remove.
 */
const RATE_GAIN = 0.35;

/**
 * Playback speed limits.
 *
 * ±15% is imperceptible on a walking figure and is far more authority than any
 * real clock drift needs — a display running 500ppm fast is 0.05%.
 */
const MIN_RATE = 0.85;
const MAX_RATE = 1.15;

/**
 * Error past which the clock jumps rather than steering, in ticks.
 *
 * 8 ticks is 267ms: beyond anything jitter produces, and into "this tab was not
 * being scheduled" territory. Steering back from there at ±15% would take two
 * seconds of visibly wrong-speed motion, which is worse than one cut.
 */
const RESYNC_TICKS = 8;

export interface RemoteRenderState {
  eid: number;
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  /** Full orientation, for entities that tumble. Identity for players. */
  ox: number;
  oy: number;
  oz: number;
  ow: number;
  health: number;
  stateFlags: number;
  team: number;
  name: string;
  archetype: number;
  /**
   * Velocity of the two samples being interpolated between, m/s.
   *
   * NOT replicated — see the M0 deviation in CLAUDE.md, where sending velocity
   * for remotes was measured at ~30% of the snapshot budget for something
   * snapshot interpolation never reads. This is derived from the pair of
   * positions the interpolator already holds, so it costs nothing on the wire
   * and it exists for one job: letting the render layer bank a drone into its
   * turn. A view effect, computed from replicated data, exactly like camera
   * kick — never fed back into anything the sim reads.
   */
  vx: number;
  vy: number;
  vz: number;
  /** True while the entity has a sample at the current render time. */
  visible: boolean;
}

interface Frame {
  tick: number;
  states: Map<number, EntitySnapshot>;
}

const TWO_PI = 6.283185307179586;

const qa = { x: 0, y: 0, z: 0, w: 1 };
const qb = { x: 0, y: 0, z: 0, w: 1 };

/**
 * Normalised lerp between two quaternions, taking the short way round.
 * nlerp rather than slerp: between two samples 33ms apart the angular
 * difference is small enough that the two are indistinguishable, and nlerp is
 * a handful of multiplies instead of two trig calls per prop per frame.
 */
function nlerpInto(out: RemoteRenderState, t: number): void {
  let bx = qb.x;
  let by = qb.y;
  let bz = qb.z;
  let bw = qb.w;
  if (qa.x * bx + qa.y * by + qa.z * bz + qa.w * bw < 0) {
    bx = -bx;
    by = -by;
    bz = -bz;
    bw = -bw;
  }
  const x = qa.x + (bx - qa.x) * t;
  const y = qa.y + (by - qa.y) * t;
  const z = qa.z + (bz - qa.z) * t;
  const w = qa.w + (bw - qa.w) * t;
  const len = Math.sqrt(x * x + y * y + z * z + w * w) || 1;
  out.ox = x / len;
  out.oy = y / len;
  out.oz = z / len;
  out.ow = w / len;
}

/** Shortest-arc angle lerp — without this, a remote crossing yaw 0 spins 359°. */
function lerpAngle(a: number, b: number, t: number): number {
  let d = b - a;
  while (d > Math.PI) d -= TWO_PI;
  while (d < -Math.PI) d += TWO_PI;
  return a + d * t;
}

export class Interpolator {
  private readonly frames: Frame[] = [];
  private renderTick = 0;
  /** Low-passed clock error, in ticks. See ERROR_SMOOTHING_PER_SEC. */
  private smoothedError = 0;
  private initialised = false;

  readonly remotes = new Map<number, RemoteRenderState>();

  /** Diagnostics for the net HUD. */
  bufferedFrames = 0;
  interpDelayTicks = 0;

  /** Absolute state at a server tick, as produced by `applySnapshot`. */
  push(tick: number, states: ReadonlyMap<number, EntitySnapshot>): void {
    // Out-of-order or duplicate: an unreliable channel will deliver both.
    for (let i = this.frames.length - 1; i >= 0; i--) {
      if (this.frames[i]!.tick === tick) return;
      if (this.frames[i]!.tick < tick) break;
    }

    const copy = new Map<number, EntitySnapshot>();
    for (const [eid, s] of states) copy.set(eid, copyEntitySnapshot(s, createEntitySnapshot()));

    const frame: Frame = { tick, states: copy };
    let insertAt = this.frames.length;
    while (insertAt > 0 && this.frames[insertAt - 1]!.tick > tick) insertAt--;
    this.frames.splice(insertAt, 0, frame);

    while (this.frames.length > BUFFER_TICKS) this.frames.shift();

    if (!this.initialised) {
      this.renderTick = tick - INTERP_BUFFER_TICKS;
      this.initialised = true;
    }
  }

  /** Advance the render clock and resample every remote. Call once per frame. */
  update(dtSeconds: number): void {
    if (!this.initialised || this.frames.length === 0) return;

    const newest = this.frames[this.frames.length - 1]!.tick;
    const oldest = this.frames[0]!.tick;

    // The render clock is steered by RATE, never by position.
    //
    // `target` steps by a whole tick the instant a snapshot lands and then sits
    // still for 33ms. Adding `(target - renderTick) * chase` straight onto the
    // position — which is what this did — turns every one of those steps into a
    // velocity impulse: playback accelerated on arrival and coasted back down,
    // thirty times a second. A remote walking at a constant 5 m/s rendered with
    // ±10.1% velocity error on a LOSSLESS LAN and ±18.0% on typical broadband.
    // Nothing teleported and the mean was right, so it never read as a bug —
    // every remote entity simply swam, permanently. Judder scaled linearly with
    // the gain, which is what identified it.
    //
    // Steering the rate keeps the clock's own velocity continuous. The error is
    // low-passed before it is allowed to influence anything, so the per-arrival
    // sawtooth is filtered out while sustained drift still moves the rate:
    // same tracking authority, half the judder, and slightly LESS delay
    // (2.87 → 2.70 ticks of buffer, measured on the LAN case).
    //
    // What is left after this is the 7.81mm position quantum, which puts a
    // ±0.234 m/s floor under any one-tick segment. That floor is absolute
    // rather than proportional, so it is worst on slow movement — a
    // crouch-walking player at 2.5 m/s wears 7.2% of it. Fixing that is a wire
    // format change, not a clock change.
    const target = newest - INTERP_BUFFER_TICKS;
    const rawError = target - this.renderTick;
    if (rawError > RESYNC_TICKS || rawError < -RESYNC_TICKS) {
      // Too far out for a rate nudge to close in any reasonable time: a stall, a
      // backgrounded tab, or a join. Cut, and clear the filter so the new
      // position is not immediately dragged back toward the error we just left.
      this.renderTick = target;
      this.smoothedError = 0;
    } else {
      const w = 1 - Math.exp(-ERROR_SMOOTHING_PER_SEC * dtSeconds);
      this.smoothedError += (rawError - this.smoothedError) * w;
      let rate = 1 + this.smoothedError * RATE_GAIN;
      if (rate < MIN_RATE) rate = MIN_RATE;
      else if (rate > MAX_RATE) rate = MAX_RATE;
      this.renderTick += dtSeconds * TICK_HZ * rate;
    }

    // Never extrapolate past what we have, and never fall so far behind that
    // the buffer runs out from under us.
    if (this.renderTick > newest) this.renderTick = newest;
    if (this.renderTick < oldest) this.renderTick = oldest;

    this.bufferedFrames = this.frames.length;
    this.interpDelayTicks = newest - this.renderTick;

    // Bracket the render time.
    let hi = this.frames.length - 1;
    for (let i = 0; i < this.frames.length; i++) {
      if (this.frames[i]!.tick >= this.renderTick) {
        hi = i;
        break;
      }
    }
    const lo = hi > 0 ? hi - 1 : 0;
    const a = this.frames[lo]!;
    const b = this.frames[hi]!;
    const span = b.tick - a.tick;
    const alpha = span > 0 ? (this.renderTick - a.tick) / span : 0;

    for (const r of this.remotes.values()) r.visible = false;

    for (const [eid, sa] of a.states) {
      const sb = b.states.get(eid) ?? sa;
      let out = this.remotes.get(eid);
      if (out === undefined) {
        out = {
          eid,
          x: 0,
          y: 0,
          z: 0,
          yaw: 0,
          pitch: 0,
          ox: 0,
          oy: 0,
          oz: 0,
          ow: 1,
          health: 0,
          stateFlags: 0,
          team: 0,
          name: "",
          archetype: 0,
          vx: 0,
          vy: 0,
          vz: 0,
          visible: false,
        };
        this.remotes.set(eid, out);
      }

      const ax = dequantizePosXZ(sa.qx);
      const ay = dequantizePosY(sa.qy);
      const az = dequantizePosXZ(sa.qz);
      const bx = dequantizePosXZ(sb.qx);
      const by = dequantizePosY(sb.qy);
      const bz = dequantizePosXZ(sb.qz);

      out.x = ax + (bx - ax) * alpha;
      out.y = ay + (by - ay) * alpha;
      out.z = az + (bz - az) * alpha;
      // Straight from the pair being blended: `span` ticks apart, so this is
      // exact for the segment rather than a smoothed estimate.
      const perSec = span > 0 ? TICK_HZ / span : 0;
      out.vx = (bx - ax) * perSec;
      out.vy = (by - ay) * perSec;
      out.vz = (bz - az) * perSec;
      out.yaw = lerpAngle(dequantizeYaw(sa.qYaw), dequantizeYaw(sb.qYaw), alpha);
      out.pitch = lerpAngle(dequantizePitch(sa.qPitch), dequantizePitch(sb.qPitch), alpha);
      out.health = sb.health;
      out.stateFlags = sb.stateFlags;
      out.team = sb.team;
      out.name = sb.name;
      out.archetype = sb.archetype !== 0 ? sb.archetype : sa.archetype;
      if (sa.qOri !== 0 || sb.qOri !== 0) {
        dequantizeQuat(sa.qOri, qa);
        dequantizeQuat(sb.qOri, qb);
        nlerpInto(out, alpha);
      }
      out.visible = true;
    }

    // Drop anything that has been gone for a while, so the scene graph and the
    // remote map do not grow for the length of a raid.
    for (const [eid, r] of this.remotes) {
      if (!r.visible && !b.states.has(eid) && !a.states.has(eid)) this.remotes.delete(eid);
    }
  }

  reset(): void {
    this.frames.length = 0;
    this.remotes.clear();
    this.initialised = false;
    this.smoothedError = 0;
  }
}
