/**
 * Content loading: JSON on disk → validated, typed, id-stamped configs.
 *
 * A weapon is data (`docs/architecture.md` §8). The test of that claim is that
 * adding one touches its own JSON file and nothing else — no sim code, no
 * render code, no net code. This file is what makes that true, and it is also
 * where the claim gets checked: every field is validated on load and a bad
 * config throws at startup rather than producing a weapon that fires blanks in
 * a raid.
 *
 * Derived values (the fire-interval accumulator, radian spray, the falloff
 * table) are computed once here so no hot-path code ever converts units.
 */

import { TICK_HZ } from "../sim/constants.ts";
import { makeExplosionSpec, type ExplosionSpec } from "../sim/explosion.ts";
import type { ProjectileMaterial } from "../sim/projectile.ts";
import { hitboxByName, type HitboxConfig } from "../sim/hitbox.ts";
import { RAW_ENEMIES, RAW_THROWABLES, RAW_WEAPONS } from "./index.generated.ts";
import { idOf } from "./registry.ts";

const DEG_TO_RAD = 0.017453292519943295;

/**
 * Fire modes. A genuinely new firing BEHAVIOUR is the one case §8 allows to
 * touch code: it adds a value here and a branch in `sim/weapons.ts`, and
 * nothing else.
 *
 * `Burst` and `Beam` are the two that cashed that promise in. Both needed a
 * branch in `stepWeapon` and three fields on `WeaponState`; neither needed a
 * line anywhere else in the sim, the protocol or the renderer's shot path.
 *
 *  - **Burst** commits: one trigger press buys `burstCount` rounds, and they
 *    come out at the weapon's own rate whatever the finger does afterwards.
 *    Then a cooldown before the next press is honoured. That commitment is the
 *    whole feel — a burst rifle you can cancel is a semi-auto with extra steps.
 *  - **Beam** charges: the trigger fills `charge` to `chargeTicks`, and at the
 *    top the weapon starts firing one sample per tick until the magazine is
 *    dry. It also commits, and for the same reason — the fantasy is that you
 *    decide to end something and then it ends, not that you feather it.
 */
export const FireMode = {
  Auto: 0,
  Semi: 1,
  Burst: 2,
  Beam: 3,
} as const;
export type FireMode = (typeof FireMode)[keyof typeof FireMode];

/**
 * Which of the two hands a weapon is carried in.
 *
 * A player carries one primary and one secondary (`sim/loadout.ts`), and this
 * is what stops a loadout of two railguns. It is a property of the WEAPON
 * rather than of the slot because it is a balance statement — "this is a
 * sidearm" — and balance statements belong in the data.
 */
export const WeaponSlotKind = {
  Primary: 0,
  Secondary: 1,
} as const;
export type WeaponSlotKind = (typeof WeaponSlotKind)[keyof typeof WeaponSlotKind];

/** Slots a player carries. Index into `LoadoutState.slots`. */
export const SLOT = {
  Primary: 0,
  Secondary: 1,
} as const;
export const SLOT_COUNT = 2;

export interface ConeConfig {
  hipBase: number;
  adsBase: number;
  bloomPerShot: number;
  bloomMax: number;
  decayPerSec: number;
  movePerMetrePerSec: number;
  airborneAdd: number;
  crouchMult: number;
}

export interface CameraRecoilConfig {
  /** Degrees of upward kick per shot. */
  kick: number;
  /** Degrees of horizontal kick per shot, sign alternating with the pattern. */
  kickYaw: number;
  /** Fraction of accumulated kick that returns. The brief's "~70%". */
  returnFrac: number;
  /** Degrees per second the kick is applied at (rise), and recovered at. */
  risePerSec: number;
  /**
   * Recovery WHILE the trigger is down. Deliberately slow: it has to lose to
   * the climb, or the spray pattern has no vertical component at all.
   */
  returnPerSec: number;
  /**
   * Recovery once the trigger is RELEASED, degrees per second.
   *
   * A separate number because it has the opposite job. `returnPerSec` must be
   * slower than the weapon's climb; this must be faster, or the view never gets
   * back to centre between bursts and creeps upward all session. Setting one
   * value for both means picking which of the two failures you prefer.
   */
  recentrePerSec: number;
}

export interface ViewmodelRecoilConfig {
  kickBack: number;
  kickUp: number;
  kickRotDeg: number;
  risePerSec: number;
  returnPerSec: number;
}

export interface RecoilConfig {
  camera: CameraRecoilConfig;
  viewmodel: ViewmodelRecoilConfig;
  traumaPerShot: number;
}

/**
 * The burst, for `FireMode.Burst`.
 *
 * `cooldownTicks` is measured from the LAST round of the burst, not from the
 * press, so it is a rhythm the player can learn rather than a number that
 * changes with how fast the burst happened to come out. It is also the only
 * thing standing between a burst rifle and a semi-auto: without it, mashing the
 * trigger fires bursts back to back and the weapon has no cadence of its own.
 */
export interface BurstConfig {
  readonly count: number;
  readonly cooldownTicks: number;
}

/**
 * The charge-and-commit beam, for `FireMode.Beam`.
 *
 * Every number here is a beat in one four-beat event, and they are separate
 * numbers because the player experiences them separately: the wind-up you can
 * hear coming, the moment it catches, the drain that decides how long you own
 * the room, and the recovery that decides how badly you are caught out
 * afterwards.
 *
 *  - `chargeTicks` — trigger down to discharge. The telegraph, for you and for
 *    whoever is looking at you.
 *  - `dischargePerTick` — how fast a released trigger loses charge. Non-zero,
 *    or a player could hold a fully-charged amp indefinitely and the wind-up
 *    would cost nothing after the first time.
 *  - `drainPerTick` — rounds of amp per tick of beam. Magazine ÷ drain × tick
 *    is how many seconds the beam lasts, and that is the number the fantasy
 *    lives in.
 *  - `pierce` — how many bodies one sample passes through. A death ray that
 *    stops at the first shoulder is a rifle.
 *  - `ventTicks` — dead time after the amp runs dry, before anything can be
 *    done with the weapon at all. The price of the commitment.
 */
export interface BeamConfig {
  readonly chargeTicks: number;
  readonly dischargePerTick: number;
  readonly drainPerTick: number;
  readonly pierce: number;
  readonly ventTicks: number;
}

/**
 * How long the weapon takes to come UP, in ticks.
 *
 * Owned by the weapon for the same reason the rest pose is: a railgun that
 * snaps to the shoulder as fast as a pistol has no weight, and weight is most
 * of what the railgun is for. It is the one cost a swap has, and making it a
 * per-weapon number is what makes "switch to the sidearm" a real answer to a
 * dry magazine.
 */
export const DEFAULT_RAISE_TICKS = 9;

