/**
 * The render-facing view of the game.
 *
 * Plain mutable objects, deliberately. The render layer reads these inside its
 * single `useFrame` and mutates Object3D refs; nothing here ever passes through
 * React state, because React state at 60Hz is the thing the whole architecture
 * is arranged to prevent.
 */

import type { Effects } from "./effects.ts";
import { effects } from "./effects.ts";
import type { RemoteRenderState } from "../net/interpolation.ts";

export interface LocalRenderState {
  x: number;
  y: number;
  z: number;
  /** Camera height above the feet, from the current hull. */
  eye: number;
  yaw: number;
  pitch: number;
  flags: number;
  health: number;
  ammoMag: number;
  ammoReserve: number;
  /**
   * Trauma shake, applied to the camera at render time ONLY.
   *
   * Deliberately separate from `yaw`/`pitch` rather than folded into them: the
   * aim the player is actually taking must not be moved by a screen effect, or
   * every explosion becomes a small mis-click. The camera shakes; the gun does
   * not.
   */
  shakePitch: number;
  shakeYaw: number;
  shakeRoll: number;
  ads: boolean;
  /** Current camera FOV, degrees, lerping between hip and ADS. */
  fov: number;
  /**
   * Server tick at which the local player went down, or 0 while alive.
   *
   * The respawn countdown is derived from this and `RESPAWN_TICKS` rather than
   * from a wall clock started on the client: the server decides when you come
   * back, and a local timer drifts against it by exactly the latency it took to
   * find out you were dead.
   */
  downedAtTick: number;
  /** Who put you there, for the death screen. Empty if it was not a player. */
  lastAttackerName: string;
  /** Health packs carried. Server-owned; arrives in the local block. */
  healthPacks: number;
  /**
   * The throwable belt. Server-owned, exactly like the health packs.
   *
   * Not predicted, and the HUD must not try: a thrown device is not a function
   * of the local command stream after the tick it leaves the hand, so the
   * counts are authority's to state. `cookTicks` is the fuse burning in the
   * player's hand, which is the one number a cooking player is looking at and
   * therefore the one that must not be a local guess.
   */
  throwSelected: number;
  throwCounts: number[];
  cookTicks: number;
  /** How far through the heal channel, 0..1. Zero when not healing. */
  healProgress: number;
  reloading: boolean;
  /**
   * How far through the reload, 0..1. Zero when not reloading.
   *
   * A boolean is enough to write "RELOADING" on the HUD and useless for
   * animating one: the animation has to land its magazine-out and
   * magazine-in beats against the REAL duration, which differs between a
   * tactical reload and an empty one. Derived from the predicted weapon's
   * `reloadEndTick`, so it is the same clock the ammo actually arrives on.
   */
  reloadProgress: number;
  /**
   * The weapon's current random-cone half-angle, degrees.
   *
   * Published by the loop from the predicted weapon so the crosshair can open
   * with it. The HUD must never recompute this: `currentCone` is a sim rule,
   * and a second copy of a sim rule in the view layer is how the crosshair ends
   * up lying about where the bullet goes.
   */
  coneDeg: number;
  /** `performance.now()` of the last empty trigger pull, for the click. */
  dryFireAt: number;

  // --- the active weapon's own states ---------------------------------------
  //
  // All predicted, all on the trigger's clock rather than the ack's. See the
  // block that publishes them in `game/loop.ts`.
  /** Rounds still owed by a committed burst. 0 on everything else. */
  burstRemaining: number;
  /** The discharge beam is live. */
  beaming: boolean;
  /** Beam wind-up, 0..1. Zero when nothing is charging. */
  chargeProgress: number;
  /** The amp is venting after burnout — the weapon can do nothing at all. */
  venting: boolean;
  /**
   * How far through raising the weapon after a swap, 0..1. 1 when settled.
   *
   * There is no separate "swapping" flag and no swap animation state: this
   * fraction IS the swap, and the viewmodel lifts the gun from below frame on
   * it. One number, so nothing can disagree about whether a swap is happening.
   */
  raiseProgress: number;
  /**
   * What pressing F right now would take, or "" when there is nothing.
   *
   * Computed by the loop from the map's racks and the player's own position
   * through the SAME range check the server uses (`rackAt`). A prompt derived
   * from a second definition of "close enough" would appear on a tick where the
   * key does nothing, which reads as an input bug and is not one.
   */
  interactPrompt: string;
}

/** One carried weapon, as the HUD and the viewmodel need it. */
export interface SlotRenderState {
  /** Config key, or "" for an empty slot. */
  key: string;
  name: string;
  role: string;
  /** Filename under `/assets/`, from the weapon's config. */
  viewmodelAsset: string;
  magazine: number;
  ammoMag: number;
  ammoReserve: number;
  /** Draws its ammunition as a charge bar rather than a round count. */
  beamWeapon: boolean;
}

export interface LoadoutRenderState {
  activeSlot: number;
  slots: SlotRenderState[];
}

function emptySlot(): SlotRenderState {
  return {
    key: "",
    name: "",
    role: "",
    viewmodelAsset: "",
    magazine: 0,
    ammoMag: 0,
    ammoReserve: 0,
    beamWeapon: false,
  };
}

/**
 * The raid, as the HUD needs it.
 *
 * Written from `S_RAID_STATE` at 1 Hz and from the local block at 30, and read
 * by the HUD through the same transient-subscription route everything else
 * takes. Nothing here is per-frame: the clock changes once a second and the
 * channel is a number the bar interpolates from.
 */
