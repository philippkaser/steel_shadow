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
 * a free-running float that advances at real time and is nudged toward
 * `newestReceivedTick - INTERP_BUFFER_TICKS`. It degrades gracefully under
 * jitter and has no failure mode where a bad clock estimate stalls everything.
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
/** How fast the render clock chases its target. Per second, exponential. */
const CHASE_RATE = 4;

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
   * Spawn-time config id: which weapon, enemy, throwable or PROP KIND this is.
   *
   * Carried through interpolation because it is spawn data and never changes,
   * and because the renderer needs it to answer "which mesh": a barrel and a
   * crate are the same archetype and the same body, and this byte is the whole
   * of the difference. It was replicated and discarded until throwables landed.
   */
  configId: number;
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
  /**
   * `performance.now()` when THIS CLIENT first saw the entity.
   *
   * Not replicated, not authoritative, and deliberately not called "spawn
   * time". It is what it says: the first frame this client had a sample for
   * this eid, which for anything thrown at you is within a snapshot of the
   * throw and for anything already in the world when you connected is your own
   * join time.
   *
   * It exists for the device tells — a frag's fuse light blinking faster as it
   * runs down, a mine's arming spin. Those are cosmetic and approximate on
   * purpose: replicating a per-entity countdown would be a byte per device per
   * tick for something the player reads as "soon" rather than as a number.
   *
   * The honest caveat, written here because it is invisible at the call site: a
   * COOKED frag arrives with a shortened fuse and this cannot know, so its
   * light blinks slower than the truth. The thrower knows what they cooked; the
   * person it lands next to gets a grenade that is more urgent than it looks,
   * which is at least the safe direction to be wrong in.
   */
  spawnedAtMs: number;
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

    this.renderTick += dtSeconds * TICK_HZ;
    const target = newest - INTERP_BUFFER_TICKS;
    const chase = 1 - Math.exp(-CHASE_RATE * dtSeconds);
    this.renderTick += (target - this.renderTick) * chase;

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
          configId: 0,
          vx: 0,
          vy: 0,
          vz: 0,
          visible: false,
          spawnedAtMs: performance.now(),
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
      // Spawn data, so the newest non-zero wins for the same reason the
      // archetype does — a delta record that did not carry the spawn fields
      // leaves them at zero, and zero is a legal config id for "a crate".
      out.configId = sb.configId !== 0 ? sb.configId : sa.configId;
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
  }
}