/**
 * How a weapon SITS and MOVES — the animation numbers that belong to the gun.
 *
 * ── The boundary, and why it is where it is ─────────────────────────────────
 *
 * Viewmodel animation splits cleanly in two, and getting the split right is
 * the whole of "will this be manageable when there are five weapons":
 *
 *   THE GUN owns anything that would be wrong if you swapped the model —
 *   where it rests, how long it is, which way it faces, how it swings when
 *   you turn, and what its reload looks like. A rifle rests further out, is
 *   twice as long, and reloads for a second longer than a pistol. All of that
 *   is HERE, alongside recoil, because architecture §8 already says a weapon
 *   is data and recoil already proved the shape works.
 *
 *   THE BODY owns anything that would be identical holding a rifle, a pistol
 *   or nothing at all — walk bob, strafe lean, the jump arc, the landing dip,
 *   breathing. Those live in `client/src/feel/config.ts` as one global set,
 *   because duplicating them per weapon would mean a player whose gait changed
 *   when they swapped guns.
 *
 * Everything here is OPTIONAL. A weapon that says nothing gets the defaults
 * below, which is what lets a new weapon be a fire rate and a damage number on
 * day one and grow a hand-tuned pose later, rather than needing eighteen
 * animation values before it can be shot once.
 */
export interface ViewmodelPoseConfig {
  /** Rest offset from the eye, metres, view space (+x right, +y up, +z back). */
  readonly restX: number;
  readonly restY: number;
  readonly restZ: number;
  /** Length along the model's longest axis, metres. The model is scaled to it. */
  readonly lengthMetres: number;
  /** Rotation that faces the model down the camera's forward axis, radians. */
  readonly yaw: number;
  readonly pitch: number;
  readonly roll: number;
  /** Sway: how far the gun trails a turn, and how it tips doing it. */
  readonly swayPerRadPerSec: number;
  readonly swayMax: number;
  readonly swayReturnPerSec: number;
  /** Angles at the sway limit, radians. */
  readonly swayYaw: number;
  readonly swayRoll: number;
  /** The reload pose. Radians and metres; fractions of the reload's duration. */
  readonly reloadDipMetres: number;
  readonly reloadPullMetres: number;
  readonly reloadRoll: number;
  readonly reloadPitch: number;
  readonly reloadDownFrac: number;
  readonly reloadHoldFrac: number;
}

export interface WeaponConfig {
  /** From ids.lock.json. Goes on the wire in SHOT_FIRED. */
  readonly id: number;
  readonly key: string;
  readonly name: string;
  /** One line the HUD can show. What this gun is FOR, in the player's words. */
  readonly role: string;
  readonly fireMode: FireMode;
  /** Which hand it is carried in. See `WeaponSlotKind`. */
  readonly slotKind: WeaponSlotKind;
  readonly rpm: number;
  /**
   * Ticks between shots, in 1/256ths.
   *
   * Fire timing is an integer accumulator rather than a tick count because a
   * 30 Hz tick would otherwise quantise fire rate to 1800/n RPM — 600, 900,
   * 450 — and 680 RPM is not on that list. Credit accrues at 256 per tick and a
   * shot costs `fireIntervalQ8`, so the rate is exact in the long run and the
   * arithmetic stays integer, which is what keeps client and server bit-equal.
   */
  readonly fireIntervalQ8: number;
  readonly magazine: number;
  readonly reserve: number;
  readonly rangeM: number;
  readonly damage: number;
  /** Ascending by distance. `[metres, multiplier]`, linear between points. */
  readonly falloff: readonly (readonly [number, number])[];
  /**
   * Momentum one round delivers to a physics prop, newton-seconds.
   *
   * Honest units, not a tuning knob wearing a disguise: a 4 g projectile at
   * 900 m/s carries 3.6 N·s, and a sandbox crate is 6.1 kg at the configured
   * density, so one round moves it at about 0.6 m/s. Deliberately NOT scaled by
   * damage falloff — a bullet does not lose momentum on the way to the target
   * the way it loses lethality, and pretending otherwise would be a feel number
   * pretending to be physics.
   *
   * Applies to props only. Rounds do not push players: that would be movement
   * the client cannot predict, and every hit would cost a correction.
   */
  readonly impulseNs: number;
  readonly reloadTacticalTicks: number;
  readonly reloadEmptyTicks: number;
  readonly adsTicks: number;
  /** Ticks this weapon takes to come up after a swap. See `DEFAULT_RAISE_TICKS`. */
  readonly raiseTicks: number;
  /** Only meaningful for `FireMode.Burst`. Defaulted, never optional at use. */
  readonly burst: BurstConfig;
  /** Only meaningful for `FireMode.Beam`. Defaulted, never optional at use. */
  readonly beam: BeamConfig;
  readonly hitbox: HitboxConfig;
  /** Radians, `[yawOffset, pitchOffset]`, indexed by shot number. */
  readonly spray: readonly (readonly [number, number])[];
  readonly sprayResetTicks: number;
  readonly cone: ConeConfig;
  readonly recoil: RecoilConfig;
  /** How the gun sits and moves. Defaulted when the weapon says nothing. */
  readonly viewmodel: ViewmodelPoseConfig;
  readonly audio: Readonly<Record<string, string>>;
  readonly assets: Readonly<Record<string, string>>;
}

export interface DroneWeaponConfig {
  readonly damage: number;
  readonly intervalTicks: number;
  readonly burst: number;
  readonly burstGapTicks: number;
  readonly spreadRad: number;
  readonly rangeM: number;
  readonly windUpTicks: number;
}

/**
 * How a drone flies. Every one of these is a feel number.
 *
 * The load-bearing one is `turnRateDeg`: a drone whose facing snaps to its
 * target can shoot the instant it acquires you, from any angle, which is what
 * "it reacts too fast" actually is. Making it turn first gives the player the
 * half-second of warning a physical machine would.
 */
export interface DroneFlightConfig {
  readonly turnRateRad: number;
  readonly pitchRateRad: number;
  /** Vertical spring towards the hover height, and its damping. */
  readonly hoverStiffness: number;
  readonly hoverDamping: number;
  /** Idle bob, so a hovering drone is never perfectly still. */
  readonly bobAmplitude: number;
  readonly bobPerSec: number;
}

/**
 * What being shot does to a drone.
 *
 * A drone that takes a burst and keeps firing through it reads as a turret with
 * a model attached. Hits knock it off its line, and it has to recover before it
 * can shoot again — so a player who opens first keeps the initiative, which is
 * the whole reason to shoot first.
 */
