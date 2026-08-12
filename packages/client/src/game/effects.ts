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

import { EXPLOSION_KIND, IMPACT_MATERIAL, hash32 } from "@steel/shared";
import { feel } from "../feel/config.ts";
import type { DecalPlacement } from "./decals.ts";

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
 *
 * The debris pool is sized off the EXPLOSION rather than off the rifle round,
 * because a blast throws two populations out of it — slow shrapnel and fast
 * sparks — and the biggest one in the game is a 7.5 m barrel at 9 + 16 pieces
 * per metre, which is 188. 320 leaves a barrel chaining into a second barrel
 * without eating the rounds being fired at it. Bursts likewise: an explosion is
 * two of them now (fireball plus core), so a chain of four is eight.
 */
export const MAX_BURSTS = 32;
export const MAX_DEBRIS = 320;
/**
 * Dust, and the smoke clouds that share the pool with it.
 *
 * A cloud is drawn as continuously refreshed dust rather than as its own mesh,
 * and that is a correction rather than a design: a separate instanced mesh for
 * it did not rasterise at all — see §28.5 — while this pool has been drawing
 * every impact since M2. It is also honest. Smoke IS dust that lasts, it wants
 * exactly the same billboard, the same texture and the same growth curve, and
 * routing it here means one draw call for every particulate in the frame.
 */
export const MAX_DUST = 220;
/** One live beam per player in a raid, and no more — see `Beam`. */
export const MAX_BEAMS = 8;
/**
 * Electrical arcs — the discharge weapon's own particle.
 *
 * Sized off what a single ARC-90 can have live at once: it throws them at
 * `beamArcHz` from both ends of the beam for the whole discharge, and each one
 * lives `beamArcSeconds`. At 26 Hz × 2 ends × 0.09 s that is under five, so 48
 * covers two people discharging at each other with the wind-up arcs on top.
 */
export const MAX_ARCS = 48;
/**
 * Explosions on screen at once, and smoke clouds.
 *
 * An explosion is a SHOCKWAVE plus a fireball plus everything it throws, and
 * the things it throws come out of the pools that already exist — the debris,
 * the dust, the arcs. Only the two parts nothing else draws are pooled here.
 *
 * Eight is a swarm going off in sequence. Four clouds is two smokes overlapping
 * with two more thrown before they clear, which is as many as a 12-minute raid
 * with two of these on the belt can produce.
 */
export const MAX_EXPLOSIONS = 8;
export const MAX_SMOKE = 4;

/** Hoisted so the hot path is a compare against a number, not a property read. */
const EXPLOSION_KIND_ARC = EXPLOSION_KIND.Arc;

/** How long the core counter stays lit after looting some. Seconds. */
const CORE_FLASH_SECONDS = 0.9;
const EXPLOSION_KIND_SMOKE = EXPLOSION_KIND.Smoke;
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

/**
 * The mark a round leaves — the part that PERSISTS.
 *
 * Everything here except `material`, `burn` and the timers is a
 * `DecalPlacement` (see `decals.ts`): a position, a normal and a tangent in the
 * space of whatever was hit, plus half-extents already clipped to that
 * surface's face. `owner` is 0 for static geometry and an entity id for a
 * physics prop, and it is the whole of what stops a bullet hole hanging in the
 * air after somebody shoves the crate it is on.
 *
 * `active` and `hasDecal` are separate flags on purpose. An impact on a PLAYER
 * still has to fire its burst, its blood and its hitmarker; what it must not do
 * is leave a chip floating where that player used to be standing.
 */
export interface Impact {
  active: boolean;
  /** World position of the ARRIVAL — what the burst, debris and dust use. */
  x: number;
  y: number;
  z: number;
  nx: number;
  ny: number;
  nz: number;
  material: number;
  /** A beam did this: it scorches rather than chips. See `IMPACT_FLAG.Burn`. */
  burn: boolean;
  life: number;
  decayPerSec: number;
  /** False when nothing was found to stick a mark to — a body, or open air. */
  hasDecal: boolean;
  /** Decal frame, in owner space. See `decals.ts`. */
  owner: number;
  dx: number;
  dy: number;
  dz: number;
  dnx: number;
  dny: number;
  dnz: number;
  dtx: number;
  dty: number;
  dtz: number;
  halfU: number;
  halfV: number;
}

/**
 * One electrical arc — a short filament that snaps out of something and dies.
 *
 * The ARC-90's particle, and the reason it reads as a discharge rather than as
 * a light being switched on. It is a filament rather than a spark because the
 * two say different things: a spark is material coming off, an arc is current
 * finding a path, and the weapon that leaves scorch marks wants the second one.
 *
 * `local` has the same meaning it has on `MuzzleFlash` and for the same reason:
 * the local player's beam is reported from the EYE, and an arc drawn at the eye
 * is inside the near plane. A local arc is drawn from the viewmodel muzzle, and
 * the offsets below are relative to whichever origin applies.
 */
export interface Arc {
  active: boolean;
  /** Origin, world space. Ignored when `local` — the muzzle is used instead. */
  x: number;
  y: number;
  z: number;
  /** Offset from that origin to where the filament starts, metres. */
  ox: number;
  oy: number;
  oz: number;
  /** The filament's direction and length. */
  dirX: number;
  dirY: number;
  dirZ: number;
  length: number;
  width: number;
  life: number;
  decayPerSec: number;
  local: boolean;
}

/**
 * An explosion, as the two things nothing else in this file draws.
 *
 * Everything ELSE an explosion produces already exists: the debris pool throws
 * the shrapnel, the dust pool grows the smoke column, the arc pool carries the
 * electrical ones, and the burst pool is the flash. That is the point — an
 * explosion is not a new particle system, it is a large `impact()` with a
 * shockwave on it, and building it that way is what keeps the draw-call count
 * flat when one goes off.
 *
 * What is genuinely new is the FRONT: a ring that expands to the blast's real
 * radius and thins as it goes. It is the only part that tells the player how
 * big the thing was, which for a weapon that kills round corners is the
 * difference between learning the radius and guessing it.
 */
