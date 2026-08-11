/**
 * The deterministic character step.
 *
 * THIS IS THE ONLY IMPLEMENTATION. The client calls it to predict, the server
 * calls it for authority. If a second one ever appears, prediction will drift
 * and the drift will be blamed on the network for a month.
 *
 * Determinism rules obeyed here:
 *  - no `Math.random` (see sim/rng.ts)
 *  - no `Math.sin`/`Math.cos` (see sim/trig.ts)
 *  - no wall-clock time; `dt` is always TICK_DT because one command is one tick
 *  - iteration order over world geometry is stable (see sim/collision.ts)
 */

import {
  BUTTON,
  DEV_STATE,
  MOVE,
  PROP,
  STATE,
  TICK_DT,
  WORLD_MAX_XZ,
  WORLD_MAX_Y,
  WORLD_MIN_XZ,
  WORLD_MIN_Y,
} from "./constants.ts";
import {
  moveAndSlide,
  overlapsId,
  probeGround,
  type Aabb,
  type CollisionWorld,
  type Hull,
  type MoveResult,
} from "./collision.ts";
import { stepHeal } from "./heal.ts";
import { dcos, dsin } from "./trig.ts";

/**
 * One tick of player intent. Values are POST-QUANTISATION: the client rounds
 * them through `protocol/quantize.ts` before predicting with them, so it
 * predicts from exactly the bytes the server will decode. Skipping that step is
 * a guaranteed one-correction-per-tick reconciliation loop.
 */
export interface Command {
  /** Client tick this command belongs to. One command is one tick. */
  tick: number;
  buttons: number;
  /** Strafe, -1..1. */
  moveX: number;
  /** Forward, -1..1. */
  moveY: number;
  /** Radians. */
  yaw: number;
  /** Radians, clamped to ±π/2. */
  pitch: number;
  /**
   * Where within this tick the trigger was pulled, 0–255 mapping to 0–33.33 ms.
   *
   * A 30 Hz tick quantises fire time to 33 ms, which at a 250–400 ms TTK is
   * 8–13% of a kill (docs/architecture.md §3). Movement ignores this field
   * entirely — one command is still exactly one step — but the weapon step
   * stamps it onto the shot and the server rewinds to `tickTime + subtick`.
   */
  subtick: number;
}

export interface CharacterState {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  yaw: number;
  pitch: number;
  /** STATE bitfield. */
  flags: number;
  /** Ticks since leaving the ground, for coyote-time jumps. */
  coyoteTicks: number;
  /**
   * Dev-only flags — `DEV_STATE`. Zero in a real raid.
   *
   * They live on the character state, and therefore inside the shared step,
   * for the same reason `STATE.Downed` does: a dev power the server applies and
   * the client does not predict is a correction on every tick it is active.
   * Noclip in particular would be unusable that way — you would fly forward and
   * be dragged back thirty times a second.
   */
  devFlags: number;
  /**
   * The one dynamic body currently being pushed out of the way, or 0.
   *
   * This is simulation state, not a rendering nicety: it is derived from the
   * command stream, so replaying commands reproduces it exactly and both sides
   * arrive at the same answer. See PROP.yieldTicks.
   */
  yieldPropEid: number;
  yieldTicks: number;
  /**
   * Health packs carried, and the heal channel.
   *
   * Both live on the character state, and therefore inside the shared step, for
   * the same reason `devFlags` and `STATE.Downed` do: a channel the server runs
   * and the client does not predict is a correction for every tick it is
   * active, and this one lasts a second. `healTicks` counts DOWN and is zero
   * when idle.
   *
   * `lastUse` is the edge detector. It has to exist because the server may
   * fabricate a command when its input queue is dry, and a fabricated command
   * repeats the last button state — without an edge, a held `Use` would start a
   * fresh channel every tick and drain the whole inventory.
   */
  healthPacks: number;
  healTicks: number;
  lastUse: number;
  /**
   * Set by `stepHeal` on the tick the channel completes. Read by the server.
   *
   * Deliberately a field rather than a return value: `stepCharacter` already
   * returns a `MoveResult` about collision, and threading an unrelated boolean
   * through it would make every caller that only wants to move care about
   * healing.
   */
  healCompleted: boolean;
}