export interface DroneStabilityConfig {
  /** Radians of aim error above which it will not pull the trigger. */
  readonly aimToleranceRad: number;
  /** Metres per second of knockback per point of damage. */
  readonly knockPerDamage: number;
  /** Fraction of the knock redirected upward — a hit lifts as well as shoves. */
  readonly knockUpFrac: number;
  /** Instability (0..1) added per point of damage. */
  readonly instabilityPerDamage: number;
  /** Instability shed per second. */
  readonly recoverPerSec: number;
  /** Above this instability it cannot fire at all. */
  readonly fireThreshold: number;
  /** Radians of attitude wobble at full instability. */
  readonly wobbleRad: number;
  /** Extra weapon spread at full instability, radians. */
  readonly spreadAddRad: number;
  /** Above this instability it breaks off and backs away instead of closing. */
  readonly breakOffAbove: number;
}

export interface EnemyConfig {
  readonly id: number;
  readonly key: string;
  readonly name: string;
  readonly behaviour: string;
  readonly health: number;
  readonly hitbox: HitboxConfig;
  readonly hoverHeight: number;
  readonly patrolSpeed: number;
  readonly engageSpeed: number;
  readonly accel: number;
  /** Cosine of the half-angle, so perception is a dot-product compare. */
  readonly fovCos: number;
  readonly rangeM: number;
  readonly loseTargetTicks: number;
  readonly flight: DroneFlightConfig;
  readonly stability: DroneStabilityConfig;
  readonly weapon: DroneWeaponConfig;
}

// ---------------------------------------------------------------------------
// Validation. Deliberately loud: a config error must surface at load, not as a
// weapon that quietly does nothing in a raid.
// ---------------------------------------------------------------------------

function fail(what: string, msg: string): never {
  throw new Error(`config "${what}": ${msg}`);
}

function obj(what: string, v: unknown, path: string): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) {
    fail(what, `${path} must be an object`);
  }
  return v as Record<string, unknown>;
}

function num(what: string, v: unknown, path: string, min = -Infinity, max = Infinity): number {
  if (typeof v !== "number" || !Number.isFinite(v)) fail(what, `${path} must be a finite number`);
  if (v < min || v > max) fail(what, `${path} must be within [${min}, ${max}], got ${v}`);
  return v;
}

function str(what: string, v: unknown, path: string): string {
  if (typeof v !== "string" || v.length === 0) fail(what, `${path} must be a non-empty string`);
  return v;
}

function strMap(what: string, v: unknown, path: string): Record<string, string> {
  const src = obj(what, v, path);
  const out: Record<string, string> = {};
  for (const k of Object.keys(src)) out[k] = str(what, src[k], `${path}.${k}`);
  return out;
}

function pairs(
  what: string,
  v: unknown,
  path: string,
  scale: number,
): (readonly [number, number])[] {
  if (!Array.isArray(v) || v.length === 0) fail(what, `${path} must be a non-empty array`);
  return v.map((entry, i) => {
    if (!Array.isArray(entry) || entry.length !== 2) fail(what, `${path}[${i}] must be [a, b]`);
    return [
      num(what, entry[0], `${path}[${i}][0]`) * scale,
      num(what, entry[1], `${path}[${i}][1]`) * scale,
    ] as const;
  });
}

function parseFireMode(what: string, v: unknown): FireMode {
  const s = str(what, v, "fireMode");
  if (s === "auto") return FireMode.Auto;
  if (s === "semi") return FireMode.Semi;
  if (s === "burst") return FireMode.Burst;
  if (s === "beam") return FireMode.Beam;
  // The one case §8 allows to touch code. If you are here to add a mode, add it
  // to `FireMode`, add the branch in sim/weapons.ts, and stop.
  return fail(what, `unknown fireMode "${s}" — adding one is a sim change, see architecture §8`);
}

function parseSlotKind(what: string, v: unknown): WeaponSlotKind {
  const s = str(what, v, "slot");
  if (s === "primary") return WeaponSlotKind.Primary;
  if (s === "secondary") return WeaponSlotKind.Secondary;
  return fail(what, `unknown slot "${s}" — expected "primary" or "secondary"`);
}

/**
 * The burst block. Required for `FireMode.Burst`, refused otherwise.
 *
 * Refused rather than ignored: a `burst` block on an automatic weapon is
 * someone expecting a behaviour they are not going to get, and a config that
 * silently does nothing is the failure mode this whole file exists to prevent.
 */
function parseBurst(key: string, raw: unknown, mode: FireMode): BurstConfig {
  if (mode !== FireMode.Burst) {
    if (raw !== undefined) fail(key, 'a "burst" block needs fireMode "burst"');
    return { count: 1, cooldownTicks: 0 };
  }
  const b = obj(key, raw, "burst");
  return {
    count: num(key, b.count, "burst.count", 2, 15),
    cooldownTicks: num(key, b.cooldownTicks, "burst.cooldownTicks", 0, 255),
  };
}

/** The beam block. Required for `FireMode.Beam`, refused otherwise. */
function parseBeam(key: string, raw: unknown, mode: FireMode): BeamConfig {
  if (mode !== FireMode.Beam) {
    if (raw !== undefined) fail(key, 'a "beam" block needs fireMode "beam"');
    return { chargeTicks: 0, dischargePerTick: 0, drainPerTick: 0, pierce: 0, ventTicks: 0 };
  }
  const b = obj(key, raw, "beam");
  return {
    // `charge` rides in the local block as a u8, so the wire is the ceiling.
    chargeTicks: num(key, b.chargeTicks, "beam.chargeTicks", 1, 255),
    dischargePerTick: num(key, b.dischargePerTick, "beam.dischargePerTick", 1, 255),
    drainPerTick: num(key, b.drainPerTick, "beam.drainPerTick", 1, 255),
    pierce: num(key, b.pierce, "beam.pierce", 1, 16),
    ventTicks: num(key, b.ventTicks, "beam.ventTicks", 0, 255),
  };
}

/**
 * Parse one weapon JSON into a validated config.
 *
 * Exported because it is the mechanism architecture §8's promise rests on, and
 * `content.test.ts` proves the promise by putting a weapon object the code has
 * never seen through this function and firing it. A claim about modularity that
 * cannot be executed is not a claim.
 */
/**
 * Defaults for the viewmodel pose, in the units the JSON uses.
 *
 * These are the VK-9's hand-tuned values, promoted to defaults because they
 * are the only ones anyone has measured against a real model. A second weapon
 * inherits a pose that is at least coherent and overrides what it disagrees
 * with, which is the difference between adding a weapon in an afternoon and
 * adding one after an animation pass.
 */
