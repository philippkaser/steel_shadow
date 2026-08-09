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

import { IMPACT_MATERIAL, hash32 } from "@steel/shared";
import { feel } from "../feel/config.ts";

export const MAX_FLASHES = 16;
export const MAX_TRACERS = 64;
export const MAX_IMPACTS = 64;
export const MAX_DAMAGE_MARKS = 8;
/**
 * An impact is now FOUR things, so the pools it feeds are sized off it.
 *
 * It used to be one quad. `docs/art-direction.md` §4 point 2 makes the argument
 * for why that could never work — "blood must be sold by MOTION; the spray
 * particle at the moment of impact is the hit feedback, the decal is just
 * residue" — and the same is true of concrete. A mark on a wall is what is left
 * over; the event is the burst, the debris and the dust, and none of those
 * existed.
 *
 * 24 debris per pool at up to 12 pieces per impact is two overlapping impacts
 * before recycling starts, which at 250 RPM is 0.5 s of fire.
 */
export const MAX_BURSTS = 24;
export const MAX_DEBRIS = 192;
export const MAX_DUST = 48;
/** One live beam per player in a raid, and no more — see `Beam`. */
export const MAX_BEAMS = 8;
/**
 * The shooter id the local player's own beam carries.
 *
 * Zero is not a valid entity id, so it is free to mean "mine". Here rather than
 * in the loop because the RENDER layer needs it too — a local beam is drawn
 * from the viewmodel muzzle and a remote one from where its owner is standing.
 */
export const LOCAL_BEAM_SHOOTER = 0;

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
  /**
   * True for the local player's own round — drawn from the viewmodel muzzle.
   *
   * The same flag the muzzle flash carries and for a stronger reason: a flash
   * anchored at the eye is a bright quad on the near plane, but a TRACER
   * anchored at the eye lies exactly along the view ray and projects to a
   * single point at the crosshair. See `render/localMuzzle.ts`.
   */
  local: boolean;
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

/**
 * The momentary flash at the point of impact. Short, bright, billboarded.
 *
 * Luminance, not accent: art-direction §4's five places do not include "a round
 * hitting a wall", and putting this on the accent layer would make it a sixth
 * colour rather than making it brighter (CLAUDE.md is explicit). It is
 * near-white, which the budget metric ignores anyway — S>0.45 AND V>0.45, and
 * white-hot fails the first test.
 */
export interface Burst {
  active: boolean;
  x: number;
  y: number;
  z: number;
  /**
   * The surface normal, kept so the render layer can hold the quad CLEAR of
   * the surface it came off.
   *
   * A billboard faces the camera, so a quad centred on a wall is half inside
   * that wall and z-fails away — which is why the burst and the dust were
   * invisible in every capture while their pools said they were live. Two
   * centimetres of offset is enough for a decal, which is flat against the
   * surface, and nowhere near enough for a 90 cm billboard.
   */
  nx: number;
  ny: number;
  nz: number;
  life: number;
  decayPerSec: number;
  /** Scale multiplier from the material — metal throws more light than flesh. */
  size: number;
}

/**
 * One piece of debris: a spark off metal, a chip off concrete, blood off a
 * player. Integrated with gravity, stretched along its own velocity.
 *
 * `blood` is the one flag that changes which mesh draws it, because blood is
 * the one kind that is allowed a hue and therefore the one kind that goes on
 * the accent layer. Everything else is luminance.
 */
export interface Debris {
  active: boolean;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  life: number;
  decayPerSec: number;
  size: number;
  blood: boolean;
}

/** The expanding dust cloud. Dim, slow, and the longest-lived of the four. */
export interface Dust {
  active: boolean;
  x: number;
  y: number;
  z: number;
  /** Surface normal — see `Burst`. The dust GROWS, so it needs this most. */
  nx: number;
  ny: number;
  nz: number;
  life: number;
  decayPerSec: number;
  size: number;
}