export function createCharacterState(x = 0, y = 0, z = 0): CharacterState {
  return {
    x,
    y,
    z,
    vx: 0,
    vy: 0,
    vz: 0,
    yaw: 0,
    pitch: 0,
    flags: 0,
    coyoteTicks: 0,
    healthPacks: 0,
    healTicks: 0,
    lastUse: 0,
    healCompleted: false,
    devFlags: 0,
    yieldPropEid: 0,
    yieldTicks: 0,
  };
}

export function copyCharacterState(src: CharacterState, dst: CharacterState): CharacterState {
  dst.x = src.x;
  dst.y = src.y;
  dst.z = src.z;
  dst.vx = src.vx;
  dst.vy = src.vy;
  dst.vz = src.vz;
  dst.yaw = src.yaw;
  dst.pitch = src.pitch;
  dst.flags = src.flags;
  dst.coyoteTicks = src.coyoteTicks;
  dst.devFlags = src.devFlags;
  dst.yieldPropEid = src.yieldPropEid;
  dst.yieldTicks = src.yieldTicks;
  dst.healthPacks = src.healthPacks;
  dst.healTicks = src.healTicks;
  dst.lastUse = src.lastUse;
  dst.healCompleted = src.healCompleted;
  return dst;
}

/** A dead player's command: their look angles, and no intent at all. */
const downedCmd: Command = {
  tick: 0,
  buttons: 0,
  moveX: 0,
  moveY: 0,
  yaw: 0,
  pitch: 0,
  subtick: 0,
};

/** Reused result for the steps that do not touch the collision world. */
const nullResult: MoveResult = {
  x: 0,
  y: 0,
  z: 0,
  vx: 0,
  vy: 0,
  vz: 0,
  grounded: false,
  contacts: [],
  contactCount: 0,
};

function moveNothing(s: CharacterState): MoveResult {
  nullResult.x = s.x;
  nullResult.y = s.y;
  nullResult.z = s.z;
  nullResult.vx = 0;
  nullResult.vy = 0;
  nullResult.vz = 0;
  nullResult.grounded = false;
  nullResult.contactCount = 0;
  return nullResult;
}

/**
 * Noclip: fly, and pass through everything.
 *
 * No gravity, no collision, no friction — position is integrated straight from
 * intent. Jump goes up and crouch goes down, which is the convention every
 * engine uses and the only one nobody has to be told.
 *
 * It still runs through `clampToWorld`, because the wire format cannot
 * represent a position outside the world bounds and a noclipping developer is
 * exactly the person who will try.
 */
function stepNoclip(s: CharacterState, cmd: Command, dt: number): MoveResult {
  const sy = dsin(s.yaw);
  const cy = dcos(s.yaw);
  const cp = dcos(s.pitch);
  // Fly along the LOOK direction, not the ground plane: a noclip that cannot
  // go up a lift shaft is a noclip nobody uses.
  const forwardX = -sy * cp;
  const forwardY = dsin(s.pitch);
  const forwardZ = -cy * cp;

  let vx = cy * cmd.moveX + forwardX * cmd.moveY;
  let vy = forwardY * cmd.moveY;
  let vz = -sy * cmd.moveX + forwardZ * cmd.moveY;
  if ((cmd.buttons & (1 << BUTTON.Jump)) !== 0) vy += 1;
  if ((cmd.buttons & (1 << BUTTON.Crouch)) !== 0) vy -= 1;

  const len = Math.sqrt(vx * vx + vy * vy + vz * vz);
  if (len > 1) {
    vx /= len;
    vy /= len;
    vz /= len;
  }

  const speed =
    MOVE.maxGroundSpeed * ((cmd.buttons & (1 << BUTTON.Sprint)) !== 0 ? NOCLIP_BOOST : 1);
  s.vx = vx * speed;
  s.vy = vy * speed;
  s.vz = vz * speed;
  s.x += s.vx * dt;
  s.y += s.vy * dt;
  s.z += s.vz * dt;
  s.flags &= ~(STATE.Grounded | STATE.Crouched | STATE.Sprinting);
  s.coyoteTicks = 0;
  clampToWorld(s);

  nullResult.x = s.x;
  nullResult.y = s.y;
  nullResult.z = s.z;
  nullResult.vx = s.vx;
  nullResult.vy = s.vy;
  nullResult.vz = s.vz;
  nullResult.grounded = false;
  nullResult.contactCount = 0;
  return nullResult;
}