const VIEWMODEL_POSE_DEFAULTS = {
  restX: 0.145,
  restY: -0.115,
  /**
   * How far in front of the eye the model's CENTRE sits.
   *
   * `fitModel` centres a model on its own bounds, so a weapon of length L
   * straddles this point by L/2 in each direction, and the number that decides
   * how the gun READS is where each of those two ends lands:
   *
   *     muzzle = |restZ| + L/2      rear = |restZ| − L/2   (negative = behind)
   *
   * Every weapon was authored to `restZ = −0.21 − L/2`, which is the rule
   * "put the REAR 21 cm in front of the eye". That is where "the weapons feel
   * too far away" comes from and it is not a matter of taste: a gun whose rear
   * is 21 cm clear of your face is a gun being held out at arm's length, and
   * the 1.07 m muzzle it implies on the KR-7 lands the barrel most of the way
   * to the crosshair, so the weapon reads as an object out in the room rather
   * than as one you are holding.
   *
   * The rule now is "put the MUZZLE at a fixed distance", which is the end the
   * eye actually judges:
   *
   *     restZ = −(muzzleMetres − L/2)
   *
   * with `muzzleMetres` around 0.35 for a sidearm and 0.68–0.80 for something
   * with a stock. The rear ends up at or behind the eye plane, which is where
   * a shouldered weapon's rear IS; the part of the model that crosses the near
   * plane was never visible anyway. `restX`/`restY` shrink with the distance —
   * screen position is the RATIO x/|z|, so leaving them alone while halving the
   * distance would throw the gun into the corner of the frame.
   */
  restZ: -0.24,
  lengthMetres: 0.22,
  /**
   * How the model is turned to face down the camera's forward axis.
   *
   * All five supplied models share one authoring convention — muzzle at −X,
   * grip and stock at +X — which was established by rasterising each glb to a
   * side view and looking at it, not inferred. A yaw of −90° about Y maps −X
   * onto −Z, and −Z is where the camera is looking. So this is the convention
   * and none of the five overrides it; an override in a weapon's config means
   * "this model was authored differently", which is the only thing it should
   * ever mean.
   *
   * It was briefly +90, changed on the strength of a 640×360 screenshot, and
   * the guns pointed back at their owner until a person looked at one and said
   * so. Recorded because the lesson generalises: a viewmodel is a picture, the
   * only test for a picture is looking at one, and a thumbnail is not looking
   * at one.
   */
  yawDeg: -90,
  pitchDeg: 0,
  rollDeg: 0,
  swayPerRadPerSec: 0.018,
  swayMax: 0.05,
  swayReturnPerSec: 9,
  swayYawDeg: 6.3,
  swayRollDeg: 4,
  reloadDipMetres: 0.17,
  reloadPullMetres: 0.06,
  reloadRollDeg: 34,
  reloadPitchDeg: 26,
  reloadDownFrac: 0.28,
  reloadHoldFrac: 0.34,
} as const;

/**
 * Parse the optional `viewmodel` block.
 *
 * Optional, but not unvalidated: a key that IS present goes through the same
 * range checks everything else does, so a typo is a build failure rather than
 * a gun that quietly rests inside the camera.
 */
function parseViewmodelPose(key: string, raw: unknown): ViewmodelPoseConfig {
  const d = VIEWMODEL_POSE_DEFAULTS;
  const v = raw === undefined ? {} : obj(key, raw, "viewmodel");
  const pick = (field: keyof typeof d, min?: number, max?: number): number =>
    v[field] === undefined ? d[field] : num(key, v[field], `viewmodel.${field}`, min, max);

  return {
    restX: pick("restX", -1, 1),
    restY: pick("restY", -1, 1),
    restZ: pick("restZ", -2, 0),
    lengthMetres: pick("lengthMetres", 0.02, 3),
    yaw: pick("yawDeg", -360, 360) * DEG_TO_RAD,
    pitch: pick("pitchDeg", -360, 360) * DEG_TO_RAD,
    roll: pick("rollDeg", -360, 360) * DEG_TO_RAD,
    swayPerRadPerSec: pick("swayPerRadPerSec", 0),
    swayMax: pick("swayMax", 0, 1),
    swayReturnPerSec: pick("swayReturnPerSec", 0),
    swayYaw: pick("swayYawDeg", 0, 90) * DEG_TO_RAD,
    swayRoll: pick("swayRollDeg", 0, 90) * DEG_TO_RAD,
    reloadDipMetres: pick("reloadDipMetres", 0, 2),
    reloadPullMetres: pick("reloadPullMetres", 0, 2),
    reloadRoll: pick("reloadRollDeg", 0, 180) * DEG_TO_RAD,
    reloadPitch: pick("reloadPitchDeg", 0, 180) * DEG_TO_RAD,
    // The two fractions are clamped independently and the pose degrades
    // gracefully if they sum past 1 — see `reloadPose` in feel/recoil.ts.
    reloadDownFrac: pick("reloadDownFrac", 0.01, 0.98),
    reloadHoldFrac: pick("reloadHoldFrac", 0, 0.98),
  };
}