/**
 * A live discharge beam, one per shooter.
 *
 * ── Why this is a LEVEL and not a stream of events ───────────────────────────
 *
 * Every other thing in this file is an event with a decay: it is spawned, it
 * fades, it dies. A beam is not — it is a continuous thing that exists for two
 * and a half seconds, and modelling it as 75 overlapping tracers would be 75
 * accent-coloured quads in flight at once (the colour budget says no, loudly)
 * and would flicker wherever a tick was dropped.
 *
 * So a beam is keyed on the SHOOTER and refreshed rather than spawned: each
 * arriving sample updates the endpoint and pushes the expiry out by a few
 * ticks. A missing snapshot shortens it by nothing visible; the trigger being
 * released ends it after the grace, which is the same instant the last sample
 * would have arrived anyway.
 *
 * `life` here is a REFRESH countdown in seconds, not a fade. The beam is at
 * full brightness for the whole of its existence — an energy weapon that dims
 * between ticks is an energy weapon with a frame-rate problem.
 */
export interface Beam {
  active: boolean;
  /** Entity id of the shooter. 0 is the local player's own beam. */
  shooter: number;
  x: number;
  y: number;
  z: number;
  dirX: number;
  dirY: number;
  dirZ: number;
  /** Metres from muzzle to whatever stopped it. */
  distance: number;
  /** Seconds until this beam is considered over. Refreshed by every sample. */
  life: number;
  /** Seconds since it caught, for the flare-on at the start. */
  age: number;
}

/**
 * The amp winding up: a point of light at the muzzle that grows with charge.
 *
 * Local only. A remote player's charge is not replicated — it is 22 ticks of a
 * state nobody else can act on, and the thing that DOES need to be legible to
 * an enemy is the discharge itself, which is unmissable.
 */
export interface Charge {
  /** 0..1. Zero means nothing is charging. */
  amount: number;
  /** World-space muzzle position and direction, refreshed each frame. */
  x: number;
  y: number;
  z: number;
  dirX: number;
  dirY: number;
  dirZ: number;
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
    local: false,
  };
}

function makeBurst(): Burst {
  return { active: false, x: 0, y: 0, z: 0, nx: 0, ny: 1, nz: 0, life: 0, decayPerSec: 1, size: 1 };
}

function makeDebris(): Debris {
  return {
    active: false,
    x: 0,
    y: 0,
    z: 0,
    vx: 0,
    vy: 0,
    vz: 0,
    life: 0,
    decayPerSec: 1,
    size: 1,
    blood: false,
  };
}

function makeDust(): Dust {
  return { active: false, x: 0, y: 0, z: 0, nx: 0, ny: 1, nz: 0, life: 0, decayPerSec: 1, size: 1 };
}