/** Sprint multiplier while noclipping. A dev room is 100 m across. */
const NOCLIP_BOOST = 4;

const standHull: Hull = { radius: MOVE.hullRadius, height: MOVE.hullHeight };
const crouchHull: Hull = { radius: MOVE.hullRadius, height: MOVE.hullCrouchHeight };

export function hullFor(flags: number): Hull {
  return flags & STATE.Crouched ? crouchHull : standHull;
}

/** Camera height above the entity origin, which sits at the feet. */
export function eyeHeight(flags: number): number {
  return hullFor(flags).height * MOVE.eyeHeightFrac;
}

const overheadScratch: Aabb[] = [];

/** True if the hull can grow back to standing height where it currently is. */
function canStand(s: CharacterState, world: CollisionWorld): boolean {
  overheadScratch.length = 0;
  world.query(
    s.x - MOVE.hullRadius,
    s.y + MOVE.hullCrouchHeight,
    s.z - MOVE.hullRadius,
    s.x + MOVE.hullRadius,
    s.y + MOVE.hullHeight,
    s.z + MOVE.hullRadius,
    overheadScratch,
  );
  return overheadScratch.length === 0;
}

const accelOut = { x: 0, z: 0 };

/** Quake-family acceleration: only accelerate up to `wishSpeed` along `wish`. */
function accelerate(
  vx: number,
  vz: number,
  wishX: number,
  wishZ: number,
  wishSpeed: number,
  accel: number,
  dt: number,
): void {
  accelOut.x = vx;
  accelOut.z = vz;
  const current = vx * wishX + vz * wishZ;
  const add = wishSpeed - current;
  if (add <= 0) return;
  let accelSpeed = accel * dt * wishSpeed;
  if (accelSpeed > add) accelSpeed = add;
  accelOut.x = vx + wishX * accelSpeed;
  accelOut.z = vz + wishZ * accelSpeed;
}

function applyFriction(s: CharacterState, dt: number): void {
  const speed = Math.sqrt(s.vx * s.vx + s.vz * s.vz);
  if (speed <= 0) return;
  const control = speed < MOVE.stopSpeed ? MOVE.stopSpeed : speed;
  const drop = control * MOVE.friction * dt;
  let newSpeed = speed - drop;
  if (newSpeed < 0) newSpeed = 0;
  const scale = newSpeed / speed;
  s.vx *= scale;
  s.vz *= scale;
}

function clampToWorld(s: CharacterState): void {
  // The wire format cannot represent anything outside these bounds, so a body
  // that escaped them would teleport on the next snapshot instead of just
  // being out of bounds. Clamp in the sim, on both sides, identically.
  if (s.x < WORLD_MIN_XZ) s.x = WORLD_MIN_XZ;
  else if (s.x > WORLD_MAX_XZ) s.x = WORLD_MAX_XZ;
  if (s.z < WORLD_MIN_XZ) s.z = WORLD_MIN_XZ;
  else if (s.z > WORLD_MAX_XZ) s.z = WORLD_MAX_XZ;
  if (s.y < WORLD_MIN_Y) s.y = WORLD_MIN_Y;
  else if (s.y > WORLD_MAX_Y) s.y = WORLD_MAX_Y;
}

/**
 * Advance one character by exactly one tick. Mutates `s` in place.
 * `dt` is a parameter only so tests can prove the step is dt-independent; the
 * game always passes TICK_DT.
 *
 * Returns the move result, whose `contacts` name what was run into. The server
 * uses that to push crates; the client ignores it, because a crate's reaction
 * comes back over the wire rather than being predicted. The returned object is
 * reused — copy anything you intend to keep.
 */