export interface RaidRenderState {
  /** True on a raid map. False in the dev room and the greybox. */
  active: boolean;
  /** `RAID_PHASE`. */
  phase: number;
  /** Ticks left on the clock. */
  ticksRemaining: number;
  /** Bit N is extraction zone N. */
  openZones: number;
  alive: number;
  extracted: number;
  coresRemaining: number;
  /** Data cores this player is carrying. From the local block, every tick. */
  cores: number;
  /** `CHANNEL` — what the bar is for. */
  channelKind: number;
  /** How far through, 0..1. */
  channelProgress: number;
  /** What the channel is against: a zone name, a vault name, a victim's name. */
  channelLabel: string;
  /**
   * The zone that opened most recently and when, for the announcement banner.
   * `performance.now()`, so the banner can fade on the render clock — it is a
   * view effect and nothing reads it back.
   */
  announcedZone: string;
  announcedAt: number;
  /** Set by `RAID_END`. The result screen reads it and nothing else does. */
  result: {
    /** True once the raid has ended FOR THIS PLAYER — extracted, or the clock. */
    shown: boolean;
    survived: boolean;
    reason: number;
    cores: number;
    kills: number;
  };
}

export interface NetStats {
  rttMs: number;
  snapshotHz: number;
  downKbPerSec: number;
  upKbPerSec: number;
  serverTick: number;
  clientTick: number;
  ackedClientTick: number;
  unackedCommands: number;
  /** Prediction corrections since connect, and the error that caused them. */
  corrections: number;
  lastErrorM: number;
  worstErrorM: number;
  /** Snapshots received but unusable — out of order, duplicate, or stale baseline. */
  snapshotsDropped: number;
  /** Reliable events applied since connect. */
  eventsIn: number;
  bufferedFrames: number;
  interpDelayMs: number;
  /** Smoothed depth of our command queue on the server. Should sit near 1.5. */
  serverInputBacklog: number;
  /** Tick-rate multiplier the steering loop is applying. Should sit near 1.0. */
  tickScale: number;
  fps: number;
  /** Rounds the local player has fired, and how many the server confirmed hit. */
  shotsFired: number;
  hitsConfirmed: number;
}

export const gameState = {
  connected: false,
  yourEid: 0,
  mapId: 0,
  /** `WELCOME_FLAG` bits: what this server is willing to do. 0 until welcomed. */
  serverFlags: 0,
  local: {
    x: 0,
    y: 0,
    z: 0,
    eye: 1.6,
    yaw: 0,
    pitch: 0,
    flags: 0,
    health: 100,
    ammoMag: 0,
    ammoReserve: 0,
    shakePitch: 0,
    shakeYaw: 0,
    shakeRoll: 0,
    ads: false,
    fov: 90,
    downedAtTick: 0,
    lastAttackerName: "",
    healthPacks: 0,
    throwSelected: 0,
    throwCounts: [0, 0, 0, 0],
    cookTicks: 0,
    healProgress: 0,
    reloading: false,
    reloadProgress: 0,
    coneDeg: 0,
    dryFireAt: 0,
    burstRemaining: 0,
    beaming: false,
    chargeProgress: 0,
    venting: false,
    raiseProgress: 1,
    interactPrompt: "",
  } as LocalRenderState,
  /**
   * What the player is carrying. Written by the loop whenever it changes, read
   * by the HUD and the viewmodel.
   *
   * A plain object rather than React state even though it changes rarely: the
   * viewmodel reads it inside `useFrame` to decide which model is up, and one
   * object that some consumers subscribe to and others poll is one object with
   * two sources of truth.
   */
  loadout: {
    activeSlot: 0,
    slots: [emptySlot(), emptySlot()],
  } as LoadoutRenderState,
  raid: {
    active: false,
    phase: 0,
    ticksRemaining: 0,
    openZones: 0,
    alive: 0,
    extracted: 0,
    coresRemaining: 0,
    cores: 0,
    channelKind: 0,
    channelProgress: 0,
    channelLabel: "",
    announcedZone: "",
    announcedAt: 0,
    result: { shown: false, survived: false, reason: 0, cores: 0, kills: 0 },
  } as RaidRenderState,
  /** Owned by the interpolator; the render layer only reads it. */
  remotes: new Map<number, RemoteRenderState>() as ReadonlyMap<number, RemoteRenderState>,
  /** Transient combat effects. Owned by the loop; the render layer only reads. */
  effects: effects as Effects,
  /**
   * Viewmodel kick, in view space. Written by the loop from `feel/recoil.ts`,
   * read by the render layer. Plain numbers rather than the `ViewmodelKick`
   * object so the render layer never reaches into a feel system's internals.
   */
  viewmodel: {
    offsetX: 0,
    offsetY: 0,
    offsetZ: 0,
    rotX: 0,
    rotY: 0,
    rotZ: 0,
  },
  net: {
    rttMs: 0,
    snapshotHz: 0,
    downKbPerSec: 0,
    upKbPerSec: 0,
    serverTick: 0,
    clientTick: 0,
    ackedClientTick: 0,
    unackedCommands: 0,
    corrections: 0,
    lastErrorM: 0,
    worstErrorM: 0,
    snapshotsDropped: 0,
    eventsIn: 0,
    bufferedFrames: 0,
    interpDelayMs: 0,
    serverInputBacklog: 0,
    tickScale: 1,
    fps: 0,
    shotsFired: 0,
    hitsConfirmed: 0,
  } as NetStats,
};

export type GameState = typeof gameState;
