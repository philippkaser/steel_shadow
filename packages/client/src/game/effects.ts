/**
 * Transient combat effects: muzzle flashes, tracers, impacts, hit feedback.
 *
 * Fixed pools of plain objects, allocated once. Nothing here is React state and
 * nothing here allocates during play — a firefight is exactly when the frame
 * budget is tightest, and a GC pause during one is the most expensive pause the
 * game can take.
 *
 * Time is a monotonic seconds clock advanced by the game loop rather than
 * `performance.now()` directly, so the whole effect layer can be stepped by a
 * test or scrubbed by the feel lab.
 */

import { IMPACT_MATERIAL } from "@steel/shared";
import { feel } from "../feel/config.ts";

export const MAX_FLASHES = 16;
export const MAX_TRACERS = 64;
export const MAX_IMPACTS = 64;
export const MAX_DAMAGE_MARKS = 8;

export interface MuzzleFlash {
  active: boolean;
  x: number;
  y: number;
  z: number;
  dirX: number;
  dirY: number;
  dirZ: number;
  /** 1 at spawn, 0 at expiry. The render layer scales and fades on this. */
  life: number;
  decayPerSec: number;
  /** True for the local player's own flash — drawn on the viewmodel, not in world. */
  local: boolean;
}

export interface Tracer {
  active: boolean;
  x: number;
  y: number;
  z: number;
  dirX: number;
  dirY: number;
  dirZ: number;
  /** Metres travelled so far, and where it stops. */
  travelled: number;
  distance: number;
  life: number;
  decayPerSec: number;
}

export interface Impact {
  active: boolean;
  x: number;
  y: number;
  z: number;
  nx: number;
  ny: number;
  nz: number;
  material: number;
  life: number;
  decayPerSec: number;
}

/** A directional damage mark on the HUD. */
export interface DamageMark {
  active: boolean;
  /** World yaw the damage came from. */
  dirYaw: number;
  life: number;
  decayPerSec: number;
}

function makeFlash(): MuzzleFlash {
  return { active: false, x: 0, y: 0, z: 0, dirX: 0, dirY: 0, dirZ: -1, life: 0, decayPerSec: 1, local: false };
}

function makeTracer(): Tracer {
  return {
    active: false,
    x: 0,
    y: 0,
    z: 0,
    dirX: 0,
    dirY: 0,
    dirZ: -1,
    travelled: 0,
    distance: 0,
    life: 0,
    decayPerSec: 1,
  };
}

function makeImpact(): Impact {
  return {
    active: false,
    x: 0,
    y: 0,
    z: 0,
    nx: 0,
    ny: 1,
    nz: 0,
    material: IMPACT_MATERIAL.Concrete,
    life: 0,
    decayPerSec: 1,
  };
}

export class Effects {
  readonly flashes: MuzzleFlash[] = Array.from({ length: MAX_FLASHES }, makeFlash);
  readonly tracers: Tracer[] = Array.from({ length: MAX_TRACERS }, makeTracer);
  readonly impacts: Impact[] = Array.from({ length: MAX_IMPACTS }, makeImpact);
  readonly damageMarks: DamageMark[] = Array.from({ length: MAX_DAMAGE_MARKS }, () => ({
    active: false,
    dirYaw: 0,
    life: 0,
    decayPerSec: 1,
  }));

  /** Hit feedback, read by the HUD. Seconds remaining, and the last hit's flags. */
  hitmarker = 0;
  hitmarkerHeadshot = false;
  killmarker = 0;
  hurtFlash = 0;

  /** Counts since connect, for the diagnostics HUD. */
  shotsFired = 0;
  hitsConfirmed = 0;

  /**
   * Shots fired but not yet confirmed hit or miss.
   *
   * Not cosmetic: it is the client-visible measure of how long a hitmarker
   * takes to come back, which is the number that decides whether the gun feels
   * responsive on a bad connection.
   */
  private tracerCounter = 0;

  private take<T extends { active: boolean; life: number }>(pool: T[]): T {
    let oldest = pool[0]!;
    for (let i = 0; i < pool.length; i++) {
      const e = pool[i]!;
      if (!e.active) return e;
      if (e.life < oldest.life) oldest = e;
    }
    // Everything is live: recycle the one closest to expiring. Dropping the
    // NEWEST would hide the shot the player just took, which is the one that
    // matters most.
    return oldest;
  }

  muzzleFlash(
    x: number,
    y: number,
    z: number,
    dirX: number,
    dirY: number,
    dirZ: number,
    local: boolean,
  ): void {
    const f = this.take(this.flashes);
    f.active = true;
    f.x = x;
    f.y = y;
    f.z = z;
    f.dirX = dirX;
    f.dirY = dirY;
    f.dirZ = dirZ;
    f.local = local;
    f.life = 1;
    f.decayPerSec = 1 / Math.max(0.001, feel.view.flashSeconds);
  }