export function parseWeaponConfig(key: string, raw: unknown): WeaponConfig {
  const w = obj(key, raw, "root");
  const damage = obj(key, w.damage, "damage");
  const reload = obj(key, w.reloadTicks, "reloadTicks");
  const coneRaw = obj(key, w.cone, "cone");
  const recoilRaw = obj(key, w.recoil, "recoil");
  const camRaw = obj(key, recoilRaw.camera, "recoil.camera");
  const vmRaw = obj(key, recoilRaw.viewmodel, "recoil.viewmodel");

  const rpm = num(key, w.rpm, "rpm", 1, 6000);
  const falloff = pairs(key, damage.falloff, "damage.falloff", 1);
  for (let i = 1; i < falloff.length; i++) {
    if (falloff[i]![0] < falloff[i - 1]![0]) {
      fail(key, "damage.falloff must be ascending by distance");
    }
  }

  // Spray is authored in degrees, positive x right and positive y up. It is
  // stored in radians and with the x sign flipped, because the sim's yaw
  // increases to the LEFT — converting here means the hot path never does.
  const sprayDeg = pairs(key, w.spray, "spray", 1);
  const spray = sprayDeg.map(
    ([x, y]) => [-x * DEG_TO_RAD, y * DEG_TO_RAD] as const,
  );

  const fireMode = parseFireMode(key, w.fireMode);

  return {
    id: idOf("weapon", key),
    key,
    name: str(key, w.name, "name"),
    role: str(key, w.role, "role"),
    fireMode,
    slotKind: parseSlotKind(key, w.slot),
    rpm,
    fireIntervalQ8: Math.max(1, Math.round(((TICK_HZ * 60) / rpm) * 256)),
    magazine: num(key, w.magazine, "magazine", 1, 65535),
    reserve: num(key, w.reserve, "reserve", 0, 65535),
    rangeM: num(key, w.rangeM, "rangeM", 1, 1024),
    damage: num(key, damage.base, "damage.base", 1, 255),
    falloff,
    impulseNs: num(key, w.impulseNs, "impulseNs", 0, 1000),
    reloadTacticalTicks: num(key, reload.tactical, "reloadTicks.tactical", 1, 65535),
    reloadEmptyTicks: num(key, reload.empty, "reloadTicks.empty", 1, 65535),
    adsTicks: num(key, w.adsTicks, "adsTicks", 0, 255),
    // A u8 on the wire, like everything else that counts down in the local block.
    raiseTicks:
      w.raiseTicks === undefined
        ? DEFAULT_RAISE_TICKS
        : num(key, w.raiseTicks, "raiseTicks", 0, 255),
    burst: parseBurst(key, w.burst, fireMode),
    beam: parseBeam(key, w.beam, fireMode),
    hitbox: hitboxByName(str(key, w.hitbox, "hitbox")),
    spray,
    sprayResetTicks: num(key, w.sprayResetTicks, "sprayResetTicks", 0, 65535),
    cone: {
      hipBase: num(key, coneRaw.hipBase, "cone.hipBase", 0) * DEG_TO_RAD,
      adsBase: num(key, coneRaw.adsBase, "cone.adsBase", 0) * DEG_TO_RAD,
      bloomPerShot: num(key, coneRaw.bloomPerShot, "cone.bloomPerShot", 0) * DEG_TO_RAD,
      bloomMax: num(key, coneRaw.bloomMax, "cone.bloomMax", 0) * DEG_TO_RAD,
      decayPerSec: num(key, coneRaw.decayPerSec, "cone.decayPerSec", 0) * DEG_TO_RAD,
      movePerMetrePerSec:
        num(key, coneRaw.movePerMetrePerSec, "cone.movePerMetrePerSec", 0) * DEG_TO_RAD,
      airborneAdd: num(key, coneRaw.airborneAdd, "cone.airborneAdd", 0) * DEG_TO_RAD,
      crouchMult: num(key, coneRaw.crouchMult, "cone.crouchMult", 0, 4),
    },
    recoil: {
      camera: {
        kick: num(key, camRaw.kick, "recoil.camera.kick", 0) * DEG_TO_RAD,
        kickYaw: num(key, camRaw.kickYaw, "recoil.camera.kickYaw", 0) * DEG_TO_RAD,
        returnFrac: num(key, camRaw.returnFrac, "recoil.camera.returnFrac", 0, 1),
        risePerSec: num(key, camRaw.risePerSec, "recoil.camera.risePerSec", 0) * DEG_TO_RAD,
        returnPerSec: num(key, camRaw.returnPerSec, "recoil.camera.returnPerSec", 0) * DEG_TO_RAD,
        recentrePerSec:
          num(key, camRaw.recentrePerSec, "recoil.camera.recentrePerSec", 0) * DEG_TO_RAD,
      },
      viewmodel: {
        kickBack: num(key, vmRaw.kickBack, "recoil.viewmodel.kickBack", 0),
        kickUp: num(key, vmRaw.kickUp, "recoil.viewmodel.kickUp", 0),
        kickRotDeg: num(key, vmRaw.kickRotDeg, "recoil.viewmodel.kickRotDeg", 0) * DEG_TO_RAD,
        risePerSec: num(key, vmRaw.risePerSec, "recoil.viewmodel.risePerSec", 0),
        returnPerSec: num(key, vmRaw.returnPerSec, "recoil.viewmodel.returnPerSec", 0),
      },
      traumaPerShot: num(key, recoilRaw.traumaPerShot, "recoil.traumaPerShot", 0, 1),
    },
    viewmodel: parseViewmodelPose(key, w.viewmodel),
    audio: strMap(key, w.audio, "audio"),
    assets: strMap(key, w.assets, "assets"),
  };
}

// ---------------------------------------------------------------------------
// Throwables
// ---------------------------------------------------------------------------

/**
 * What a thrown device DOES when its fuse runs out.
 *
 * The same shape of promise §8 makes about weapons, one level up: a new
 * throwable is a JSON file, and a genuinely new BEHAVIOUR costs one value here
 * and one branch in `server-raid/src/throwables.ts`. Four kinds shipped
 * together precisely so that promise was tested by more than one example —
 * `Explosive` is the base case, `Smoke` is the one that does no damage at all,
 * `Swarm` spawns children, and `LaserMine` waits indefinitely for someone else
 * to decide when it goes off.
 */
export const ThrowableKind = {
  Explosive: 0,
  Swarm: 1,
  LaserMine: 2,
  Smoke: 3,
} as const;
export type ThrowableKind = (typeof ThrowableKind)[keyof typeof ThrowableKind];

/** The seekers a `Swarm` fans out on impact. */
export interface SwarmConfig {
  readonly count: number;
  /** Speed each seeker leaves the burst at, m/s. */
  readonly fanSpeed: number;
  readonly lifeTicks: number;
  /** How close a target must come before a seeker starts hunting it. */
  readonly acquireRadiusM: number;
  readonly chaseSpeed: number;
  /** Radians per second of steering authority. See `steerTowards`. */
  readonly turnPerSec: number;
  /** How close it gets before going off. */
  readonly detonateRadiusM: number;
  /** Ticks after landing before a seeker can hurt anyone, including its owner. */
  readonly armTicks: number;
  /**
   * Radius of the hemisphere the seekers hold, metres.
   *
   * The DOME is the whole read of this weapon. Seekers that fan out and then
   * fall are six grenades scattered on the floor — you cannot see what area
   * they deny, so there is nothing to walk around. Seekers that climb to a
   * shell and hang there draw the radius in the air, and the enemy gets to
   * make a decision about it. `steerTowards` was already the mechanism; what
   * was missing was somewhere to steer to.
   */
  readonly domeRadiusM: number;
  /** How fast a seeker travels to its station on the dome, m/s. */
  readonly stationSpeed: number;
  /** Steering authority while stationing. Higher than `turnPerSec`: taking up
   * position is not a fight, and a seeker that took four seconds to arrive
   * would be a dome that formed after the fight was over. */
  readonly stationTurnPerSec: number;
  /**
   * Ticks of no progress toward a station before the seeker settles where it is.
   *
   * CLAUDE.md: "An AI pursuing a goal it cannot reach needs a way to give up.
   * Bound the attempt on progress, not on arrival." A dome thrown against a
   * wall puts half its stations inside that wall, and without this those
   * seekers press into it at zero speed for the rest of their lives.
   */
  readonly stationPatienceTicks: number;
}

/** The tripwire a `LaserMine` puts up once it has stuck to something. */
export interface MineConfig {
  /** Ticks between landing and going live. The window to shoot it in. */
  readonly armTicks: number;
  readonly beamRangeM: number;
  /** How close to the beam a body has to be to break it, metres. */
  readonly beamRadiusM: number;
  /** How long it sits there. A mine that outlives the raid is a mine forever. */
  readonly lifeTicks: number;
}

/** The cloud a `Smoke` grows. */
export interface SmokeConfig {
  readonly radiusM: number;
  readonly growTicks: number;
  readonly lifeTicks: number;
}

