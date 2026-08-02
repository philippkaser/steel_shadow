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
  health: number;
  stateFlags: number;
  team: number;
  name: string;
  /** True while the entity has a sample at the current render time. */
  visible: boolean;
}

interface Frame {
  tick: number;
  states: Map<number, EntitySnapshot>;
}

const TWO_PI = 6.283185307179586;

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
          health: 0,
          stateFlags: 0,
          team: 0,
          name: "",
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
      out.yaw = lerpAngle(dequantizeYaw(sa.qYaw), dequantizeYaw(sb.qYaw), alpha);
      out.pitch = lerpAngle(dequantizePitch(sa.qPitch), dequantizePitch(sb.qPitch), alpha);
      out.health = sb.health;
      out.stateFlags = sb.stateFlags;
      out.team = sb.team;
      out.name = sb.name;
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