export function stepCharacter(
  s: CharacterState,
  cmd: Command,
  world: CollisionWorld,
  dt: number = TICK_DT,
): MoveResult {
  s.yaw = cmd.yaw;
  s.pitch = cmd.pitch;

  // The heal channel advances here, inside the shared step, so both prediction
  // and authority get it without either having to remember to call it — the
  // same reasoning as gravity being part of the move rather than the caller's
  // job. `healCompleted` is read by the server, which is the only side that
  // turns a completed channel into health.
  s.healCompleted = stepHeal(s, cmd);

  /**
   * Death is a SIMULATED state, not a skipped step.
   *
   * The obvious implementation is for the server to notice the player is dead
   * and skip them. It is also the single worst thing it can do, because the
   * command has already been consumed and acked by then: the server reports "I
   * processed tick N" and then does not move, while the client — which has no
   * idea it is dead — keeps predicting. For the 90 ticks of a death that is 90
   * corrections, felt as being stuck on nothing while something drags you
   * backwards, followed by a teleport when the respawn lands.
   *
   * `STATE.Downed` is replicated in the local block, so the client adopts it on
   * the next snapshot and predicts the freeze itself from then on. One command
   * is still one step; the step just does almost nothing. The cost is a single
   * correction at the moment of death, which is a real round trip and cannot be
   * predicted away by anybody.
   */
  // --- dev powers ----------------------------------------------------------
  // Both are simulated on BOTH sides, from state the client is told about on
  // every ack. A dev power that only the server knows is a correction loop.
  if ((s.devFlags & DEV_STATE.Frozen) !== 0) {
    s.vx = 0;
    s.vy = 0;
    s.vz = 0;
    return moveNothing(s);
  }
  if ((s.devFlags & DEV_STATE.Noclip) !== 0) {
    return stepNoclip(s, cmd, dt);
  }

  const downed = (s.flags & STATE.Downed) !== 0;
  if (downed) {
    // No input, no jump, no crouch toggle. Gravity and collision still run, so
    // a body dropped off a ledge lands instead of hanging in the air.
    s.flags &= ~(STATE.Sprinting | STATE.Ads);
    downedCmd.tick = cmd.tick;
    downedCmd.yaw = cmd.yaw;
    downedCmd.pitch = cmd.pitch;
    cmd = downedCmd;
  }

  const wantsCrouch = (cmd.buttons & (1 << BUTTON.Crouch)) !== 0;
  const wasCrouched = (s.flags & STATE.Crouched) !== 0;
  let crouched = wantsCrouch;
  if (wasCrouched && !wantsCrouch && !canStand(s, world)) crouched = true;
  s.flags = crouched ? s.flags | STATE.Crouched : s.flags & ~STATE.Crouched;

  const ads = (cmd.buttons & (1 << BUTTON.Ads)) !== 0;
  s.flags = ads ? s.flags | STATE.Ads : s.flags & ~STATE.Ads;

  // Wish direction in world space from the quantised yaw.
  const sy = dsin(s.yaw);
  const cy = dcos(s.yaw);
  const forwardX = -sy;
  const forwardZ = -cy;
  const rightX = cy;
  const rightZ = -sy;

  let wishX = rightX * cmd.moveX + forwardX * cmd.moveY;
  let wishZ = rightZ * cmd.moveX + forwardZ * cmd.moveY;
  const wishLen = Math.sqrt(wishX * wishX + wishZ * wishZ);
  if (wishLen > 1) {
    wishX /= wishLen;
    wishZ /= wishLen;
  }

  const sprinting =
    (cmd.buttons & (1 << BUTTON.Sprint)) !== 0 && !crouched && !ads && cmd.moveY > 0;
  s.flags = sprinting ? s.flags | STATE.Sprinting : s.flags & ~STATE.Sprinting;

  let speedMult = 1;
  if (crouched) speedMult = MOVE.crouchSpeedMult;
  else if (sprinting) speedMult = MOVE.sprintSpeedMult;
  const wishSpeed = MOVE.maxGroundSpeed * speedMult * (wishLen > 1 ? 1 : wishLen);

  const grounded = (s.flags & STATE.Grounded) !== 0;

  if (grounded) {
    applyFriction(s, dt);
    accelerate(s.vx, s.vz, wishX, wishZ, wishSpeed, MOVE.groundAccel, dt);
    s.vx = accelOut.x;
    s.vz = accelOut.z;
    s.vy = 0;
  } else {
    const airWishSpeed = Math.min(wishSpeed, MOVE.maxAirSpeed);
    accelerate(
      s.vx,
      s.vz,
      wishX,
      wishZ,
      airWishSpeed,
      MOVE.airAccel * MOVE.airControl,
      dt,
    );
    s.vx = accelOut.x;
    s.vz = accelOut.z;
    s.vy -= MOVE.gravity * dt;
  }

  const canJump = grounded || s.coyoteTicks < MOVE.coyoteTicks;
  if ((cmd.buttons & (1 << BUTTON.Jump)) !== 0 && canJump) {
    s.vy = MOVE.jumpSpeed;
    s.flags &= ~STATE.Grounded;
    s.coyoteTicks = MOVE.coyoteTicks;
  }

  const hull = hullFor(s.flags);

  // A crate we are already leaning on is passed through. The client cannot
  // predict WHERE the crate goes, but it can predict THAT it gets out of the
  // way, because contact is a function of the command stream both sides run.
  // Without this the client stays blocked for a full round trip while the
  // server has already shoved the crate — felt as a stick, then a lurch.
  const ignoreId = s.yieldTicks > 0 ? s.yieldPropEid : 0;

  // Step-up is only offered while the player has something under them. Allowing
  // it mid-air turns a jump that clips a ledge into a climb, and a fall past a
  // balcony into a landing on it.
  const canStep = (s.flags & STATE.Grounded) !== 0 || s.coyoteTicks < MOVE.coyoteTicks;
  const r = moveAndSlide(
    s.x,
    s.y,
    s.z,
    s.vx,
    s.vy,
    s.vz,
    dt,
    hull,
    world,
    ignoreId,
    canStep ? MOVE.stepHeight : 0,
  );
  s.x = r.x;
  s.y = r.y;
  s.z = r.z;
  s.vx = r.vx;
  s.vy = r.vy;
  s.vz = r.vz;

  // Grounded is decided after the move, by probe, not by whatever the slide
  // happened to touch — otherwise brushing a wall while falling reads as ground.
  const onGround =
    (r.grounded && s.vy <= 0) ||
    (s.vy <= 0 && probeGround(s.x, s.y, s.z, MOVE.groundProbe, hull, world, ignoreId));
  if (onGround) {
    s.flags |= STATE.Grounded;
    s.coyoteTicks = 0;
    if (s.vy < 0) s.vy = 0;
  } else {
    s.flags &= ~STATE.Grounded;
    if (s.coyoteTicks < 255) s.coyoteTicks++;
  }

  clampToWorld(s);
  updateYield(s, r, hull, world);
  return r;
}