export interface ThrowableConfig {
  readonly id: number;
  readonly key: string;
  readonly name: string;
  readonly role: string;
  readonly kind: ThrowableKind;
  /** How many a player spawns with. */
  readonly carried: number;
  /**
   * Ticks from leaving the hand to going off. 0 means "never on its own" — the
   * mine, which waits for someone to walk into it.
   */
  readonly fuseTicks: number;
  readonly throwSpeed: number;
  /** Fraction of the throw speed added straight up, so a throw arcs. */
  readonly throwUpBias: number;
  /**
   * Whether holding the button runs the fuse down in the hand.
   *
   * Only the frag. Cooking is a risk/reward decision that needs a fuse long
   * enough to be worth shortening, and it is actively wrong on the other three:
   * a cooked smoke is a smoke that goes off in your face for no benefit.
   */
  readonly cookable: boolean;
  readonly body: ProjectileMaterial;
  readonly explosion: ExplosionSpec;
  readonly swarm: SwarmConfig;
  readonly mine: MineConfig;
  readonly smoke: SmokeConfig;
  readonly assets: Readonly<Record<string, string>>;
  readonly audio: Readonly<Record<string, string>>;
}

function parseThrowableKind(key: string, v: unknown): ThrowableKind {
  const s = str(key, v, "kind");
  if (s === "explosive") return ThrowableKind.Explosive;
  if (s === "swarm") return ThrowableKind.Swarm;
  if (s === "laser_mine") return ThrowableKind.LaserMine;
  if (s === "smoke") return ThrowableKind.Smoke;
  return fail(key, `unknown kind "${s}" — adding one is a sim change, see architecture §28`);
}

/**
 * Blocks that belong to one kind, refused on the others.
 *
 * Refused rather than ignored, exactly as `parseBurst` is: a `swarm` block on a
 * smoke grenade is somebody expecting a behaviour they are not going to get,
 * and a config that silently does nothing is the failure this file exists to
 * prevent.
 */
function requireBlock(
  key: string,
  raw: unknown,
  path: string,
  kind: ThrowableKind,
  wanted: ThrowableKind,
): Record<string, unknown> | null {
  if (kind !== wanted) {
    if (raw !== undefined) fail(key, `a "${path}" block belongs to a different kind`);
    return null;
  }
  return obj(key, raw, path);
}

export function parseThrowableConfig(key: string, raw: unknown): ThrowableConfig {
  const t = obj(key, raw, "root");
  const kind = parseThrowableKind(key, t.kind);
  const body = obj(key, t.body, "body");
  const boom = obj(key, t.explosion, "explosion");

  const sw = requireBlock(key, t.swarm, "swarm", kind, ThrowableKind.Swarm);
  const mine = requireBlock(key, t.mine, "mine", kind, ThrowableKind.LaserMine);
  const smoke = requireBlock(key, t.smoke, "smoke", kind, ThrowableKind.Smoke);

  const lethal = num(key, boom.lethalRadiusM, "explosion.lethalRadiusM", 0, 64);
  const radius = num(key, boom.radiusM, "explosion.radiusM", 0, 64);
  if (radius < lethal) fail(key, "explosion.radiusM must be at least lethalRadiusM");

  return {
    id: idOf("throwable", key),
    key,
    name: str(key, t.name, "name"),
    role: str(key, t.role, "role"),
    kind,
    carried: num(key, t.carried, "carried", 0, 255),
    // A u8 on the wire in the local block, like everything else that counts
    // down there.
    fuseTicks: num(key, t.fuseTicks, "fuseTicks", 0, 255),
    throwSpeed: num(key, t.throwSpeed, "throwSpeed", 0, 100),
    throwUpBias: num(key, t.throwUpBias, "throwUpBias", 0, 2),
    cookable: t.cookable === true,
    body: {
      radius: num(key, body.radius, "body.radius", 0.01, 2),
      gravity: num(key, body.gravity, "body.gravity", 0, 100),
      restitution: num(key, body.restitution, "body.restitution", 0, 1),
      friction: num(key, body.friction, "body.friction", 0, 1),
      dragPerSec: num(key, body.dragPerSec, "body.dragPerSec", 0, 20),
      restSpeed: num(key, body.restSpeed, "body.restSpeed", 0, 20),
      sticky: body.sticky === true,
    },
    explosion: makeExplosionSpec(
      num(key, boom.damage, "explosion.damage", 0, 1000),
      lethal,
      radius,
      num(key, boom.impulseNs, "explosion.impulseNs", 0, 5000),
      num(key, boom.trauma, "explosion.trauma", 0, 1),
    ),
    swarm: {
      count: sw === null ? 0 : num(key, sw.count, "swarm.count", 1, 24),
      fanSpeed: sw === null ? 0 : num(key, sw.fanSpeed, "swarm.fanSpeed", 0, 50),
      lifeTicks: sw === null ? 0 : num(key, sw.lifeTicks, "swarm.lifeTicks", 1, 65535),
      acquireRadiusM: sw === null ? 0 : num(key, sw.acquireRadiusM, "swarm.acquireRadiusM", 0, 64),
      chaseSpeed: sw === null ? 0 : num(key, sw.chaseSpeed, "swarm.chaseSpeed", 0, 50),
      turnPerSec: sw === null ? 0 : num(key, sw.turnPerSec, "swarm.turnPerSec", 0, 50),
      detonateRadiusM:
        sw === null ? 0 : num(key, sw.detonateRadiusM, "swarm.detonateRadiusM", 0, 16),
      armTicks: sw === null ? 0 : num(key, sw.armTicks, "swarm.armTicks", 0, 255),
      domeRadiusM: sw === null ? 0 : num(key, sw.domeRadiusM, "swarm.domeRadiusM", 0.1, 32),
      stationSpeed: sw === null ? 0 : num(key, sw.stationSpeed, "swarm.stationSpeed", 0, 50),
      stationTurnPerSec:
        sw === null ? 0 : num(key, sw.stationTurnPerSec, "swarm.stationTurnPerSec", 0, 50),
      stationPatienceTicks:
        sw === null ? 0 : num(key, sw.stationPatienceTicks, "swarm.stationPatienceTicks", 1, 600),
    },
    mine: {
      armTicks: mine === null ? 0 : num(key, mine.armTicks, "mine.armTicks", 0, 255),
      beamRangeM: mine === null ? 0 : num(key, mine.beamRangeM, "mine.beamRangeM", 0, 128),
      beamRadiusM: mine === null ? 0 : num(key, mine.beamRadiusM, "mine.beamRadiusM", 0, 8),
      lifeTicks: mine === null ? 0 : num(key, mine.lifeTicks, "mine.lifeTicks", 1, 65535),
    },
    smoke: {
      radiusM: smoke === null ? 0 : num(key, smoke.radiusM, "smoke.radiusM", 0, 64),
      growTicks: smoke === null ? 0 : num(key, smoke.growTicks, "smoke.growTicks", 1, 65535),
      lifeTicks: smoke === null ? 0 : num(key, smoke.lifeTicks, "smoke.lifeTicks", 1, 65535),
    },
    assets: strMap(key, t.assets, "assets"),
    audio: strMap(key, t.audio, "audio"),
  };
}