  /**
   * A tracer, if this shot draws one.
   *
   * Only a fraction of rounds get one — every round leaving a visible streak is
   * a laser show, and it also blows the accent-pixel budget in
   * `docs/art-direction.md` the moment the grade goes in. The choice is made
   * from the shot index rather than randomly so a burst looks the same twice.
   */
  tracer(
    x: number,
    y: number,
    z: number,
    dirX: number,
    dirY: number,
    dirZ: number,
    distance: number,
    shotIndex: number,
  ): void {
    this.tracerCounter++;
    const fraction = feel.view.tracerFraction;
    if (fraction < 1) {
      const every = Math.max(1, Math.round(1 / Math.max(0.001, fraction)));
      if (shotIndex % every !== 0) return;
    }
    const t = this.take(this.tracers);
    t.active = true;
    t.x = x;
    t.y = y;
    t.z = z;
    t.dirX = dirX;
    t.dirY = dirY;
    t.dirZ = dirZ;
    t.travelled = 0;
    t.distance = distance;
    t.life = 1;
    t.decayPerSec = 1 / Math.max(0.001, feel.view.tracerSeconds);
  }

  impact(
    x: number,
    y: number,
    z: number,
    nx: number,
    ny: number,
    nz: number,
    material: number,
  ): void {
    const i = this.take(this.impacts);
    i.active = true;
    i.x = x;
    i.y = y;
    i.z = z;
    i.nx = nx;
    i.ny = ny;
    i.nz = nz;
    i.material = material;
    i.life = 1;
    i.decayPerSec = 1 / Math.max(0.001, feel.view.impactSeconds);
  }

  confirmHit(headshot: boolean, killed: boolean): void {
    this.hitsConfirmed++;
    this.hitmarker = feel.view.hitmarkerSeconds;
    this.hitmarkerHeadshot = headshot;
    if (killed) this.killmarker = feel.view.killmarkerSeconds;
  }

  tookDamage(dirYaw: number): void {
    const m = this.take(this.damageMarks as unknown as { active: boolean; life: number }[]) as
      unknown as DamageMark;
    m.active = true;
    m.dirYaw = dirYaw;
    m.life = 1;
    m.decayPerSec = 1 / Math.max(0.001, feel.view.damageIndicatorSeconds);
    this.hurtFlash = feel.view.hurtFlashSeconds;
  }

  /** Advance every pool by `dt` seconds. Called once per rendered frame. */
  update(dt: number): void {
    const speed = feel.view.tracerSpeed;
    for (let i = 0; i < this.flashes.length; i++) {
      const f = this.flashes[i]!;
      if (!f.active) continue;
      f.life -= f.decayPerSec * dt;
      if (f.life <= 0) f.active = false;
    }
    for (let i = 0; i < this.tracers.length; i++) {
      const t = this.tracers[i]!;
      if (!t.active) continue;
      t.travelled += speed * dt;
      t.life -= t.decayPerSec * dt;
      // Retired when the round ARRIVES, not when its timer runs out. Clamping
      // `travelled` to `distance` left the streak parked on the impact point
      // for the rest of `tracerSeconds` — a static beam stuck to a wall, which
      // is the third way these read as buggy. The impact effect takes over from
      // here; that is what marks where the round went.
      if (t.life <= 0 || t.travelled >= t.distance) t.active = false;
    }
    for (let i = 0; i < this.impacts.length; i++) {
      const p = this.impacts[i]!;
      if (!p.active) continue;
      p.life -= p.decayPerSec * dt;
      if (p.life <= 0) p.active = false;
    }
    for (let i = 0; i < this.damageMarks.length; i++) {
      const m = this.damageMarks[i]!;
      if (!m.active) continue;
      m.life -= m.decayPerSec * dt;
      if (m.life <= 0) m.active = false;
    }
    if (this.hitmarker > 0) this.hitmarker = Math.max(0, this.hitmarker - dt);
    if (this.killmarker > 0) this.killmarker = Math.max(0, this.killmarker - dt);
    if (this.hurtFlash > 0) this.hurtFlash = Math.max(0, this.hurtFlash - dt);
  }

  reset(): void {
    for (const f of this.flashes) f.active = false;
    for (const t of this.tracers) t.active = false;
    for (const p of this.impacts) p.active = false;
    for (const m of this.damageMarks) m.active = false;
    this.hitmarker = 0;
    this.killmarker = 0;
    this.hurtFlash = 0;
    this.shotsFired = 0;
    this.hitsConfirmed = 0;
  }
}

export const effects = new Effects();