export interface Explosion {
  active: boolean;
  x: number;
  y: number;
  z: number;
  /** The blast's real radius in metres — off the wire, not invented here. */
  radius: number;
  /** `EXPLOSION_KIND`. Decides the colour ramp and the debris mix. */
  kind: number;
  /** 1 at the flash, 0 when the front has reached `radius`. */
  life: number;
  decayPerSec: number;
}

/**
 * A smoke cloud: a volume, not an event.
 *
 * The same shape of thing as `Beam` — it is a LEVEL that exists for eight
 * seconds, and modelling it as a stream of puffs would be a stream of puffs.
 * It grows to its radius, sits, and thins out, and the render layer scatters a
 * fixed set of billboards through it deterministically so the cloud does not
 * boil.
 */
export interface Smoke {
  active: boolean;
  x: number;
  y: number;
  z: number;
  radius: number;
  /** Seconds since it popped. Drives both the growth and the dispersal. */
  age: number;
  /** Total seconds it lasts. */
  duration: number;
  /** Deterministic per-cloud seed, so its puffs are the same on every client. */
  seed: number;
  /** Carried remainder of the puff emission clock. See `emitSmoke`. */
  emitCredit: number;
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
  /**
   * This puff belongs to a SMOKE CLOUD rather than to an impact.
   *
   * The same pool, the same billboard, the same texture — and a different job,
   * which the render layer has to be told about because it is expressed
   * entirely in alpha. Impact dust is a hint that something was struck: it
   * puffs to full at once and thins on a `life²` curve, because a wall chip
   * that hung around opaque would be a wall chip you could hide behind.
   *
   * A smoke grenade is the opposite. Its whole function is that you CANNOT see
   * through it, and `life²` gets a puff to a quarter opacity halfway through
   * its life, so a cloud built out of impact dust is a grey tint over a room
   * everybody can still shoot across. It holds near-full and then goes.
   *
   * One boolean and one pool, drawn into two MESHES — exactly the shape
   * `Debris.blood` already has, and for the same reason. The pool is shared
   * because a puff is a puff and the emitters, the growth and the billboard are
   * identical; the meshes are separate because the two want different VALUES
   * and an `InstancedMesh` has one material.
   *
   * That value difference is not a detail. Impact dust is rock catching light,
   * near-`bone`, and at a smoke screen's opacity that same colour is a glowing
   * white cloud — fog lit from inside, and the brightest thing in a frame whose
   * whole palette is crushed at the dark end (art-direction §2). Smoke is `ash`.
   */
  smoke: boolean;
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
/**
 * What a beam LOOKS like. Not what it does — the sim does not have beams.
 *
 * `Beam` is the right machine for anything that is a standing line refreshed
 * every frame rather than an event: an emitter, a direction, a distance and a
 * grace period. That machine was reused for the mine's tripwire and the reuse
 * went one step too far, because it took the ARC-90's *appearance* with it — a
 * 1.35 m amber column coming out of a 16 cm canister, drawn in the same accent
 * as the weapon that kills six people through a wall.
 *
 * So the geometry stays shared and the look forks here, at one field. A third
 * style is a third case in `useCombatFrame` and a pair of constants.
 */
export const BEAM_STYLE = {
  /** The ARC-90. A hot core in a wide sheath, with flares at both ends. */
  Discharge: 0,
  /** The TW-1's tripwire. One thin line, a lamp at the mine, a dot where it
   *  lands. Nearly missable on purpose — a trap you cannot miss is a wall. */
  Tripwire: 1,
} as const;

export interface Beam {
  active: boolean;
  /** `BEAM_STYLE`. Decides the meshes, the width and the accent. */
  style: number;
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
  /**
   * Seconds since this wind-up started.
   *
   * A CLOCK, not the charge fraction, because the ring's spin and the core's
   * flicker are rates rather than positions — driving either off `amount` would
   * make them stop the instant the charge plateaued, which is exactly when the
   * player is waiting hardest for something to be happening.
   */
  age: number;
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
  return {
    active: false, x: 0, y: 0, z: 0, nx: 0, ny: 1, nz: 0,
    life: 0, decayPerSec: 1, size: 1,
  };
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
  return {
    active: false, x: 0, y: 0, z: 0, nx: 0, ny: 1, nz: 0,
    life: 0, decayPerSec: 1, size: 1, smoke: false,
  };
}

function makeBeam(): Beam {
  return {
    active: false,
    style: BEAM_STYLE.Discharge,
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
    burn: false,
    life: 0,
    decayPerSec: 1,
    hasDecal: false,
    owner: 0,
    dx: 0,
    dy: 0,
    dz: 0,
    dnx: 0,
    dny: 1,
    dnz: 0,
    dtx: 1,
    dty: 0,
    dtz: 0,
    halfU: 0,
    halfV: 0,
  };
}

function makeExplosion(): Explosion {
  return { active: false, x: 0, y: 0, z: 0, radius: 1, kind: 0, life: 0, decayPerSec: 1 };
}

function makeSmoke(): Smoke {
  return { active: false, x: 0, y: 0, z: 0, radius: 1, age: 0, duration: 1, seed: 0, emitCredit: 0 };
}

function makeArc(): Arc {
  return {
    active: false,
    x: 0,
    y: 0,
    z: 0,
    ox: 0,
    oy: 0,
    oz: 0,
    dirX: 0,
    dirY: 1,
    dirZ: 0,
    length: 0,
    width: 0,
    life: 0,
    decayPerSec: 1,
    local: false,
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
  readonly arcs: Arc[] = Array.from({ length: MAX_ARCS }, makeArc);
  readonly explosions: Explosion[] = Array.from({ length: MAX_EXPLOSIONS }, makeExplosion);
  readonly smoke: Smoke[] = Array.from({ length: MAX_SMOKE }, makeSmoke);
  /** The local player's amp, winding up. See `Charge`. */
  readonly charge: Charge = {
    amount: 0,
    age: 0,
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
   * Arcs spawned since connect.
   *
   * A count rather than a live-pool size, and it is the difference between a
   * testable emitter and an untestable one: arcs live 90 ms and recycle, so
   * "how many are alive" is a rate times a lifetime and would hide the emitter
   * doubling with the frame rate. See `emitBeamArcs`.
   */
  arcsSpawned = 0;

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

  /** Carried remainder of the arc emission interval. See `emitBeamArcs`. */
  private arcClock = 0;
  /** The same, for the wind-up, whose rate rises with the charge. */
  private chargeArcCredit = 0;

  /**
   * Per-seeker trail state, keyed on entity id. See `seekerTrail`.
   *
   * A `Map` rather than a pool because seekers are named by the server and a
   * trail belongs to one of them: recycling the oldest slot — which is what
   * `take` does — would hand a seeker somebody else's previous position and
   * spray a frame of exhaust across the room between the two.
   */
  private readonly seekerTrails = new Map<
    number,
    { x: number; y: number; z: number; sparkCredit: number; puffCredit: number; seen: number }
  >();
  /** Bumped once per `update`. The seeker sweep's liveness test. */
  private frameStamp = 0;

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
    /** A beam did this. Scorches instead of chipping, and arcs. */
    burn = false,
    /** Where the lasting mark goes, or null for "leave none". See `decals.ts`. */
    decal: DecalPlacement | null = null,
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
    i.burn = burn;
    i.life = 1;
    i.decayPerSec = 1 / Math.max(0.001, feel.view.impactSeconds);
    i.hasDecal = decal !== null;
    if (decal !== null) {
      i.owner = decal.owner;
      i.dx = decal.x;
      i.dy = decal.y;
      i.dz = decal.z;
      i.dnx = decal.nx;
      i.dny = decal.ny;
      i.dnz = decal.nz;
      i.dtx = decal.tx;
      i.dty = decal.ty;
      i.dtz = decal.tz;
      i.halfU = decal.halfU;
      i.halfV = decal.halfV;
    }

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
    if (burn) b.size *= v.burnBurstMult;
    b.life = 1;
    b.decayPerSec = 1 / Math.max(0.001, v.impactBurstSeconds);

    // Debris. Thrown into the hemisphere around the surface normal, which is
    // where material actually comes off — spraying it along the incoming ray
    // sends half of it into the wall.
    //
    // A beam throws MORE and SLOWER: it is boring into the surface rather than
    // punching through it, so what comes off is a continuous shower of embers,
    // not a single crack of chips. Same pool, same integration — the material
    // changes an impact's proportions, never its palette.
    let count = Math.round(
      v.impactDebrisCount * (flesh ? v.bloodSprayCountMult : metal ? v.impactDebrisMetalMult : 1),
    );
    let speed = flesh ? v.bloodSpraySpeed : v.impactDebrisSpeed * (metal ? 1.35 : 1);
    if (burn && !flesh) {
      count = Math.round(count * v.burnDebrisMult);
      speed *= v.burnDebrisSpeedMult;
    }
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
    // A beam makes SMOKE rather than dust: bigger, and it lasts, because what
    // is coming off is the surface burning rather than shattering.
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
      // Dust off a wall thins; it is a hint, not a screen. See `Dust.smoke`.
      p.smoke = false;
      if (burn) p.size *= v.burnSmokeMult;
      p.life = 1;
      p.decayPerSec =
        1 / Math.max(0.001, v.impactDustSeconds * (burn ? v.burnSmokeSecondsMult : 1));
    }

    // The current finding a path out of what it is cutting. Two per arrival:
    // one is a spark with delusions, three is a cartoon.
    if (burn) this.arcBurst(x, y, z, nx, ny, nz, 2, false);
  }

  /**
   * Something went off.
   *
   * Kept deliberately thin: this spawns the shockwave and then leans on the
   * pools that already exist for everything else. A grenade throwing debris
   * through `this.debris` rather than through a bespoke system is what stops
   * an explosion costing four new instanced meshes and a second integrator, and
   * it is also why an explosion and a rifle round look like they belong to the
   * same game.
   *
   * `kind` is `EXPLOSION_KIND`, which says what it LOOKS like — fire, arc or
   * canister — and not what it did. The damage was applied on the server before
   * this message was written.
   */
  explosion(x: number, y: number, z: number, radius: number, kind: number): void {
    const v = feel.view;
    const e = this.take(this.explosions);
    e.active = true;
    e.x = x;
    e.y = y;
    e.z = z;
    e.radius = radius;
    e.kind = kind;
    e.life = 1;
    // Bigger blasts take longer to arrive, because the front travels at a
    // speed rather than filling a fixed time. That is one config number instead
    // of a per-throwable duration, and it makes a barrel visibly bigger than a
    // seeker without either of them being told how long to take.
    e.decayPerSec = Math.max(0.2, v.blastFrontSpeed / Math.max(0.5, radius));

    if (kind === EXPLOSION_KIND_SMOKE) {
      const s = this.take(this.smoke as unknown as { active: boolean; life: number }[]) as
        unknown as Smoke;
      s.emitCredit = 0;
      s.active = true;
      s.x = x;
      s.y = y;
      s.z = z;
      s.radius = radius;
      s.age = 0;
      s.duration = v.smokeSeconds;
      s.seed = this.debrisSeed;
      this.debrisSeed++;
      return;
    }

    // The fireball, and the white-hot core inside it. Two quads, for the same
    // reason the muzzle flash is a three-stop ramp: a single-value flash reads
    // as a lamp switching on, and a small hard centre inside a wide soft one
    // reads as something detonating. The core dies first, which is the part the
    // eye actually reads as "that was violent".
    //
    // No normal to hold either off: an airburst is not attached to a surface,
    // so it is a billboard hanging in space and the offset would push it
    // sideways.
    const fire = radius * v.blastFlashPerMetre;
    const fireSeconds = v.impactBurstSeconds * 2.2;
    for (const [size, seconds] of [
      [fire, fireSeconds],
      [fire * v.blastCoreFrac, fireSeconds * v.blastCoreSecondsFrac],
    ] as const) {
      const b = this.take(this.bursts);
      b.active = true;
      b.x = x;
      b.y = y;
      b.z = z;
      b.nx = 0;
      b.ny = 0;
      b.nz = 0;
      b.size = size;
      b.life = 1;
      b.decayPerSec = 1 / Math.max(0.001, seconds);
    }

    // Shrapnel and sparks, scaled by the radius so a barrel throws more than a
    // seeker. Two populations out of one pool: the slow heavy one is what the
    // blast threw, the fast light one is the blast coming apart. One population
    // reads as gravel however many of it there are.
    //
    // Thrown into a full SPHERE rather than a hemisphere: an explosion has no
    // surface to come off, which is exactly the difference between this and
    // `impact`.
    this.blastDebris(
      x, y, z,
      Math.round(v.blastDebrisPerMetre * radius),
      v.blastDebrisSpeed,
      v.blastDebrisSeconds,
      v.impactDebrisSize,
    );
    this.blastDebris(
      x, y, z,
      Math.round(v.blastSparkPerMetre * radius),
      v.blastSparkSpeed,
      v.blastSparkSeconds,
      v.impactDebrisSize * 0.55,
    );

    // The column of smoke it leaves. A STACK of puffs, each one higher, bigger,
    // slower and later than the one below — which is what a column is, and what
    // one disc at the centre never was. Still the dust pool, still no new mesh.
    const puffs = Math.max(1, Math.round(v.blastSmokePuffs));
    for (let k = 0; k < puffs; k++) {
      const t = puffs === 1 ? 0 : k / (puffs - 1);
      const u = hash32(this.debrisSeed, k, 0x6ad1) / 4294967296;
      const p = this.take(this.dust);
      p.active = true;
      // Scattered off the axis by a fraction of the radius, so the column has a
      // width rather than being a totem pole of concentric discs.
      const theta = (hash32(this.debrisSeed, k, 0x1b93) / 4294967296) * 6.283185307179586;
      const off = radius * 0.22 * t;
      p.x = x + Math.cos(theta) * off;
      p.y = y + radius * v.blastSmokeRisePerMetre * t;
      p.z = z + Math.sin(theta) * off;
      p.nx = 0;
      p.ny = 1;
      p.nz = 0;
      p.size = radius * v.blastSmokePerMetre * (0.55 + t * 0.75);
      // Debris dust off a blast, not a smoke SCREEN — it has to clear fast
      // enough that the thing you just blew up is visible again.
      p.smoke = false;
      p.life = 1;
      p.decayPerSec =
        1 / Math.max(0.001, v.blastSmokeSeconds * (0.6 + t * 0.7) * (0.8 + u * 0.4));
    }
    this.debrisSeed++;

    // An electrical blast arcs; an incendiary one does not.
    if (kind === EXPLOSION_KIND_ARC) this.arcBurst(x, y, z, 0, 1, 0, 5, false);
  }

  /**
   * One population of blast debris. Shared by the shrapnel and the sparks.
   *
   * Split out because the two differ only in count, speed, lifetime and size —
   * which is the definition of the same effect twice, and writing it twice is
   * how the two silently drift into being two effects.
   */
  private blastDebris(
    x: number,
    y: number,
    z: number,
    count: number,
    speed: number,
    seconds: number,
    size: number,
  ): void {
    for (let k = 0; k < count; k++) {
      const d = this.take(this.debris);
      const u1 = hash32(this.debrisSeed, k, 0x2c19) / 4294967296;
      const u2 = hash32(this.debrisSeed, k, 0x9b7f) / 4294967296;
      const u3 = hash32(this.debrisSeed, k, 0x40a3) / 4294967296;
      const theta = u1 * 6.283185307179586;
      const cosPhi = u2 * 2 - 1;
      const sinPhi = Math.sqrt(Math.max(0, 1 - cosPhi * cosPhi));
      const s = speed * (0.4 + u3 * 0.9);
      d.active = true;
      d.x = x;
      d.y = y;
      d.z = z;
      d.vx = Math.cos(theta) * sinPhi * s;
      d.vy = cosPhi * s + s * 0.25;
      d.vz = Math.sin(theta) * sinPhi * s;
      d.blood = false;
      d.size = size * (0.8 + u3 * 1.2);
      d.life = 1;
      d.decayPerSec = 1 / Math.max(0.001, seconds * (0.6 + u2 * 0.8));
    }
    this.debrisSeed++;
  }

  /**
   * A mark, and nothing else.
   *
   * The residue without the event. `impact()` is a burst, twelve pieces of
   * debris, a dust cloud and a mark, which is right for a round ARRIVING and
   * wrong thirty times a second for a beam that is already there — it empties
   * every pool in the game and buries everyone else's rounds. But throttling
   * the whole event also throttles the mark, and the mark is the one part that
   * should be continuous: a beam CUTS, and what a cut looks like is an
   * unbroken trail of char rather than a dotted line of craters.
   *
   * So the event runs on its throttle and the mark runs every tick.
   */
  mark(burn: boolean, material: number, decal: DecalPlacement): void {
    const i = this.take(this.impacts);
    i.active = true;
    // The event fields still have to be filled: this record shares a pool with
    // full impacts, and a half-initialised one is a burst at the last impact's
    // position waiting for someone to read it.
    i.x = 0;
    i.y = 0;
    i.z = 0;
    i.nx = decal.nx;
    i.ny = decal.ny;
    i.nz = decal.nz;
    i.material = material;
    i.burn = burn;
    i.life = 1;
    i.decayPerSec = 1 / Math.max(0.001, feel.view.impactSeconds);
    i.hasDecal = true;
    i.owner = decal.owner;
    i.dx = decal.x;
    i.dy = decal.y;
    i.dz = decal.z;
    i.dnx = decal.nx;
    i.dny = decal.ny;
    i.dnz = decal.nz;
    i.dtx = decal.tx;
    i.dty = decal.ty;
    i.dtz = decal.tz;
    i.halfU = decal.halfU;
    i.halfV = decal.halfV;
  }

  /**
   * A handful of arcs snapping out of a point, into the hemisphere around `n`.
   *
   * Shares `debrisSeed` with the impact debris rather than keeping its own, for
   * the reason CLAUDE.md gives about monotonic keys: two derived-random systems
   * on two counters that both reset with a burst is two ways to get the same
   * sequence twice. One monotonic counter, incremented by whoever draws from it.
   */
  arcBurst(
    x: number,
    y: number,
    z: number,
    nx: number,
    ny: number,
    nz: number,
    count: number,
    local: boolean,
    /**
     * Run the filament INWARD — it starts out at arm's length and points back
     * at the origin.
     *
     * The whole of what makes a wind-up read as a wind-up. A discharge throws
     * current away from itself; an amp filling pulls it in, and the direction
     * is the only thing that says which of the two is happening. Same pool,
     * same particle, one flag.
     */
    inward = false,
  ): void {
    const v = feel.view;
    for (let k = 0; k < count; k++) {
      const a = this.take(this.arcs);
      const h1 = hash32(this.debrisSeed, k, 0x3b17);
      const h2 = hash32(this.debrisSeed, k, 0x6d05);
      const h3 = hash32(this.debrisSeed, k, 0x11c9);
      const u1 = h1 / 4294967296;
      const u2 = h2 / 4294967296;
      const u3 = h3 / 4294967296;
      // A full hemisphere around the normal — an arc goes where it likes, which
      // is the difference between it and the debris cone below.
      const theta = u1 * 6.283185307179586;
      const sinPhi = Math.sqrt(u2);
      const cosPhi = Math.sqrt(Math.max(0, 1 - sinPhi * sinPhi));
      const ax = Math.abs(nx) < 0.9 ? 1 : 0;
      const ay = Math.abs(nx) < 0.9 ? 0 : 1;
      let tx = ay * nz;
      let ty = -ax * nz;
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
      const dx = nx * cosPhi + tx * ct + bx * st;
      const dy = ny * cosPhi + ty * ct + by * st;
      const dz = nz * cosPhi + tz * ct + bz * st;
      const length = v.beamArcMetres * (0.5 + u3);
      a.active = true;
      a.x = x;
      a.y = y;
      a.z = z;
      // Inward: start a filament's length out and point back. The far end is
      // where it appears and the origin is where it lands, which is the shape
      // of something being drawn in rather than thrown off.
      a.ox = inward ? dx * length : 0;
      a.oy = inward ? dy * length : 0;
      a.oz = inward ? dz * length : 0;
      a.dirX = inward ? -dx : dx;
      a.dirY = inward ? -dy : dy;
      a.dirZ = inward ? -dz : dz;
      a.length = length;
      a.width = v.beamArcWidthMetres;
      a.life = 1;
      a.decayPerSec = 1 / Math.max(0.001, v.beamArcSeconds * (0.6 + u1 * 0.8));
      a.local = local;
      this.arcsSpawned++;
    }
    this.debrisSeed++;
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
    style: number = BEAM_STYLE.Discharge,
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
    b.style = style;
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

  /**
   * One seeker's motor trail. Called once per frame per live seeker.
   *
   * ── Why a seeker needs one at all ────────────────────────────────────────
   *
   * A seeker is a 15 cm sphere moving at 9 m/s against a 320×180 internal
   * target. Across a room that is one pixel, sometimes two, and seven of them
   * holding a dome is seven pixels of the most interesting thing on screen.
   * The trail is not decoration — it is the entire reason the weapon has a
   * shape you can see, and it is what draws the dome in the air while the
   * seekers are climbing to it.
   *
   * ── Why the velocity is derived here ─────────────────────────────────────
   *
   * A seeker's velocity is not replicated and should not be: it is a byte
   * budget spent on something the position already implies a frame later.
   * `last` is the previous frame's interpolated position, so the direction
   * costs one subtraction and no wire.
   *
   * ── Why two clocks ───────────────────────────────────────────────────────
   *
   * Sparks and exhaust are the same argument the blast makes about shrapnel
   * versus sparks: one population reads as a dotted line. Both are CLOCKS with
   * the remainder carried, never per-frame probabilities — a probability
   * throws half as many particles at 30 fps as at 60 and the trail silently
   * thins out on the machine having the worst time.
   */
  seekerTrail(eid: number, x: number, y: number, z: number, dt: number, hunting: boolean): void {
    const v = feel.view;
    // A hunting seeker burns harder, and that is the whole of the tell.
    //
    // It is not decoration: a seeker holding station and a seeker that has
    // decided about YOU are the same 15 cm sphere, and the second one is the
    // only reason to move. `THROWABLE_STATE.Hunting` is one bit in a byte that
    // was already on the wire; this is what it buys. Everything about the
    // trail multiplies up together rather than one thing changing, so the
    // difference reads at a glance instead of needing to be looked for.
    const burn = hunting ? v.seekerHuntBurn : 1;
    let t = this.seekerTrails.get(eid);
    if (t === undefined) {
      t = { x, y, z, sparkCredit: 0, puffCredit: 0, seen: this.frameStamp };
      this.seekerTrails.set(eid, t);
      return;
    }
    t.seen = this.frameStamp;

    // Backward along its own travel. A seeker that has just arrived at its
    // station is barely moving, and a trail sprayed in an arbitrary direction
    // then would read as the thing exploding — so below a threshold the
    // exhaust simply falls, which is what a hovering motor does.
    let bx = t.x - x;
    let by = t.y - y;
    let bz = t.z - z;
    const moved = Math.hypot(bx, by, bz);
    if (moved > 1e-4) {
      bx /= moved;
      by /= moved;
      bz /= moved;
    } else {
      bx = 0;
      by = -1;
      bz = 0;
    }
    t.x = x;
    t.y = y;
    t.z = z;

    t.sparkCredit += v.seekerTrailHz * burn * dt;
    while (t.sparkCredit >= 1) {
      t.sparkCredit -= 1;
      const k = this.debrisSeed++;
      const u1 = hash32(k, eid, 0x77c3) / 4294967296;
      const u2 = hash32(k, eid, 0x2ae9) / 4294967296;
      const u3 = hash32(k, eid, 0x5d41) / 4294967296;
      const d = this.take(this.debris);
      d.active = true;
      d.x = x;
      d.y = y;
      d.z = z;
      const s = v.seekerTrailSpeed * burn * (0.5 + u3);
      // Scattered off the axis, or the trail is a line of dots on one ray.
      d.vx = bx * s + (u1 - 0.5) * s * 0.5;
      d.vy = by * s + (u2 - 0.5) * s * 0.5;
      d.vz = bz * s + (u3 - 0.5) * s * 0.5;
      d.blood = false;
      d.size = v.seekerTrailSize * burn * (0.7 + u1 * 0.7);
      d.life = 1;
      d.decayPerSec = 1 / Math.max(0.001, v.seekerTrailSeconds * (0.6 + u2 * 0.8));
    }

    t.puffCredit += v.seekerPuffHz * burn * dt;
    while (t.puffCredit >= 1) {
      t.puffCredit -= 1;
      const k = this.debrisSeed++;
      const u = hash32(k, eid, 0x9f17) / 4294967296;
      const p = this.take(this.dust);
      p.active = true;
      p.x = x;
      p.y = y;
      p.z = z;
      // The normal is the direction the render layer holds it CLEAR along, so
      // pointing it backward is what keeps the wisp behind the seeker instead
      // of inside it.
      p.nx = bx;
      p.ny = by;
      p.nz = bz;
      p.size = v.seekerPuffSize * (0.7 + u * 0.6);
      // A wisp behind a seeker, not a curtain.
      p.smoke = false;
      p.life = 1;
      p.decayPerSec = 1 / Math.max(0.001, v.seekerPuffSeconds * (0.7 + u * 0.6));
    }
  }

  /**
   * A spent smoke canister venting. Called once per frame while it burns.
   *
   * Shares the seeker's per-entity clock table, because it is the same shape of
   * thing: a named entity emitting on a rate for as long as the server keeps
   * reporting it. The puffs go UP and OUT rather than backward — a canister on
   * the floor is not travelling — and they are the cloud's own smoke, so they
   * carry `smoke: true` and hold their opacity.
   *
   * This is what the canister is FOR, now that it outlives its own pop
   * (`THROWABLE_STATE.Spent`). A cloud with a visible source is a cloud you can
   * locate the edge of, walk around, and judge the age of; the cloud alone is
   * weather.
   */
  ventTrail(eid: number, x: number, y: number, z: number, dt: number): void {
    const v = feel.view;
    let t = this.seekerTrails.get(eid);
    if (t === undefined) {
      t = { x, y, z, sparkCredit: 0, puffCredit: 0, seen: this.frameStamp };
      this.seekerTrails.set(eid, t);
    }
    t.seen = this.frameStamp;
    t.puffCredit += v.ventPuffHz * dt;
    while (t.puffCredit >= 1) {
      t.puffCredit -= 1;
      const k = this.debrisSeed++;
      const u1 = hash32(k, eid, 0x3b0d) / 4294967296;
      const u2 = hash32(k, eid, 0x8e27) / 4294967296;
      const p = this.take(this.dust);
      p.active = true;
      const theta = u1 * 6.283185307179586;
      p.x = x + Math.cos(theta) * 0.12;
      p.y = y + 0.06;
      p.z = z + Math.sin(theta) * 0.12;
      // Straight up: the render layer clears a puff along its normal by its own
      // radius, and a canister's plume leaves the top.
      p.nx = 0;
      p.ny = 1;
      p.nz = 0;
      p.size = v.ventPuffSize * (0.7 + u2 * 0.7);
      p.smoke = true;
      p.life = 1;
      p.decayPerSec = 1 / Math.max(0.001, v.ventPuffSeconds * (0.7 + u1 * 0.6));
    }
  }

  /**
   * Forget seekers that are no longer being reported.
   *
   * A seeker that went off, timed out or left the area of interest simply
   * stops arriving, and without this the map grows one entry per seeker for
   * the length of the raid. `frameStamp` rather than a timestamp because the
   * only question is "was this touched during the pass that just ran".
   */
  private sweepSeekerTrails(): void {
    if (this.seekerTrails.size === 0) return;
    for (const [eid, t] of this.seekerTrails) {
      if (t.seen !== this.frameStamp) this.seekerTrails.delete(eid);
    }
  }

  /**
   * Keep a cloud stocked with dust.
   *
   * A CLOCK with the remainder carried, exactly like the beam's arcs and for
   * exactly the same reason: a per-frame probability would make a cloud half as
   * dense at 30 fps as at 60. Each puff is placed by `hash32` on a monotonic
   * counter, lives about as long as the cloud has left, and grows — so the
   * cloud thickens as it fills and thins as it dies without any of the three
   * phases being written down separately.
   */
  private emitSmoke(s: Smoke, dt: number): void {
    const v = feel.view;
    const left = s.duration - s.age;
    // Stop feeding it before the end, so the cloud THINS rather than vanishing:
    // the last puffs have to be allowed to run out their own lives.
    if (left < v.smokePuffSeconds) return;
    const grow = Math.min(1, s.age / Math.max(0.01, v.smokeGrowSeconds));
    s.emitCredit += v.smokePuffHz * grow * dt;
    while (s.emitCredit >= 1) {
      s.emitCredit -= 1;
      const k = this.debrisSeed++;
      const h1 = hash32(s.seed, k, 0x1a37) / 4294967296;
      const h2 = hash32(s.seed, k, 0x7d51) / 4294967296;
      const h3 = hash32(s.seed, k, 0x2f08) / 4294967296;
      const theta = h1 * 6.283185307179586;
      const cosPhi = h2 * 2 - 1;
      const sinPhi = Math.sqrt(Math.max(0, 1 - cosPhi * cosPhi));
      // Cube root, so the puffs fill the VOLUME evenly rather than clustering
      // at the centre — the mistake that makes a cloud read as a ball.
      const r = s.radius * grow * Math.cbrt(0.1 + h3 * 0.9);
      const p = this.take(this.dust);
      p.active = true;
      p.x = s.x + Math.cos(theta) * sinPhi * r;
      // Smoke RISES. Lifting the whole cloud with age is the one cue that says
      // it is a gas rather than a sphere someone left on the floor.
      p.y = s.y + cosPhi * r * 0.7 + s.age * v.smokeRiseMps + s.radius * 0.35;
      p.z = s.z + Math.sin(theta) * sinPhi * r;
      p.nx = 0;
      p.ny = 0;
      p.nz = 0;
      p.size = s.radius * v.smokePuffFrac * (0.7 + h3 * 0.6);
      // The one place this is true. A cloud you can see through is not smoke.
      p.smoke = true;
      p.life = 1;
      p.decayPerSec = 1 / Math.max(0.001, v.smokePuffSeconds * (0.7 + h1 * 0.6));
    }
  }

  /**
   * Arcs off every live beam, and off an amp that is winding up.
   *
   * Driven from `update` rather than from the arrival of a sample, because a
   * beam is a LEVEL and its samples arrive at the tick rate: hanging the
   * particles off the samples would make the shower stutter with the network
   * instead of running at the frame rate, which is the same mistake the beam
   * itself avoids by being refreshed rather than spawned.
   *
   * The emission clock is a fixed interval with the remainder carried, not a
   * per-frame probability. A probability would put the whole effect at the
   * mercy of frame rate — half as many arcs at 30 fps as at 60 — which is the
   * same class of bug as `x -= x * rate * dt`.
   */
  private emitBeamArcs(dt: number): void {
    const v = feel.view;
    const period = 1 / Math.max(0.001, v.beamArcHz);
    this.arcClock += dt;
    // Bounded, so a tab that was in the background for a minute does not come
    // back and spend the entire pool catching up on arcs nobody saw.
    if (this.arcClock > period * 4) this.arcClock = period * 4;

    const charging = this.charge.amount > 0.05;
    let any = false;
    for (let i = 0; i < this.beams.length; i++) {
      const b = this.beams[i]!;
      // DISCHARGE beams only. Arcs are the ARC-90's own particle — current
      // finding a path out of an amp — and a mine's tripwire spitting 68 of
      // them a second, forever, is the same over-reuse that gave it the
      // discharge's colour. It is a line, not a plasma.
      if (b.active && b.style === BEAM_STYLE.Discharge) {
        any = true;
        break;
      }
    }
    if (!any && !charging) {
      this.arcClock = 0;
      return;
    }

    while (this.arcClock >= period) {
      this.arcClock -= period;
      for (let i = 0; i < this.beams.length; i++) {
        const b = this.beams[i]!;
        if (!b.active || b.style !== BEAM_STYLE.Discharge) continue;
        const local = b.shooter === LOCAL_BEAM_SHOOTER;
        // At the muzzle, thrown BACKWARD along the beam — the current is
        // spilling out of the emitter, not travelling with the shot.
        this.arcBurst(b.x, b.y, b.z, -b.dirX, -b.dirY, -b.dirZ, 1, local);
        // And where it is boring in, thrown back along the beam at whatever it
        // is cutting. This one is world space even for the local player: the
        // far end of the shot line is a real place.
        this.arcBurst(
          b.x + b.dirX * b.distance,
          b.y + b.dirY * b.distance,
          b.z + b.dirZ * b.distance,
          -b.dirX,
          -b.dirY,
          -b.dirZ,
          1,
          false,
        );
      }
      // The wind-up, and it runs INWARD — see `arcBurst`. It stops the instant
      // the beam catches, by which point the beam's own arcs have taken over.
      //
      // The rate rises with the charge rather than being flat: a wind-up that
      // looks the same at 10% as at 90% has thrown away the only three quarters
      // of a second the weapon has to build anything. Rounded through a carried
      // remainder like everything else here, so it does not quantise to
      // "one arc or none" at low charge.
      if (charging && !any) {
        const c = this.charge;
        // Times the PERIOD. This loop body is one arc-clock tick, not one
        // second, so a bare `peak` here is `peak × beamArcHz` arcs a second —
        // 1020 of them at the shipped numbers, which is a firework rather than
        // an amp filling. A rate multiplied by the wrong time base is the
        // oldest bug in this file and it has now appeared three times.
        this.chargeArcCredit += c.amount * c.amount * feel.view.chargeArcPeak * period;
        while (this.chargeArcCredit >= 1) {
          this.chargeArcCredit -= 1;
          // The hemisphere faces FORWARD, so the intake sweeps the space in
          // front of the barrel rather than the shooter's own chest.
          this.arcBurst(c.x, c.y, c.z, c.dirX, c.dirY, c.dirZ, 1, true, true);
        }
      }
    }
  }

  confirmHit(headshot: boolean, killed: boolean): void {
    this.hitsConfirmed++;
    this.hitmarker = feel.view.hitmarkerSeconds;
    this.hitmarkerHeadshot = headshot;
    if (killed) this.killmarker = feel.view.killmarkerSeconds;
  }

  /**
   * Somebody started or stopped extracting at a zone.
   *
   * A per-zone lamp, held while the channel runs, so an extraction is visible
   * from across the map — which is the entire design of the thing: eight
   * seconds, in one of four known places, and everyone can see it.
   *
   * NOT a particle pool. There are at most five zones and their state is one
   * number each, so a map keyed on zone id is cheaper than anything and the
   * render layer reads it directly.
   */
  zoneActivity(zoneId: number, phase: number): void {
    // `EXTRACT_PHASE.Begin` is 0. Anything else — abort or complete — ends it.
    if (phase === 0) this.zoneActive.set(zoneId, 1);
    else this.zoneActive.delete(zoneId);
  }

  /** Zone ids with somebody currently channelling on them. */
  readonly zoneActive = new Map<number, number>();

  /**
   * Cores just went into the player's bag.
   *
   * A flash on the counter and nothing else. The LOOT event is sent only to the
   * taker, so this is one of the few pieces of feedback that is allowed to be
   * loud without being an information leak.
   */
  looted(cores: number): void {
    if (cores > 0) this.coreFlash = 1;
  }

  /** Decays to zero; the HUD reads it. */
  coreFlash = 0;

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
    // The seeker sweep closes the frame that the `seekerTrail` calls above it
    // opened: anything not touched during this pass is gone, and the stamp then
    // moves on so the next pass has a fresh mark. See `sweepSeekerTrails`.
    this.sweepSeekerTrails();
    this.frameStamp++;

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
    for (let i = 0; i < this.arcs.length; i++) {
      const a = this.arcs[i]!;
      if (!a.active) continue;
      a.life -= a.decayPerSec * dt;
      if (a.life <= 0) a.active = false;
    }
    for (let i = 0; i < this.explosions.length; i++) {
      const e = this.explosions[i]!;
      if (!e.active) continue;
      e.life -= e.decayPerSec * dt;
      if (e.life <= 0) e.active = false;
    }
    // Smoke counts UP, like a beam's age and unlike everything else here: its
    // growth, its sit and its dispersal are three phases of one clock, and a
    // countdown would need all three expressed backwards.
    for (let i = 0; i < this.smoke.length; i++) {
      const s = this.smoke[i]!;
      if (!s.active) continue;
      s.age += dt;
      if (s.age >= s.duration) {
        s.active = false;
        continue;
      }
      this.emitSmoke(s, dt);
    }
    // Beams count DOWN a refresh window rather than fading: `life` is "seconds
    // until we conclude this beam is over", pushed back by every arriving
    // sample. `age` only ever rises, and drives the flare at the moment it
    // catches.
    //
    // The decrement is CLAMPED to half the grace, and that is not a tweak.
    // `beamHoldSeconds` is 0.12 s — "three ticks without a sample" — but it is
    // spent in RENDER seconds, so on any machine below about 25 fps a whole
    // grace period elapses inside a single frame and every beam in the game
    // switches off between refreshes. The tripwire made it obvious because it
    // is refreshed from local state every frame and still strobed; the ARC-90
    // has the same bug and hides it behind a high frame rate.
    //
    // Same family as the decay rules in CLAUDE.md: a duration consumed at
    // frame rate is a feature that quietly stops existing when the machine is
    // having a bad time. Clamping means a beam always survives at least two
    // frames whatever the frame rate, and what actually ENDS a beam is the
    // explicit `endBeam` on the tick its amp runs dry.
    const bite = Math.min(dt, feel.view.beamHoldSeconds * 0.5);
    for (let i = 0; i < this.beams.length; i++) {
      const b = this.beams[i]!;
      if (!b.active) continue;
      b.life -= bite;
      b.age += dt;
      if (b.life <= 0) b.active = false;
    }
    // The wind-up's own clock. Advanced here rather than by the loop so it is
    // stepped by whatever steps the effects — a test, or the feel lab.
    if (this.charge.amount > 0.001) this.charge.age += dt;
    else this.charge.age = 0;
    this.emitBeamArcs(dt);
    for (let i = 0; i < this.damageMarks.length; i++) {
      const m = this.damageMarks[i]!;
      if (!m.active) continue;
      m.life -= m.decayPerSec * dt;
      if (m.life <= 0) m.active = false;
    }
    if (this.hitmarker > 0) this.hitmarker = Math.max(0, this.hitmarker - dt);
    if (this.killmarker > 0) this.killmarker = Math.max(0, this.killmarker - dt);
    if (this.hurtFlash > 0) this.hurtFlash = Math.max(0, this.hurtFlash - dt);
    // Linear, over `coreFlashSeconds` — not `x -= x * rate * dt`, which removes
    // all of x on any frame longer than 1/rate and so silently stops existing
    // on a machine having a bad time. See `feel/smoothing.ts`.
    if (this.coreFlash > 0) this.coreFlash = Math.max(0, this.coreFlash - dt / CORE_FLASH_SECONDS);
  }

  reset(): void {
    for (const f of this.flashes) f.active = false;
    for (const t of this.tracers) t.active = false;
    for (const p of this.impacts) p.active = false;
    for (const b of this.bursts) b.active = false;
    for (const d of this.debris) d.active = false;
    for (const p of this.dust) p.active = false;
    for (const b of this.beams) b.active = false;
    for (const a of this.arcs) a.active = false;
    for (const e of this.explosions) e.active = false;
    for (const s of this.smoke) s.active = false;
    for (const m of this.damageMarks) m.active = false;
    this.arcClock = 0;
    this.chargeArcCredit = 0;
    // Entity ids are reissued after a map change, so a surviving trail would
    // hand a brand-new seeker the previous map's last position.
    this.seekerTrails.clear();
    this.charge.amount = 0;
    this.charge.age = 0;
    this.hitmarker = 0;
    this.killmarker = 0;
    this.hurtFlash = 0;
    this.zoneActive.clear();
    this.coreFlash = 0;
    this.shotsFired = 0;
    this.hitsConfirmed = 0;
    this.arcsSpawned = 0;
  }
}

export const effects = new Effects();