function parseEnemy(key: string, raw: unknown): EnemyConfig {
  const e = obj(key, raw, "root");
  const speed = obj(key, e.speed, "speed");
  const perception = obj(key, e.perception, "perception");
  const flight = obj(key, e.flight, "flight");
  const stability = obj(key, e.stability, "stability");
  const weapon = obj(key, e.weapon, "weapon");

  const fovDeg = num(key, perception.fovDeg, "perception.fovDeg", 1, 360);

  return {
    id: idOf("enemy", key),
    key,
    name: str(key, e.name, "name"),
    behaviour: str(key, e.behaviour, "behaviour"),
    health: num(key, e.health, "health", 1, 65535),
    hitbox: hitboxByName(str(key, e.hitbox, "hitbox")),
    hoverHeight: num(key, e.hoverHeight, "hoverHeight", 0, 64),
    patrolSpeed: num(key, speed.patrol, "speed.patrol", 0, 64),
    engageSpeed: num(key, speed.engage, "speed.engage", 0, 64),
    accel: num(key, speed.accel, "speed.accel", 0, 512),
    // Half-angle, because perception compares against a dot product.
    fovCos: Math.cos((fovDeg * 0.5) * DEG_TO_RAD),
    rangeM: num(key, perception.rangeM, "perception.rangeM", 0, 512),
    loseTargetTicks: num(key, perception.loseTargetTicks, "perception.loseTargetTicks", 0, 65535),
    flight: {
      turnRateRad: num(key, flight.turnRateDeg, "flight.turnRateDeg", 1, 3600) * DEG_TO_RAD,
      pitchRateRad: num(key, flight.pitchRateDeg, "flight.pitchRateDeg", 1, 3600) * DEG_TO_RAD,
      hoverStiffness: num(key, flight.hoverStiffness, "flight.hoverStiffness", 0, 512),
      hoverDamping: num(key, flight.hoverDamping, "flight.hoverDamping", 0, 512),
      bobAmplitude: num(key, flight.bobAmplitude, "flight.bobAmplitude", 0, 4),
      bobPerSec: num(key, flight.bobPerSec, "flight.bobPerSec", 0, 32),
    },
    stability: {
      aimToleranceRad:
        num(key, stability.aimToleranceDeg, "stability.aimToleranceDeg", 0, 180) * DEG_TO_RAD,
      knockPerDamage: num(key, stability.knockPerDamage, "stability.knockPerDamage", 0, 16),
      knockUpFrac: num(key, stability.knockUpFrac, "stability.knockUpFrac", 0, 4),
      instabilityPerDamage: num(
        key,
        stability.instabilityPerDamage,
        "stability.instabilityPerDamage",
        0,
        4,
      ),
      recoverPerSec: num(key, stability.recoverPerSec, "stability.recoverPerSec", 0.01, 64),
      fireThreshold: num(key, stability.fireThreshold, "stability.fireThreshold", 0, 4),
      wobbleRad: num(key, stability.wobbleDeg, "stability.wobbleDeg", 0, 180) * DEG_TO_RAD,
      spreadAddRad: num(key, stability.spreadAddDeg, "stability.spreadAddDeg", 0, 180) * DEG_TO_RAD,
      breakOffAbove: num(key, stability.breakOffAbove, "stability.breakOffAbove", 0, 4),
    },
    weapon: {
      damage: num(key, weapon.damage, "weapon.damage", 0, 255),
      intervalTicks: num(key, weapon.intervalTicks, "weapon.intervalTicks", 1, 65535),
      burst: num(key, weapon.burst, "weapon.burst", 1, 255),
      burstGapTicks: num(key, weapon.burstGapTicks, "weapon.burstGapTicks", 1, 65535),
      spreadRad: num(key, weapon.spreadDeg, "weapon.spreadDeg", 0, 180) * DEG_TO_RAD,
      rangeM: num(key, weapon.rangeM, "weapon.rangeM", 0, 512),
      windUpTicks: num(key, weapon.windUpTicks, "weapon.windUpTicks", 0, 65535),
    },
  };
}

// ---------------------------------------------------------------------------
// Registries, built once at module load.
// ---------------------------------------------------------------------------

function build<T extends { id: number; key: string }>(
  raw: Readonly<Record<string, unknown>>,
  parse: (key: string, value: unknown) => T,
): { byKey: Map<string, T>; byId: Map<number, T>; all: T[] } {
  const byKey = new Map<string, T>();
  const byId = new Map<number, T>();
  const all: T[] = [];
  for (const key of Object.keys(raw).sort()) {
    const cfg = parse(key, raw[key]);
    byKey.set(key, cfg);
    byId.set(cfg.id, cfg);
    all.push(cfg);
  }
  return { byKey, byId, all };
}

const weapons = build(RAW_WEAPONS, parseWeaponConfig);
const enemies = build(RAW_ENEMIES, parseEnemy);
const throwables = build(RAW_THROWABLES, parseThrowableConfig);

export const ALL_WEAPONS: readonly WeaponConfig[] = weapons.all;
export const ALL_ENEMIES: readonly EnemyConfig[] = enemies.all;
export const ALL_THROWABLES: readonly ThrowableConfig[] = throwables.all;

export function throwableByKey(key: string): ThrowableConfig {
  const cfg = throwables.byKey.get(key);
  if (cfg === undefined) throw new Error(`no throwable config "${key}"`);
  return cfg;
}

/** Undefined rather than a throw: the id came off the wire and may be garbage. */
export function throwableById(id: number): ThrowableConfig | undefined {
  return throwables.byId.get(id);
}

export function weaponByKey(key: string): WeaponConfig {
  const cfg = weapons.byKey.get(key);
  if (cfg === undefined) throw new Error(`no weapon config "${key}"`);
  return cfg;
}

/** Undefined rather than a throw: the id came off the wire and may be garbage. */
export function weaponById(id: number): WeaponConfig | undefined {
  return weapons.byId.get(id);
}

export function enemyByKey(key: string): EnemyConfig {
  const cfg = enemies.byKey.get(key);
  if (cfg === undefined) throw new Error(`no enemy config "${key}"`);
  return cfg;
}

export function enemyById(id: number): EnemyConfig | undefined {
  return enemies.byId.get(id);
}

/**
 * The weapon every player spawns with in M1, and still the reference gun.
 *
 * It is now a SECONDARY: the VK-9 was always a heavy sidearm — 220 RPM, 50
 * damage, a tank shell in a pistol frame — and calling it the primary was an
 * artefact of it being the only weapon that existed. Everything tuned against
 * it stays true; it just sits in the other hand now.
 */
export const M1_WEAPON = weaponByKey("vk9");
export const M1_DRONE = enemyByKey("sentry_drone");