function makeBeam(): Beam {
  return {
    active: false,
    shooter: -1,
    x: 0,
    y: 0,
    z: 0,
    dirX: 0,
    dirY: 0,
    dirZ: -1,
    distance: 0,
    life: 0,
    age: 0,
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
  readonly bursts: Burst[] = Array.from({ length: MAX_BURSTS }, makeBurst);
  readonly debris: Debris[] = Array.from({ length: MAX_DEBRIS }, makeDebris);
  readonly dust: Dust[] = Array.from({ length: MAX_DUST }, makeDust);
  readonly beams: Beam[] = Array.from({ length: MAX_BEAMS }, makeBeam);
  /** The local player's amp, winding up. See `Charge`. */
  readonly charge: Charge = {
    amount: 0,
    x: 0,
    y: 0,
    z: 0,
    dirX: 0,
    dirY: 0,
    dirZ: -1,
  };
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

  /**
   * Monotonic, and it has to be.
   *
   * CLAUDE.md: "A derived random value must be keyed on something MONOTONIC."
   * The cone bug it is describing was `hash32(seed, shotIndex)` where
   * `shotIndex` reset every burst, so every burst drew the identical sequence.
   * Keying debris on the piece index alone would be the same mistake with a
   * more visible symptom: every impact in the game throwing its material in the
   * same twelve directions.
   */
  private debrisSeed = 0;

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
    local: boolean,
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
    t.local = local;
  }

  /**
   * A round arriving. Four effects, not one.
   *
   * The decal is the residue; the burst, the debris and the dust are the event.
   * Which of them fire, and how hard, is the only place the material actually
   * matters visually — art-direction gives no impact palette because there
   * isn't one to give, so the differences are all in BEHAVIOUR:
   *
   *  - Concrete throws a lot of dust and a few dull chips. No spark.
   *  - Metal throws sparks and almost no dust — bright, fast, gravity-bound.
   *  - Flesh throws blood, which is the one hue on this list, and nothing else.
   *    art-direction §4: the spray at the moment of impact IS the hit feedback,
   *    the decal is just residue. It still is not the only channel — the
   *    hitmarker and the ping carry that, per the same section.
   */
  impact(
    x: number,
    y: number,
    z: number,
    nx: number,
    ny: number,
    nz: number,
    material: number,
  ): void {
    const v = feel.view;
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

    const flesh = material === IMPACT_MATERIAL.Flesh;
    const metal = material === IMPACT_MATERIAL.Metal;

    // The burst. Smallest on flesh, which does not spark.
    const b = this.take(this.bursts);
    b.active = true;
    b.x = x + nx * 0.02;
    b.y = y + ny * 0.02;
    b.z = z + nz * 0.02;
    b.nx = nx;
    b.ny = ny;
    b.nz = nz;
    b.size = flesh ? v.impactBurstFleshMult : metal ? v.impactBurstMetalMult : 1;
    b.life = 1;
    b.decayPerSec = 1 / Math.max(0.001, v.impactBurstSeconds);

    // Debris. Thrown into the hemisphere around the surface normal, which is
    // where material actually comes off — spraying it along the incoming ray
    // sends half of it into the wall.
    const count = Math.round(
      v.impactDebrisCount * (flesh ? v.bloodSprayCountMult : metal ? v.impactDebrisMetalMult : 1),
    );
    const speed = flesh ? v.bloodSpraySpeed : v.impactDebrisSpeed * (metal ? 1.35 : 1);
    for (let k = 0; k < count; k++) {
      const d = this.take(this.debris);
      d.active = true;
      d.x = b.x;
      d.y = b.y;
      d.z = b.z;
      // A cone around the normal. `hash32` rather than `Math.random` so a
      // recorded impact replays identically and the spread is testable —
      // `this.debrisSeed` is monotonic, which CLAUDE.md requires of anything a
      // derived random is keyed on. Keying it on `k` alone would give every
      // impact in the game the same twelve directions.
      const h1 = hash32(this.debrisSeed, k, 0x51ed);
      const h2 = hash32(this.debrisSeed, k, 0x2f9d);
      const h3 = hash32(this.debrisSeed, k, 0x7c1b);
      const u1 = h1 / 4294967296;
      const u2 = h2 / 4294967296;
      const u3 = h3 / 4294967296;
      // Cosine-ish hemisphere: `spread` at 1 is the full hemisphere, at 0 it is
      // straight back down the normal.
      const spread = flesh ? v.bloodSpraySpread : v.impactDebrisSpread;
      const theta = u1 * 6.283185307179586;
      const sinPhi = Math.sqrt(u2) * spread;
      const cosPhi = Math.sqrt(Math.max(0, 1 - sinPhi * sinPhi));
      // Build a basis around the normal. Any perpendicular will do — the
      // azimuth is random, so the choice of tangent cannot bias the result.
      const ax = Math.abs(nx) < 0.9 ? 1 : 0;
      const ay = Math.abs(nx) < 0.9 ? 0 : 1;
      let tx = ay * nz - 0 * ny;
      let ty = 0 * nx - ax * nz;
      let tz = ax * ny - ay * nx;
      const tl = Math.hypot(tx, ty, tz) || 1;
      tx /= tl;
      ty /= tl;
      tz /= tl;
      const bx = ny * tz - nz * ty;
      const by = nz * tx - nx * tz;
      const bz = nx * ty - ny * tx;
      const ct = Math.cos(theta) * sinPhi;
      const st = Math.sin(theta) * sinPhi;
      // Speed varies per piece; a burst where everything travels the same
      // distance reads as a firework rather than as material coming off.
      const s = speed * (0.45 + u3 * 0.55);
      d.vx = (nx * cosPhi + tx * ct + bx * st) * s;
      d.vy = (ny * cosPhi + ty * ct + by * st) * s;
      d.vz = (nz * cosPhi + tz * ct + bz * st) * s;
      d.blood = flesh;
      d.size = (flesh ? v.bloodSpraySize : v.impactDebrisSize) * (0.6 + u3 * 0.8);
      d.life = 1;
      d.decayPerSec =
        1 / Math.max(0.001, (flesh ? v.bloodSpraySeconds : v.impactDebrisSeconds) * (0.7 + u2 * 0.6));
    }
    this.debrisSeed++;

    // Dust. Hard surfaces only — a body does not produce a cloud of concrete.
    if (!flesh) {
      const p = this.take(this.dust);
      p.active = true;
      p.x = b.x;
      p.y = b.y;
      p.z = b.z;
      p.nx = nx;
      p.ny = ny;
      p.nz = nz;
      p.size = metal ? v.impactDustMetalMult : 1;
      p.life = 1;
      p.decayPerSec = 1 / Math.max(0.001, v.impactDustSeconds);
    }
  }

  /**
   * One sample of a discharge beam has arrived. Refresh, don't spawn.
   *
   * Keyed on the shooter, so a beam is a single object for its whole life
   * however many ticks feed it — see `Beam` for why that is not the same shape
   * as everything else in this file.
   */
  beam(
    shooter: number,
    x: number,
    y: number,
    z: number,
    dirX: number,
    dirY: number,
    dirZ: number,
    distance: number,
  ): void {
    let b: Beam | null = null;
    for (let i = 0; i < this.beams.length; i++) {
      const candidate = this.beams[i]!;
      if (candidate.active && candidate.shooter === shooter) {
        b = candidate;
        break;
      }
    }
    if (b === null) {
      b = this.take(this.beams);
      b.shooter = shooter;
      b.age = 0;
    }
    b.active = true;
    b.x = x;
    b.y = y;
    b.z = z;
    b.dirX = dirX;
    b.dirY = dirY;
    b.dirZ = dirZ;
    b.distance = distance;
    // The grace is what makes a dropped snapshot invisible. Three ticks: long
    // enough to ride out ordinary loss, short enough that the beam ends when
    // the amp does rather than trailing after it.
    b.life = feel.view.beamHoldSeconds;
  }

  /** Kill a beam outright, on the tick its amp runs dry. */
  endBeam(shooter: number): void {
    for (let i = 0; i < this.beams.length; i++) {
      const b = this.beams[i]!;
      if (b.active && b.shooter === shooter) b.active = false;
    }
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
    for (let i = 0; i < this.bursts.length; i++) {
      const b = this.bursts[i]!;
      if (!b.active) continue;
      b.life -= b.decayPerSec * dt;
      if (b.life <= 0) b.active = false;
    }
    // Debris is the only pool with its own integration. Gravity and drag, in
    // honest units — m/s² and 1/s — because "0.94 per frame" is a number that
    // means something different on every machine, which is the whole of §22.4.
    const gravity = feel.view.impactDebrisGravity;
    const dragK = Math.exp(-feel.view.impactDebrisDragPerSec * dt);
    for (let i = 0; i < this.debris.length; i++) {
      const d = this.debris[i]!;
      if (!d.active) continue;
      d.vy -= gravity * dt;
      d.vx *= dragK;
      d.vy *= dragK;
      d.vz *= dragK;
      d.x += d.vx * dt;
      d.y += d.vy * dt;
      d.z += d.vz * dt;
      d.life -= d.decayPerSec * dt;
      if (d.life <= 0) d.active = false;
    }
    for (let i = 0; i < this.dust.length; i++) {
      const p = this.dust[i]!;
      if (!p.active) continue;
      p.life -= p.decayPerSec * dt;
      if (p.life <= 0) p.active = false;
    }
    // Beams count DOWN a refresh window rather than fading: `life` is "seconds
    // until we conclude this beam is over", pushed back by every arriving
    // sample. `age` only ever rises, and drives the flare at the moment it
    // catches.
    for (let i = 0; i < this.beams.length; i++) {
      const b = this.beams[i]!;
      if (!b.active) continue;
      b.life -= dt;
      b.age += dt;
      if (b.life <= 0) b.active = false;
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
    for (const b of this.bursts) b.active = false;
    for (const d of this.debris) d.active = false;
    for (const p of this.dust) p.active = false;
    for (const b of this.beams) b.active = false;
    for (const m of this.damageMarks) m.active = false;
    this.charge.amount = 0;
    this.hitmarker = 0;
    this.killmarker = 0;
    this.hurtFlash = 0;
    this.shotsFired = 0;
    this.hitsConfirmed = 0;
  }
}

export const effects = new Effects();