/**
 * Decide which dynamic body, if any, is being pushed out of the way next tick.
 *
 * Pure function of the state and this step's contacts, so prediction and
 * authority agree without anything crossing the wire. Two ways to hold a yield
 * open: running into the thing, and still being inside it — the second matters
 * because a crate that has stopped around the player must not suddenly become
 * a wall and eject them.
 */
function updateYield(
  s: CharacterState,
  r: MoveResult,
  hull: Hull,
  world: CollisionWorld,
): void {
  if (s.yieldTicks > 0) s.yieldTicks--;

  for (let i = 0; i < r.contactCount; i++) {
    const c = r.contacts[i]!;
    if (c.id === 0) continue; // immovable world geometry
    if (c.ny > PROP.maxPushNormalY) continue; // stood on, not walked into
    if (c.impactSpeed < PROP.minPushSpeed) continue; // a graze
    s.yieldPropEid = c.id;
    s.yieldTicks = PROP.yieldTicks;
  }

  // Still overlapping what we yielded? Keep passing through it until we are
  // clear, or the next step would shove us out of it.
  if (s.yieldPropEid !== 0 && overlapsId(s.x, s.y, s.z, hull, world, s.yieldPropEid)) {
    if (s.yieldTicks < 1) s.yieldTicks = 1;
  }

  if (s.yieldTicks === 0) s.yieldPropEid = 0;
}