/**
 * What a player spawns holding until M4's stash decides otherwise.
 *
 * Deliberately a pair of keys rather than two exported configs: the loadout is
 * a CHOICE, and the day the meta service starts making it, this constant is the
 * only thing that has to stop being a constant.
 */
export const DEFAULT_LOADOUT: readonly [string, string] = ["kr7", "vk9"];

/**
 * The throwables a player carries, in belt order, and how many slots there are.
 *
 * A fixed ORDER rather than a set, because `BUTTON.ThrowCycle` steps through it
 * and the step has to be the same on the server and in the HUD. Four is the
 * wire's limit as well as the belt's — the local block spends one byte per slot
 * on the count, every tick, for every client.
 */
export const THROWABLE_BELT: readonly string[] = ["frag", "swarm", "lasermine", "smoke"];
export const MAX_THROWABLE_SLOTS = 4;

/** The belt as configs, resolved once. Index is the slot the wire carries. */
export const THROWABLE_SLOTS: readonly ThrowableConfig[] = THROWABLE_BELT.map(throwableByKey);

/** Every weapon that may be carried in a given slot. Drives the dev picker. */
export function weaponsForSlot(kind: WeaponSlotKind): readonly WeaponConfig[] {
  return weapons.all.filter((w) => w.slotKind === kind);
}

/**
 * Rounds a beam weapon puts out per second of held beam, and how long it lasts.
 *
 * Exported because three different places wanted to divide a magazine by a
 * drain rate and get "seconds of death ray" — the HUD, the feel lab and the
 * bandwidth tool — and three copies of that division is three chances to write
 * it upside down.
 */
export function beamSeconds(cfg: WeaponConfig): number {
  if (cfg.fireMode !== FireMode.Beam || cfg.beam.drainPerTick <= 0) return 0;
  return cfg.magazine / cfg.beam.drainPerTick / TICK_HZ;
}

/**
 * Rounds per second this weapon can actually put on the wire, sustained.
 *
 * NOT `rpm / 60`. A burst weapon spends `cooldownTicks` doing nothing between
 * bursts and a beam fires exactly one sample per tick whatever its rpm says, so
 * `rpm` alone overstates both — which matters, because this is the number the
 * event-bandwidth budget is computed from and overstating it there is the
 * harmless direction only by luck.
 */
export function sustainedRoundsPerSec(cfg: WeaponConfig): number {
  if (cfg.fireMode === FireMode.Beam) return TICK_HZ;
  const raw = cfg.rpm / 60;
  if (cfg.fireMode !== FireMode.Burst) return raw;
  const burstSeconds = (cfg.burst.count - 1) / raw + cfg.burst.cooldownTicks / TICK_HZ;
  return burstSeconds > 0 ? cfg.burst.count / burstSeconds : raw;
}

/**
 * Damage after distance falloff, before the zone multiplier.
 * Exported so the feel lab can plot the curve rather than describing it.
 */
export function damageAtRange(cfg: WeaponConfig, distanceM: number): number {
  const table = cfg.falloff;
  if (distanceM <= table[0]![0]) return cfg.damage * table[0]![1];
  for (let i = 1; i < table.length; i++) {
    const [d1, m1] = table[i]!;
    if (distanceM <= d1) {
      const [d0, m0] = table[i - 1]!;
      const span = d1 - d0;
      const f = span <= 0 ? 1 : (distanceM - d0) / span;
      return cfg.damage * (m0 + (m1 - m0) * f);
    }
  }
  return cfg.damage * table[table.length - 1]![1];
}

/** Reload duration for the current magazine — empty reloads are slower. */
export function reloadTicks(cfg: WeaponConfig, ammoInMag: number): number {
  return ammoInMag > 0 ? cfg.reloadTacticalTicks : cfg.reloadEmptyTicks;
}

/**
 * Overwrite a weapon's tunable numbers in place. **Dev only.**
 *
 * The feel lab needs to move rate of fire, cone and recoil and see the result
 * without a restart, and it has to move them on the SERVER too — a sim number
 * changed on the client alone does not change the game, it changes what the
 * client PREDICTS, which shows up as reconciliation corrections and makes the
 * lab measure its own desync instead of the gun.
 *
 * So this exists, it mutates the shared config through a cast, and the raid
 * server exposes it behind `STEEL_FEEL_LAB=1` and nowhere else.
 *
 * Derived values are recomputed here rather than by the caller: `fireIntervalQ8`
 * is a function of `rpm`, and a lab that set one without the other would
 * produce a weapon whose displayed rate of fire and actual rate of fire
 * disagree — which is the single most confusing thing a tuning tool can do.
 */
export interface WeaponOverrides {
  rpm?: number;
  damage?: number;
  magazine?: number;
  reloadTacticalTicks?: number;
  reloadEmptyTicks?: number;
  adsTicks?: number;
  sprayResetTicks?: number;
  coneHipDeg?: number;
  coneAdsDeg?: number;
  bloomPerShotDeg?: number;
  bloomDecayDegPerSec?: number;
}

export function overrideWeapon(key: string, patch: WeaponOverrides): WeaponConfig {
  const cfg = weaponByKey(key) as {
    -readonly [K in keyof WeaponConfig]: WeaponConfig[K];
  };
  if (patch.rpm !== undefined && patch.rpm > 0) {
    cfg.rpm = patch.rpm;
    cfg.fireIntervalQ8 = Math.max(1, Math.round(((TICK_HZ * 60) / patch.rpm) * 256));
  }
  if (patch.damage !== undefined) cfg.damage = patch.damage;
  if (patch.magazine !== undefined) cfg.magazine = patch.magazine;
  if (patch.reloadTacticalTicks !== undefined) cfg.reloadTacticalTicks = patch.reloadTacticalTicks;
  if (patch.reloadEmptyTicks !== undefined) cfg.reloadEmptyTicks = patch.reloadEmptyTicks;
  if (patch.adsTicks !== undefined) cfg.adsTicks = patch.adsTicks;
  if (patch.sprayResetTicks !== undefined) cfg.sprayResetTicks = patch.sprayResetTicks;

  const cone = cfg.cone as { -readonly [K in keyof ConeConfig]: ConeConfig[K] };
  if (patch.coneHipDeg !== undefined) cone.hipBase = patch.coneHipDeg * DEG_TO_RAD;
  if (patch.coneAdsDeg !== undefined) cone.adsBase = patch.coneAdsDeg * DEG_TO_RAD;
  if (patch.bloomPerShotDeg !== undefined) cone.bloomPerShot = patch.bloomPerShotDeg * DEG_TO_RAD;
  if (patch.bloomDecayDegPerSec !== undefined) {
    cone.decayPerSec = patch.bloomDecayDegPerSec * DEG_TO_RAD;
  }
  return cfg as WeaponConfig;
}
