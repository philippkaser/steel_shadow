/**
 * The game loop: a fixed-step accumulator on its own rAF.
 *
 * It is not a `useFrame`. React's frame callback drives *rendering*; the
 * simulation has to advance in fixed 33.33ms steps regardless of how often the
 * display refreshes, and it must keep doing so when the renderer is throttled.
 * Keeping the two separate is what makes "React is a view layer" structural
 * rather than a habit.
 *
 * M1 added the combat half: the weapon is predicted alongside movement, the
 * muzzle event plays on the same frame the trigger is pulled, and the server's
 * events (hit confirms, other people's gunfire, impacts) arrive on the reliable
 * channel and are turned into effects here. Nothing in this file imports three
 * or react — the render layer reads the plain objects this produces.
 */

import {
  ARCHETYPE,
  BUTTON,
  COMMAND_REDUNDANCY,
  CompositeWorld,
  DynamicBoxWorld,
  EventId,
  FireMode,
  GREYBOX_M0_WORLD,
  HIT_FLAG,
  IMPACT_FLAG,
  IMPACT_MATERIAL,
  PICKUP,
  PROP,
  PROP_STATE,
  RELOAD_PHASE,
  THROWABLE_STATE,
  ThrowableKind,
  throwableById,
  SLOT_COUNT,
  STATE,
  activeConfig,
  activeWeapon,
  configForSlot,
  currentCone,
  TICK_DT,
  TICK_MS,
  dequantizePosXZ,
  dequantizePosY,
  dequantizeQuat,
  eyeHeight,
  mapById,
  mapWorldById,
  rackAt,
  raycastWorld,
  weaponByKey,
  weaponById,
  readDamageTaken,
  readHitConfirm,
  readExplosion,
  readImpact,
  readShotFired,
  readExtract,
  readZoneOpen,
  readLoot,
  readRaidEnd,
  CHANNEL,
  INTERACT_KIND,
  channelTicksFor,
  createInteractTarget,
  interactionAt,
  zoneById,
  type BinaryReader,
  type ContainerRef,
  type LocalBlock,
  type RaidState,
  type DecodedEvent,
  type DecodedSnapshot,
  type EntitySnapshot,
  type FiredShot,
  type GameMap,
  type LoadoutStepResult,
  type Welcome,
  type WeaponConfig,
  type WireCommand,
} from "@steel/shared";
import { applyWeaponFeel, feel } from "../feel/config.ts";
import { ViewmodelLocomotion, type LocomotionInput } from "../feel/locomotion.ts";
import { approach } from "../feel/smoothing.ts";
import { CameraKick, TraumaShake, ViewmodelKick,
  healPose,
  reloadPose,
  type ReloadPose,
} from "../feel/recoil.ts";
import { Connection } from "../net/connection.ts";
import { Interpolator } from "../net/interpolation.ts";
import { Prediction } from "../net/prediction.ts";
import { TickSteering } from "../net/tickSteering.ts";
import { TransportState } from "../net/transport.ts";
import {
  createDecalPlacement,
  fitDecalToCube,
  fitDecalToWorld,
} from "./decals.ts";
import { BEAM_STYLE, LOCAL_BEAM_SHOOTER, effects } from "./effects.ts";
import { InputSampler } from "./input.ts";
import { gameState } from "./state.ts";

/** Reused every frame — the frame allocates nothing. */
const reloadPoseScratch: ReloadPose = { offsetY: 0, offsetZ: 0, rotX: 0, rotZ: 0 };
const healPoseScratch: ReloadPose = { offsetY: 0, offsetZ: 0, rotX: 0, rotZ: 0 };
const locomotionInput: LocomotionInput = {
  speed: 0,
  strafe: 0,
  forward: 0,
  verticalSpeed: 0,
  flags: 0,
};

const RAD_TO_DEG = 57.29577951308232;
const quatScratch = { x: 0, y: 0, z: 0, w: 1 };
const lookDelta = { pitch: 0, yaw: 0 };

/** Reused event payload structs — decoding one must not allocate. */
const shotFiredEvent = {
  shooter: 0,
  weaponId: 0,
  shotIndex: 0,
  x: 0,
  y: 0,
  z: 0,
  dirX: 0,
  dirY: 0,
  dirZ: 0,
  subtick: 0,
};
const impactEvent = { x: 0, y: 0, z: 0, nx: 0, ny: 0, nz: 0, material: 0, flags: 0 };
/** Reused by `spawnImpact`; `Effects.impact` copies out of it immediately. */
const decalPlacement = createDecalPlacement();
const explosionEvent = { x: 0, y: 0, z: 0, radiusM: 0, kind: 0 };
const hitConfirmEvent = { victim: 0, damage: 0, zone: 0, flags: 0 };
const damageTakenEvent = { attacker: 0, damage: 0, dirYaw: 0 };
const extractEvent = { zoneId: 0, phase: 0, progress: 0 };
const zoneOpenEvent = { zoneId: 0, x: 0, y: 0, z: 0 };
const lootEvent = { containerEid: 0, cores: 0, ammo: 0, packs: 0 };
const raidEndEvent = { reason: 0, survived: 0, cores: 0, kills: 0 };
/** Reused by the per-frame prompt. `interactionAt` writes into it. */
const interactScratch = createInteractTarget();


/**
 * How often a beam produces a full impact event, in samples.
 *
 * The beam resolves 30 times a second and every impact is a burst, twelve
 * pieces of debris and a dust cloud. At 1:1 that is one player emptying every
 * particle pool in the game three times a second, so nobody else's rounds
 * appear to land at all. Every third sample is still a continuous shower.
 */
const BEAM_IMPACT_EVERY = 3;

/** Guard against a monster dt after a tab has been backgrounded. */
const MAX_FRAME_DT = 0.25;
const STATS_INTERVAL_MS = 250;

export interface GameClientOptions {
  url: string;
  name: string;
  /** Fraction of outgoing input packets to drop in dev. See wsTransport. */
  inputLossRate?: number;
  onStatus?: (status: string) => void;
  /**
   * Called when the server puts us on a different map.
   *
   * This is the ONE place the render layer is allowed a re-render driven by the
   * game loop, because the scene graph has to be rebuilt from different
   * geometry — and it happens a handful of times per session, not per frame.
   */
  onMapChange?: (mapId: number) => void;
  /**
   * Called on the first welcome with the server's `WELCOME_FLAG` bits.
   *
   * What the server is willing to do is the server's answer, not a query
   * parameter's. `?dev=1` against a production server used to produce a dev
   * panel whose every button was silently dropped.
   */
  onCapabilities?: (flags: number) => void;
  /**
   * What the server did with a `C_DEV`, in words. The console prints it.
   *
   * `Room.runDevCommand` has always produced this string and always thrown it
   * into a server-side log — which is the wrong place for it, because the
   * person who needs to know a command was refused is the one who typed it.
   */
  onDevReply?: (ok: boolean, text: string) => void;
}

export class GameClient {
  readonly input: InputSampler;

  /** Feel systems. Two independent recoil models plus the trauma shake. */
  readonly cameraKick = new CameraKick();
  readonly viewmodelKick = new ViewmodelKick();
  readonly shake = new TraumaShake();

  /**
   * Crate bounds, rebuilt from the newest snapshot.
   *
   * Prediction has to collide against the same crates the server does, or the
   * player walks through them locally and gets shoved back out on every ack.
   * Deliberately built from the newest RECEIVED snapshot rather than the
   * interpolated render state: the server resolves movement against where the
   * crates were at the end of the previous tick, and the newest snapshot is
   * exactly that. For a crate at rest the two are byte-identical, so prediction
   * stays exact — which is the case that matters, since crates are at rest
   * almost all of the time.
   */
  private readonly propBounds = new DynamicBoxWorld();
  private readonly collision = new CompositeWorld(GREYBOX_M0_WORLD, this.propBounds);
  /**
   * Every crate, moving or not — what the predicted IMPACT is cast against.
   *
   * Movement may only collide against crates both sides agree on, which means
   * the asleep ones. A round has no such constraint, and the server resolves
   * against all of them, so predicting the wall chip against the movement set
   * would draw it on the wall behind any crate that was already moving — which
   * is every crate you are in the middle of shooting.
   */
  private readonly propBoundsAll = new DynamicBoxWorld();
  private readonly shotCollision = new CompositeWorld(GREYBOX_M0_WORLD, this.propBoundsAll);
  private readonly prediction = new Prediction(
    this.collision,
    (shot, tick, cfg) => this.onLocalShot(shot, tick, cfg),
    (result, tick) => this.onLocalWeaponEvent(result, tick),
  );
  private readonly interpolator = new Interpolator();
  private readonly steering = new TickSteering();
  private readonly connection: Connection;

  /** Ring of recently sent commands, for C_INPUT redundancy. */
  private readonly recent: WireCommand[] = [];

  /**
   * The map being simulated, or null before the first welcome.
   *
   * Held rather than looked up per frame, because `mapById` throws on an
   * unknown id — correctly, everywhere except in a frame callback that runs
   * before the handshake has said which map this is.
   */
  private map: GameMap | null = null;

  private raf = 0;
  private running = false;
  private lastFrameMs = 0;
  private accumulator = 0;
  private clientTick = 0;
  private spawned = false;

  private statsAt = 0;
  private statsSnapshots = 0;
  private statsBytesIn = 0;
  private statsBytesOut = 0;
  private statsFrames = 0;

  constructor(
    private readonly opts: GameClientOptions,
    canvasProvider: () => HTMLElement | null,
  ) {
    this.input = new InputSampler(canvasProvider);
    this.connection = new Connection(
      opts.url,
      opts.name,
      {
        onWelcome: (w) => this.onWelcome(w),
        onSnapshot: (d, abs) => this.onSnapshot(d, abs),
        onReject: (reason) => this.opts.onStatus?.(`rejected (${reason})`),
        onStateChange: (s) => this.onTransportState(s),
        onEvent: (e, r) => this.onEvent(e, r),
        onRaidState: (s) => this.onRaidState(s),
        onDevReply: (ok, text) => this.opts.onDevReply?.(ok, text),
      },
      opts.inputLossRate ?? 0,
    );
    gameState.remotes = this.interpolator.remotes;
    gameState.effects = effects;
    // The one place the loadout reaches the view layer. Fires on a join, a
    // respawn and a dev re-issue — never per frame — so it is allowed to do the
    // expensive things: rebind every weapon-owned feel number and tell the
    // renderer to load a different model.
    this.prediction.onLoadoutChanged = () => this.onLoadoutChanged();
  }

  /**
   * The player is holding something different. Rebind everything derived.
   *
   * `applyWeaponFeel` overwrites only the weapon's half of the feel store, so
   * the body's numbers — bob, lean, jump, breathing — survive the swap and the
   * player's gait does not change with their gun. See `feel/config.ts`.
   */
  private onLoadoutChanged(): void {
    const cfg = this.prediction.weaponConfig;
    if (cfg !== null) applyWeaponFeel(cfg);
    this.publishLoadout();
  }

  /**
   * The weapon a rack in reach would give, or null.
   *
   * Null when there is no rack, when the map has not arrived, and — the case
   * worth naming — when the player is ALREADY holding that weapon. A prompt
   * offering you the gun in your hands is a prompt that makes the key look
   * broken when it correctly does nothing (`Room.serveWeaponRack` refuses the
   * same case, so that a rack cannot be leaned on as a free reload).
   */
  private rackInReach(weapon: string): WeaponConfig | null {
    const cfg = weaponByKey(weapon);
    if (this.prediction.loadout.slots[cfg.slotKind]!.configId === cfg.id) return null;
    return cfg;
  }

  /**
   * What pressing F here would do, in words, or "".
   *
   * Through the SAME resolver the server honours the key with, over containers
   * built from this client's own snapshot — so a prompt that appears and a key
   * that does nothing is not a state this can reach. That was already the rule
   * for racks (`sim/racks.ts`); M3 gives it two more things to be right about.
   */
  private promptAt(x: number, y: number, z: number): string {
    if (this.map === null) return "";
    const target = interactionAt(this.map, x, y, z, this.containerRefs(), interactScratch);
    switch (target.kind) {
      case INTERACT_KIND.Vault:
        return `CRACK ${target.label}`;
      case INTERACT_KIND.Body:
        return `STRIP ${target.label}`;
      case INTERACT_KIND.Rack:
        return this.rackInReach(target.label)?.name ?? "";
      default:
        return "";
    }
  }

  /**
   * The containers this client can see, as `interactionAt` wants them.
   *
   * Built from the interpolated remotes rather than from a list of its own,
   * because that IS the client's knowledge of the world — anything it cannot
   * see it cannot interact with, which is the correct behaviour and falls out
   * for free rather than needing a rule.
   */
  private containerRefs(): readonly ContainerRef[] {
    const out = this.containerScratch;
    out.length = 0;
    for (const r of gameState.remotes.values()) {
      if (r.archetype !== ARCHETYPE.Container && r.archetype !== ARCHETYPE.Loot) continue;
      out.push({
        eid: r.eid,
        archetype: r.archetype,
        x: r.x,
        y: r.y,
        z: r.z,
        // `health` is "has anything left in it", exactly as it is for a pickup.
        available: r.health > 0,
        name: r.name,
      });
    }
    return out;
  }
  private readonly containerScratch: ContainerRef[] = [];

  /** Copy the loadout into the render-facing state the HUD and viewmodel read. */
  private publishLoadout(): void {
    const l = this.prediction.loadout;
    const view = gameState.loadout;
    view.activeSlot = l.activeSlot;
    for (let i = 0; i < SLOT_COUNT; i++) {
      const cfg = configForSlot(l, i);
      const w = l.slots[i]!;
      const slot = view.slots[i]!;
      slot.key = cfg?.key ?? "";
      slot.name = cfg?.name ?? "";
      slot.role = cfg?.role ?? "";
      slot.viewmodelAsset = cfg?.assets.viewmodel ?? "";
      slot.magazine = cfg?.magazine ?? 0;
      slot.ammoMag = w.ammoMag;
      slot.ammoReserve = w.ammoReserve;
      slot.beamWeapon = cfg?.fireMode === FireMode.Beam;
    }
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.input.attach();
    this.connection.connect();
    this.lastFrameMs = performance.now();
    this.raf = requestAnimationFrame(this.frame);
  }

  stop(): void {
    this.running = false;
    cancelAnimationFrame(this.raf);
    this.input.detach();
    this.connection.close();
    gameState.connected = false;
  }

  requestPointerLock(): void {
    this.input.requestPointerLock();
  }

  /** Send a dev command. The server drops it unless STEEL_DEV=1. */
  sendDev(cmd: number, arg = 0): void {
    this.connection.sendDev(cmd, arg);
  }

  /**
   * Point the player's aim, in radians. The console's `tp` uses it.
   *
   * ── Why a teleport's FACING is the client's job ─────────────────────────────
   *
   * `Room.teleportClient` sets `Rotation.yaw` server-side and it survives for
   * exactly one tick: a command carries ABSOLUTE angles (the M1 deviation), so
   * the client's own aim arrives on the next tick and the server adopts it. The
   * station's yaw was therefore overwritten before any snapshot could carry it,
   * and `tp <station>` moved you without ever turning you — in every map, since
   * the console was built.
   *
   * That is not a bug in the deviation, it is the deviation being right: the
   * client owns the aim. So the client is where a teleport's facing has to be
   * applied, and the console — which already resolved the station by name out
   * of map data both sides hold — is the thing that knows what it should be.
   *
   * Every station in SPIRE exists to stand somewhere and look at something.
   * Eight screenshots taken from eight of them were all at yaw 0, which is how
   * a vault four metres in front of a camera came to look missing.
   */
  setAim(yaw: number, pitch = 0): void {
    this.input.yaw = yaw;
    this.input.pitch = pitch;
  }

  /** Dev flags the server says are active on us. Read by the dev overlay. */
  get devFlags(): number {
    return this.prediction.state.devFlags;
  }

  private onTransportState(s: TransportState): void {
    gameState.connected = s === TransportState.Open;
    this.opts.onStatus?.(s);
    if (s !== TransportState.Open) {
      this.interpolator.reset();
      this.steering.reset();
      this.cameraKick.reset();
      this.viewmodelKick.reset();
      // Or the gun keeps the lean and the half-finished bob cycle from the life
      // you just lost, and a respawn starts mid-stride.
      this.locomotion.reset();
      this.shake.reset();
      effects.reset();
      this.spawned = false;
    }
  }

  private onWelcome(w: Welcome): void {
    gameState.yourEid = w.yourEntityId;
    if (gameState.serverFlags !== w.flags) {
      gameState.serverFlags = w.flags;
      this.opts.onCapabilities?.(w.flags);
    }

    // A welcome is an insertion, and a map change sends another one. Swap the
    // geometry BEFORE anything predicts against it: the composite is held by
    // reference inside `Prediction`, so setting the static half here is what
    // makes the client collide against the room the server is simulating.
    const changed = gameState.mapId !== w.mapId;
    gameState.mapId = w.mapId;
    this.map = mapById(w.mapId);
    this.collision.setStatic(mapWorldById(w.mapId));
    this.shotCollision.setStatic(mapWorldById(w.mapId));
    this.prediction.reinsert();
    this.interpolator.reset();
    this.steering.reset();
    effects.reset();
    this.cameraKick.reset();
    this.viewmodelKick.reset();
    this.shake.reset();
    if (changed) this.opts.onMapChange?.(w.mapId);
    this.clientTick = 0;
    this.accumulator = 0;
    this.recent.length = 0;
    this.spawned = false;
    // The cone seed makes the client's predicted tracer land on the same line
    // the server resolved the hit along. See shared/sim/weapons.ts.
    //
    // The LOADOUT is not issued here: the welcome does not carry one, and it
    // should not — a loadout can change mid-raid and a handshake cannot say so.
    // The first snapshot's local block names both weapons and `Prediction.
    // syncLoadout` equips them, which also covers every later change for free.
    this.prediction.weaponSeed = w.weaponSeed;
    this.opts.onStatus?.("in raid");
  }

  // --- locally predicted combat ---------------------------------------------

  /**
   * A round the local player just fired, one frame after they clicked.
   *
   * The muzzle flash, the recoil, the viewmodel kick and the tracer are all
   * produced HERE and not on a server event, because waiting costs a full round
   * trip and a gun that answers in 80 ms feels broken no matter how good the
   * netcode underneath it is.
   *
   * The impact is predicted against the static world only. The client cannot
   * know whether it hit a PLAYER — that needs the server's rewind — and the
   * answer comes back as `HIT_CONFIRM`, which is what the hitmarker waits for.
   */
  private onLocalShot(shot: FiredShot, _tick: number, cfg: WeaponConfig): void {
    effects.shotsFired++;
    this.cameraKick.addShot(shot.shotIndex);
    this.viewmodelKick.addShot();
    this.fovPunch += feel.view.fovPunchDeg;
    this.shake.add(feel.view.traumaPerShot);

    const t = raycastWorld(
      this.shotCollision,
      shot.originX,
      shot.originY,
      shot.originZ,
      shot.dirX,
      shot.dirY,
      shot.dirZ,
      cfg.rangeM,
      worldHit,
    );
    const distance = t >= 0 ? t : cfg.rangeM;

    // A beam is one continuous object, refreshed by every sample, rather than a
    // muzzle flash and a tracer thirty times a second. See `Beam` in effects.ts
    // for why — the short version is that 30 overlapping accent quads a second
    // is a colour-budget failure and a flicker at the same time.
    if (cfg.fireMode === FireMode.Beam) {
      effects.beam(
        LOCAL_BEAM_SHOOTER,
        shot.originX,
        shot.originY,
        shot.originZ,
        shot.dirX,
        shot.dirY,
        shot.dirZ,
        distance,
      );
    } else {
      effects.muzzleFlash(
        shot.originX,
        shot.originY,
        shot.originZ,
        shot.dirX,
        shot.dirY,
        shot.dirZ,
        true,
      );
      effects.tracer(
        shot.originX,
        shot.originY,
        shot.originZ,
        shot.dirX,
        shot.dirY,
        shot.dirZ,
        distance,
        shot.shotIndex,
        true,
      );
    }

    if (t >= 0) {
      // The beam's arrival is throttled: a full impact event every tick is 30
      // bursts, 360 pieces of debris and 30 dust clouds a second from one
      // player, which recycles every pool in the game several times over and
      // buries the impacts everyone ELSE is making. Every third tick still
      // reads as a continuous shower at the point of contact.
      const beaming = cfg.fireMode === FireMode.Beam;
      const ix = shot.originX + shot.dirX * t;
      const iy = shot.originY + shot.dirY * t;
      const iz = shot.originZ + shot.dirZ * t;
      const material = worldHit.id === 0 ? IMPACT_MATERIAL.Concrete : IMPACT_MATERIAL.Metal;
      if (!beaming || shot.shotIndex % BEAM_IMPACT_EVERY === 0) {
        this.spawnImpact(ix, iy, iz, worldHit.nx, worldHit.ny, worldHit.nz, material, beaming);
      } else if (beaming) {
        // The MARK every tick even when the event is throttled. Throttling both
        // gives a beam a dotted line of craters; what a cut looks like is an
        // unbroken trail of char, and a mark is a matrix and an alpha rather
        // than a burst plus twelve pieces of debris plus a cloud.
        this.spawnMark(ix, iy, iz, worldHit.nx, worldHit.ny, worldHit.nz, material);
      }
    }
  }

  /**
   * An impact, with its lasting mark placed on whatever it landed on.
   *
   * One implementation for both the round the local player just fired and the
   * `IMPACT` event describing somebody else's, because "where does the mark go"
   * is not a question the two should be allowed to answer differently — that is
   * the same rule the sim follows about movement and damage, applied to the one
   * part of the effect layer that PERSISTS and can therefore be compared.
   *
   * A body gets no mark at all. There is nowhere to put one: a chip stuck to a
   * player in world space is a chip that hangs in the air the moment they walk
   * away, which is the headline bug this whole path exists to remove, and
   * art-direction §4 already says the spray is what carries a hit on flesh.
   */
  private spawnImpact(
    x: number,
    y: number,
    z: number,
    nx: number,
    ny: number,
    nz: number,
    material: number,
    burn: boolean,
  ): void {
    const placed = this.placeDecal(x, y, z, nx, ny, nz, material, burn);
    effects.impact(x, y, z, nx, ny, nz, material, burn, placed ? decalPlacement : null);
  }

  /**
   * The residue without the event — a beam cutting, between arrival throttles.
   *
   * See `Effects.mark`. Shares `placeDecal` with the full impact for the same
   * reason both shot paths do: "where does the mark go" is one question.
   */
  private spawnMark(
    x: number,
    y: number,
    z: number,
    nx: number,
    ny: number,
    nz: number,
    material: number,
  ): void {
    if (this.placeDecal(x, y, z, nx, ny, nz, material, true)) {
      effects.mark(true, material, decalPlacement);
    }
  }

  /** Fill `decalPlacement`, or return false if there is nowhere to put a mark. */
  private placeDecal(
    x: number,
    y: number,
    z: number,
    nx: number,
    ny: number,
    nz: number,
    material: number,
    burn: boolean,
  ): boolean {
    let placed = false;
    if (material !== IMPACT_MATERIAL.Flesh) {
      const half =
        feel.view.impactDecalMetres * 0.5 * (burn ? feel.view.burnDecalMult : 1);
      // Against the SHOT world — every crate, moving or not. The movement world
      // omits the crates that are in flight, and a crate in flight is the one
      // you are shooting at.
      placed = fitDecalToWorld(this.shotCollision, x, y, z, nx, ny, nz, half, decalPlacement);
      if (placed && decalPlacement.owner !== 0) {
        // A crate. `DynamicBoxWorld` holds its axis-aligned BOUND, which is the
        // right shape to find it with and the wrong one to clip against — a
        // tilted crate's bound is bigger than the crate and none of its faces
        // are the crate's. Refit against the real oriented cube, which also
        // puts the mark in the crate's own frame so it rides along.
        const owner = gameState.remotes.get(decalPlacement.owner);
        placed =
          owner !== undefined &&
          fitDecalToCube(
            x, y, z, nx, ny, nz,
            owner.x, owner.y, owner.z,
            owner.ox, owner.oy, owner.oz, owner.ow,
            PROP.half,
            half,
            decalPlacement.owner,
            decalPlacement,
          );
      }
    }
    return placed;
  }

  /**
   * Total ticks of the reload in flight, captured when it starts.
   *
   * Latched rather than recomputed because the two reload durations differ —
   * `reloadTacticalTicks` vs `reloadEmptyTicks` — and dividing by the wrong one
   * makes the animation finish early on an empty mag, which is the reload the
   * player is actually watching.
   */
  private reloadTotalTicks = 0;
  private readonly locomotion = new ViewmodelLocomotion();
  /** FOV before the per-shot punch, so the two decay independently. */
  private baseFov = 90;
  private fovPunch = 0;

  private onLocalWeaponEvent(result: LoadoutStepResult, _tick: number): void {
    if (result.reloadPhase === RELOAD_PHASE.Start) gameState.local.reloading = true;
    if (result.reloadPhase === RELOAD_PHASE.Finish) gameState.local.reloading = false;
    if (result.dryFire) gameState.local.dryFireAt = performance.now();

    if (result.swappedTo >= 0) {
      // The gun in the player's hands has changed, so every weapon-owned feel
      // number has to change with it — rest pose, length, orientation, recoil.
      // Cheap and rare: a swap costs one raise, not one frame.
      const cfg = this.prediction.weaponConfig;
      if (cfg !== null) applyWeaponFeel(cfg);
      this.publishLoadout();
      // Whatever the old weapon left in the springs belongs to the old weapon.
      this.cameraKick.reset();
      this.viewmodelKick.reset();
      effects.charge.amount = 0;
    }

    if (result.beamStarted) {
      // The payoff frame. The wind-up has been building trauma and pulling the
      // field in; this releases both, hard, in the opposite direction.
      this.shake.add(feel.view.chargeTrauma * 2);
      this.fovPunch += feel.view.fovPunchDeg * 2;
    }
    if (result.beamEnded) {
      effects.endBeam(LOCAL_BEAM_SHOOTER);
      effects.charge.amount = 0;
    }
  }

  // --- server events --------------------------------------------------------

  private onEvent(event: DecodedEvent, reader: BinaryReader): void {
    switch (event.type) {
      case EventId.SHOT_FIRED: {
        // Somebody else fired. The shooter never receives its own SHOT_FIRED —
        // it already played the muzzle event locally.
        readShotFired(reader, shotFiredEvent);
        const e = shotFiredEvent;
        // The weapon id is on the wire precisely so this does not have to
        // assume. With one weapon it did not matter; with five, drawing a
        // 200 m beam as a 90 m tracer is visibly the wrong length, and drawing
        // an SMG round with the railgun's range costs a raycast through the
        // whole map on every shot anyone fires.
        const cfg = weaponById(e.weaponId);
        const rangeM = cfg?.rangeM ?? 90;
        const t = raycastWorld(this.collision, e.x, e.y, e.z, e.dirX, e.dirY, e.dirZ, rangeM);
        const distance = t >= 0 ? t : rangeM;
        if (cfg?.fireMode === FireMode.Beam) {
          effects.beam(e.shooter, e.x, e.y, e.z, e.dirX, e.dirY, e.dirZ, distance);
        } else {
          effects.muzzleFlash(e.x, e.y, e.z, e.dirX, e.dirY, e.dirZ, false);
          effects.tracer(e.x, e.y, e.z, e.dirX, e.dirY, e.dirZ, distance, e.shotIndex, false);
        }
        return;
      }

      case EventId.IMPACT: {
        readImpact(reader, impactEvent);
        const e = impactEvent;
        // The flags byte has been on the wire since M1 and always zero. It says
        // what KIND of arrival this was, which the receiver cannot work out for
        // itself: `SHOT_FIRED` names the weapon, but an impact is a separate
        // event with no weapon on it and there is no reliable way to pair the
        // two. One bit is cheaper than either alternative.
        this.spawnImpact(
          e.x, e.y, e.z, e.nx, e.ny, e.nz,
          e.material,
          (e.flags & IMPACT_FLAG.Burn) !== 0,
        );
        return;
      }

      case EventId.EXPLOSION: {
        readExplosion(reader, explosionEvent);
        const e = explosionEvent;
        effects.explosion(e.x, e.y, e.z, e.radiusM, e.kind);
        // Trauma by distance, so a blast across the room is a thump and one at
        // your feet is violent. Derived here rather than sent, because the
        // server has no idea where the camera is and the falloff is a pure
        // function of two positions both sides already have.
        const local = gameState.local;
        const dx = e.x - local.x;
        const dy = e.y - (local.y + local.eye);
        const dz = e.z - local.z;
        const d = Math.hypot(dx, dy, dz);
        // The same squared falloff `explosionDamage` uses, so what you FEEL and
        // what you TOOK agree — a blast that shook the screen without hurting
        // reads as a bug, and one that hurt without shaking reads as a cheat.
        const t = Math.max(0, 1 - d / Math.max(0.1, e.radiusM * feel.view.blastShakeReach));
        if (t > 0) this.shake.add(feel.view.blastTrauma * t * t);
        return;
      }

      case EventId.HIT_CONFIRM: {
        // Shooter only. This is the one piece of combat feedback that CANNOT be
        // predicted, because only the server knows where the victim was when
        // the shot was rewound.
        readHitConfirm(reader, hitConfirmEvent);
        const e = hitConfirmEvent;
        effects.confirmHit(
          (e.flags & HIT_FLAG.Headshot) !== 0,
          (e.flags & HIT_FLAG.Killed) !== 0,
        );
        return;
      }

      case EventId.DAMAGE_TAKEN: {
        // Victim only.
        readDamageTaken(reader, damageTakenEvent);
        const e = damageTakenEvent;
        // Remembered on every hit rather than only on the fatal one: the
        // killing blow's event and the health hitting zero arrive in the same
        // snapshot, and nothing says which of the two the client processes
        // first. The last thing that hurt you is the right answer either way.
        const attacker = gameState.remotes.get(e.attacker);
        gameState.local.lastAttackerName = attacker?.name ?? "";
        effects.tookDamage(e.dirYaw);
        this.shake.add(feel.view.traumaPerHitTaken);
        return;
      }

      case EventId.EXTRACT: {
        // Broadcast, deliberately: extracting is "the loudest thing you will
        // ever do", so everybody hears it. It names the ZONE and not the
        // player — see the event's note for why that distinction is the whole
        // difference between tension and an ESP feed.
        readExtract(reader, extractEvent);
        const zone = this.map === null ? undefined : zoneById(this.map, extractEvent.zoneId);
        if (zone === undefined) return;
        effects.zoneActivity(zone.id, extractEvent.phase);
        return;
      }

      case EventId.ZONE_OPEN: {
        readZoneOpen(reader, zoneOpenEvent);
        const zone = this.map === null ? undefined : zoneById(this.map, zoneOpenEvent.zoneId);
        gameState.raid.announcedZone = zone?.name ?? "";
        gameState.raid.announcedAt = performance.now();
        // The mask in `S_RAID_STATE` carries the same fact a second later. This
        // sets it NOW, because the banner and the lit pad should appear on the
        // announcement rather than on the next 1 Hz packet.
        gameState.raid.openZones |= 1 << zoneOpenEvent.zoneId;
        return;
      }

      case EventId.LOOT: {
        readLoot(reader, lootEvent);
        effects.looted(lootEvent.cores);
        return;
      }

      case EventId.RAID_END: {
        readRaidEnd(reader, raidEndEvent);
        const r = gameState.raid.result;
        r.shown = true;
        r.survived = raidEndEvent.survived !== 0;
        r.reason = raidEndEvent.reason;
        r.cores = raidEndEvent.cores;
        r.kills = raidEndEvent.kills;
        return;
      }

      default:
        return;
    }
  }

  /**
   * The 1 Hz raid clock.
   *
   * Straight into the render state. The HUD subscribes to it transiently, like
   * everything else — a message that arrives once a second is still not
   * something React should re-render for.
   */
  private onRaidState(s: RaidState): void {
    const raid = gameState.raid;
    raid.active = true;
    raid.phase = s.phase;
    raid.ticksRemaining = s.ticksRemaining;
    raid.openZones = s.openZones;
    raid.alive = s.alive;
    raid.extracted = s.extracted;
    raid.coresRemaining = s.coresRemaining;
  }

  private onSnapshot(
    decoded: DecodedSnapshot,
    absolute: ReadonlyMap<number, EntitySnapshot>,
  ): void {
    const block = decoded.local;

    if (!this.spawned) {
      // First authoritative state. Adopt the server's spawn orientation rather
      // than starting everyone facing yaw 0 — the spawns are staggered and the
      // facing is part of the insertion.
      this.spawned = true;
      this.input.yaw = (block.qYaw / 65536) * 6.283185307179586;
      this.input.pitch = 0;
    }

    // Refresh the crate bounds BEFORE reconciling: the replay inside
    // reconciliation must collide against the same crates the server used.
    this.rebuildPropBounds(absolute);

    this.prediction.reconcile(block, decoded.header.ackedClientTick);
    this.interpolator.push(decoded.header.serverTick, absolute);
    // Close the loop on our own tick rate — see net/tickSteering.ts.
    this.steering.observe(decoded.header.inputBacklog);

    const local = gameState.local;
    if (block.health === 0 && local.health > 0) {
      // Died. Clear the recoil accumulators so the respawn does not inherit
      // half a magazine of climb.
      this.cameraKick.reset();
      this.viewmodelKick.reset();
      // Or the gun keeps the lean and the half-finished bob cycle from the life
      // you just lost, and a respawn starts mid-stride.
      this.locomotion.reset();
      this.shake.add(0.6);
    }
    // Latch the tick death was OBSERVED on, and clear it on revival. The
    // countdown has to run off the server's clock or it drifts by a round trip.
    if (block.health === 0 && local.downedAtTick === 0) {
      local.downedAtTick = decoded.header.serverTick;
    } else if (block.health > 0 && local.downedAtTick !== 0) {
      local.downedAtTick = 0;
      local.lastAttackerName = "";
    }
    local.health = block.health;
    // The belt is SERVER-OWNED, so it arrives here with the rest of the
    // authoritative state rather than from the predicted character — nothing
    // about a thrown device is predicted, so there is nothing local to prefer.
    local.throwSelected = block.throwSelected;
    for (let i = 0; i < local.throwCounts.length; i++) {
      local.throwCounts[i] = block.throwCounts[i] ?? 0;
    }
    local.cookTicks = block.cookTicks;
    this.publishChannel(block);
    // Ammo comes from the PREDICTED loadout rather than straight off the block,
    // for the same reason the reload bar does: the block is the state at the
    // acked tick and the player has fired since. Reading it here would make the
    // counter tick down a round trip late, which on the SMG is four rounds.
    // `reconcile` has already folded the server's word in above.
    this.publishLoadout();
    const active = activeWeapon(this.prediction.loadout);
    local.ammoMag = active.ammoMag;
    local.ammoReserve = active.ammoReserve;
    local.reloading = (block.stateFlags & STATE.Reloading) !== 0;
    gameState.net.serverTick = decoded.header.serverTick;
    gameState.net.ackedClientTick = decoded.header.ackedClientTick;
    this.statsSnapshots++;
  }

  /**
   * The channel bar, from the local block.
   *
   * Server-owned and not predicted, so this is a copy rather than a
   * reconciliation: every one of the three depends on something the command
   * stream does not imply — whether the zone is open, whether the vault still
   * holds anything, whether the body is still there.
   *
   * The LABEL is resolved locally from the same map and snapshot data the
   * prompt uses, because `channelTarget` is one byte and only has to be enough
   * to name the thing (see the field's note in `protocol/messages.ts`).
   */
  private publishChannel(block: LocalBlock): void {
    const raid = gameState.raid;
    raid.cores = block.cores;
    raid.channelKind = block.channelKind;
    const total = channelTicksFor(block.channelKind);
    raid.channelProgress = total > 0 ? Math.min(1, block.channelTicks / total) : 0;
    if (block.channelKind === CHANNEL.Extract) {
      raid.channelLabel =
        (this.map === null ? undefined : zoneById(this.map, block.channelTarget))?.name ?? "";
    } else if (block.channelKind !== CHANNEL.None) {
      let label = "";
      for (const r of gameState.remotes.values()) {
        if ((r.eid & 0xff) === block.channelTarget) {
          label = r.name;
          break;
        }
      }
      raid.channelLabel = label;
    } else {
      raid.channelLabel = "";
    }
  }

  /**
   * A live mine's tripwire, refreshed every frame it is armed.
   *
   * Reuses the beam MACHINERY, keyed on the mine's entity id — a standing line
   * from an emitter to whatever stops it, refreshed rather than spawned.
   * `Beam` is keyed on a "shooter" precisely so anything can own one.
   *
   * It does NOT reuse the ARC-90's appearance, which is what it did when it
   * shipped: a 1.35 m amber column out of a 16 cm canister, in the accent of
   * the weapon that kills six people through a wall. `BEAM_STYLE.Tripwire` is
   * the fork — one thin red line, a lamp on the mine, a dot where it lands.
   *
   * The DIRECTION comes from the mine's replicated orientation — its local +Y
   * is the surface it stuck to (`alignYTo` on the server) — so no field was
   * added to carry it. The LENGTH is raycast locally against the same geometry
   * the server used, which is safe because static geometry does not move and
   * both sides therefore get the same answer.
   */
  private updateMineBeams(): void {
    for (const r of gameState.remotes.values()) {
      if (r.archetype !== ARCHETYPE.Throwable) continue;
      const cfg = throwableById(r.configId);
      if (cfg === undefined || cfg.kind !== ThrowableKind.LaserMine) continue;
      if ((r.stateFlags & THROWABLE_STATE.Armed) === 0) {
        effects.endBeam(r.eid);
        continue;
      }
      // Rotate +Y by the mine's orientation — the second column of the rotation
      // matrix. Written out rather than through three.js because this file may
      // not import an engine.
      //
      // The signs are the whole of it, and they were BACKWARDS: `2(xy + wz)`
      // and `2(yz − wx)` is the second column of the TRANSPOSE, which is the
      // conjugate rotation. On a floor mine the quaternion is the identity and
      // the two agree exactly, so it looked correct in every test anyone did —
      // and on a WALL mine it shone the wire into the wall instead of across
      // the room. "The mine doesn't stick to walls" was partly this: it did
      // stick, and then pointed the one thing that proves it at the masonry.
      const { ox, oy, oz, ow } = r;
      const dx = 2 * (ox * oy - ow * oz);
      const dy = 1 - 2 * (ox * ox + oz * oz);
      const dz = 2 * (oy * oz + ow * ox);
      const t = raycastWorld(this.collision, r.x, r.y, r.z, dx, dy, dz, cfg.mine.beamRangeM);
      effects.beam(
        r.eid,
        r.x, r.y, r.z,
        dx, dy, dz,
        t >= 0 ? t : cfg.mine.beamRangeM,
        BEAM_STYLE.Tripwire,
      );
    }
  }

  /**
   * Every live seeker's motor trail.
   *
   * Beside `updateMineBeams` and for the same structural reason: both are
   * per-frame reads of replicated state that feed the effect layer, and
   * neither is an event. The seeker's velocity is derived inside `effects`
   * from the position it was given last frame — see `seekerTrail`.
   */
  private updateSeekerTrails(dt: number): void {
    for (const r of gameState.remotes.values()) {
      if (r.archetype === ARCHETYPE.Seeker) {
        effects.seekerTrail(
          r.eid, r.x, r.y, r.z, dt,
          (r.stateFlags & THROWABLE_STATE.Hunting) !== 0,
        );
        continue;
      }
      // A spent smoke canister burns for as long as its cloud lasts, and the
      // plume coming off it is what puts a SOURCE inside the cloud. Same
      // per-entity clock table as the seekers — see `ventTrail`.
      if (
        r.archetype === ARCHETYPE.Throwable &&
        (r.stateFlags & THROWABLE_STATE.Spent) !== 0
      ) {
        effects.ventTrail(r.eid, r.x, r.y, r.z, dt);
      }
    }
  }

  private rebuildPropBounds(absolute: ReadonlyMap<number, EntitySnapshot>): void {
    this.propBounds.clear();
    this.propBoundsAll.clear();
    for (const [eid, s] of absolute) {
      if (s.archetype !== ARCHETYPE.Prop) continue;
      const q = dequantizeQuat(s.qOri, quatScratch);
      const x = dequantizePosXZ(s.qx);
      const y = dequantizePosY(s.qy);
      const z = dequantizePosXZ(s.qz);
      // Every crate is shootable, so every crate goes in the shot world. The
      // worst a moving one costs is a wall chip a few centimetres off, because
      // this snapshot is 100 ms old.
      this.propBoundsAll.addOrientedCube(eid, x, y, z, PROP.half, q.x, q.y, q.z, q.w);
      // Only crates the server has marked solid go in the MOVEMENT world. A
      // solid crate is asleep, so it sits in the same place here as on the
      // server no matter how old this snapshot is — which is what makes
      // colliding with one free of prediction error. See PROP_STATE.
      if ((s.stateFlags & PROP_STATE.Solid) === 0) continue;
      this.propBounds.addOrientedCube(eid, x, y, z, PROP.half, q.x, q.y, q.z, q.w);
    }
  }

  private frame = (nowMs: number): void => {
    if (!this.running) return;
    this.raf = requestAnimationFrame(this.frame);

    let dt = (nowMs - this.lastFrameMs) / 1000;
    this.lastFrameMs = nowMs;
    if (dt > MAX_FRAME_DT) dt = MAX_FRAME_DT;
    if (dt < 0) dt = 0;
    this.statsFrames++;

    // --- feel, at frame rate ----------------------------------------------
    // Recoil and shake run on the display's clock, not the sim's: a 30 Hz kick
    // on a 144 Hz screen is a staircase. The camera kick FEEDS BACK into the
    // look angles, so by the time a command is sampled below it already carries
    // the kicked aim — which is how the server sees recoil without a single
    // byte of angle push. See feel/recoil.ts.
    this.input.takeLookDelta(lookDelta);
    // The trigger state comes from the predicted weapon rather than from the
    // raw input set, so it is the same "am I firing" the sim used.
    const predictedWeapon = activeWeapon(this.prediction.loadout);
    const firing = (predictedWeapon.lastButtons & (1 << BUTTON.Fire)) !== 0;
    this.cameraKick.update(dt, lookDelta.pitch, lookDelta.yaw, firing);
    this.viewmodelKick.update(dt, lookDelta.pitch, lookDelta.yaw);
    // Locomotion, from the SIMULATED character rather than from the raw key
    // set: `b` is the state both sides agree on, so the animation is driven by
    // where the player actually is rather than by what they asked for and might
    // not have got — walking into a wall with the key held bobs at zero.
    const sim = this.prediction.state;
    locomotionInput.speed = Math.sqrt(sim.vx * sim.vx + sim.vz * sim.vz);
    locomotionInput.verticalSpeed = sim.vy;
    locomotionInput.flags = sim.flags;
    // Intent comes from the command, though — see the note in locomotion.ts
    // about leaning off velocity making the gun answer late to every turn.
    locomotionInput.strafe = this.input.lastMoveX;
    locomotionInput.forward = this.input.lastMoveY;
    this.locomotion.update(dt, locomotionInput);

    // A landing shakes the camera through the SAME trauma model recoil uses.
    // Sources add, which is the point: landing hard in the middle of a
    // firefight should stack with the gun, not replace it.
    const landed = this.locomotion.consumeLandingImpact();
    if (landed > 0) this.shake.add(landed * feel.view.landingTrauma);

    this.shake.update(dt);
    this.input.applyRecoil(this.cameraKick.deltaPitch, this.cameraKick.deltaYaw);
    // BEFORE `effects.update`, which is what expires an unrefreshed beam. A
    // mine's tripwire is a level, so it has to be restated every frame for the
    // same reason the ARC-90's is.
    this.updateMineBeams();
    this.updateSeekerTrails(dt);
    effects.update(dt);

    // --- fixed-step simulation -------------------------------------------
    // The scale is the control loop holding the server's input queue at a
    // small positive depth. It is never far from 1; the sim step itself is
    // still exactly TICK_DT, because a variable dt would break determinism.
    this.accumulator += dt * this.steering.scale;
    let steps = 0;
    while (this.accumulator >= TICK_DT && steps < 5) {
      this.accumulator -= TICK_DT;
      steps++;
      this.clientTick++;

      // When this tick nominally began, in the same clock the trigger press was
      // stamped in — so a click part-way through a tick keeps its sub-tick
      // offset instead of being rounded to the boundary.
      const tickStartMs = nowMs - this.accumulator * 1000 - TICK_MS;
      const cmd = this.input.sample(tickStartMs);
      this.prediction.predict(this.clientTick, cmd);

      this.recent.push(cmd);
      while (this.recent.length > COMMAND_REDUNDANCY) this.recent.shift();
      this.connection.sendInput(this.clientTick, this.recent);
      this.statsBytesOut += 8 + this.recent.length * 9;
    }
    if (steps === 5) this.accumulator = 0; // we are far behind; do not spiral

    // --- render-time state ------------------------------------------------
    this.prediction.decayOffset(dt);
    this.interpolator.update(dt);

    // Interpolate the local player between the last two simulated ticks, so a
    // 30Hz sim does not read as 30fps movement on a 144Hz display.
    const alpha = this.accumulator / TICK_DT;
    const a = this.prediction.prevState;
    const b = this.prediction.state;
    const local = gameState.local;
    local.x = a.x + (b.x - a.x) * alpha + this.prediction.offsetX;
    local.y = a.y + (b.y - a.y) * alpha + this.prediction.offsetY;
    local.z = a.z + (b.z - a.z) * alpha + this.prediction.offsetZ;
    local.flags = b.flags;
    local.eye = eyeHeight(b.flags);
    // Look angles come from the live sampler, not the simulated state: aiming
    // should be as responsive as the display, not as the tick. Shake is added
    // on top and is deliberately NOT fed back into the sampler — a shaken
    // camera that moved your aim would make every impact a small mis-click.
    local.yaw = this.input.yaw;
    local.pitch = this.input.pitch;
    local.shakePitch = this.shake.pitch;
    local.shakeYaw = this.shake.yaw;
    local.shakeRoll = this.shake.roll;
    local.ads = (b.flags & STATE.Ads) !== 0;

    // The heal channel is PREDICTED, so this comes from the simulated character
    // rather than from the local block — the animation starts on the frame the
    // key went down, not a round trip later. The HEALTH it produces is still
    // the server's to grant.
    local.healthPacks = b.healthPacks;
    local.healProgress =
      b.healTicks > 0 ? Math.max(0, Math.min(1, 1 - b.healTicks / PICKUP.healTicks)) : 0;

    // Reload progress, from the PREDICTED weapon rather than from the replicated
    // flag. The flag says whether, this says how far — and it has to come from
    // prediction or the animation would run a round trip behind the ammo.
    const reloadEnd = predictedWeapon.reloadEndTick;
    if (reloadEnd > this.clientTick) {
      if (this.reloadTotalTicks === 0) this.reloadTotalTicks = reloadEnd - this.clientTick;
      local.reloadProgress = Math.max(
        0,
        Math.min(1, 1 - (reloadEnd - this.clientTick) / this.reloadTotalTicks),
      );
    } else {
      this.reloadTotalTicks = 0;
      local.reloadProgress = 0;
    }

    const cfg = activeConfig(this.prediction.loadout);
    local.coneDeg =
      cfg === undefined
        ? 0
        : currentCone(cfg, predictedWeapon, b.flags, Math.sqrt(b.vx * b.vx + b.vz * b.vz)) *
          RAD_TO_DEG;

    // --- the weapon's own states, for the HUD and the viewmodel -------------
    //
    // All four read straight off the predicted weapon rather than off the
    // block, so every one of them is on the same clock as the trigger.
    local.ammoMag = predictedWeapon.ammoMag;
    local.ammoReserve = predictedWeapon.ammoReserve;
    local.burstRemaining = predictedWeapon.burstRemaining;
    local.beaming = predictedWeapon.beamActive;
    local.chargeProgress =
      cfg !== undefined && cfg.beam.chargeTicks > 0
        ? Math.max(0, Math.min(1, predictedWeapon.charge / cfg.beam.chargeTicks))
        : 0;
    // The raise, as a fraction that runs 0→1 as the gun comes up. The viewmodel
    // reads it directly; there is no separate swap animation state anywhere.
    const raiseTotal = cfg?.raiseTicks ?? 0;
    local.raiseProgress =
      raiseTotal > 0 && this.prediction.loadout.raiseTicks > 0
        ? Math.max(0, Math.min(1, 1 - this.prediction.loadout.raiseTicks / raiseTotal))
        : 1;
    local.venting = predictedWeapon.ventEndTick > this.clientTick;

    // What F would take. The SAME `rackAt` the server honours the key with, so
    // the prompt and the key can never disagree.
    //
    // `this.map` rather than `mapById(gameState.mapId)`: the id is 0 until the
    // welcome lands, and `mapById` throws on an id it does not know — an
    // unknown map is never a soft failure, which is right everywhere except in
    // a per-frame callback that runs before the handshake.
    local.interactPrompt = this.promptAt(b.x, b.y, b.z);

    // The amp, winding up in front of the muzzle. Placed here rather than in
    // the render layer because the muzzle position is a function of the EYE and
    // the aim, both of which this loop already owns.
    const charge = effects.charge;
    charge.amount = local.beaming ? 1 : local.chargeProgress;
    if (charge.amount > 0) {
      const cp = Math.cos(local.pitch);
      charge.dirX = -Math.sin(local.yaw) * cp;
      charge.dirY = Math.sin(local.pitch);
      charge.dirZ = -Math.cos(local.yaw) * cp;
      charge.x = local.x;
      charge.y = local.y + local.eye;
      charge.z = local.z;
    }
    // Charging pulls the field IN — the opposite sign to the shot's punch, so
    // the wind-up and the discharge read as two different events rather than as
    // one long one. It also rumbles, at a level rather than per tick, because
    // trauma is an impulse model and a wind-up is not an impulse.
    if (local.chargeProgress > 0 && !local.beaming) {
      this.shake.add(feel.view.chargeTrauma * local.chargeProgress * dt);
    }

    // The reload pose ADDS to the kick rather than replacing it. Being shot at
    // mid-reload should still shake the gun, and a pose that overwrote the
    // spring would freeze the weapon solid for the whole second.
    // Healing wins when both are somehow live: the reload is interrupted by
    // the pack going up, and drawing both at once folds the gun in half.
    // The two scripted poses are SUMMED, not selected.
    //
    // Selecting cut between two different curves the instant a heal started
    // mid-reload — the gun teleported from one pose to the other in a single
    // frame. Summing removes the branch and the discontinuity in one move, and
    // it needs no crossfade: both poses return exactly zero at progress 0 and
    // 1, so whichever is not running contributes nothing, and if both somehow
    // run at once they add rather than fight. It is the same rule the four
    // animation systems already follow (architecture §22) applied one level
    // down, which is why there is no blend weight anywhere in this file.
    reloadPose(local.reloadProgress, reloadPoseScratch);
    healPose(local.healProgress, healPoseScratch);
    const pose = reloadPoseScratch;
    pose.offsetY += healPoseScratch.offsetY;
    pose.offsetZ += healPoseScratch.offsetZ;
    pose.rotX += healPoseScratch.rotX;
    pose.rotZ += healPoseScratch.rotZ;

    // Three independent systems, summed: kick, the reload/heal pose, and
    // locomotion. Summing rather than blending is deliberate — each one owns a
    // different cause, and a blend would mean firing while running produced
    // less recoil than firing while standing.
    const loco = this.locomotion;

    const vm = gameState.viewmodel;
    vm.offsetX = this.viewmodelKick.offsetX + loco.offsetX;
    vm.offsetY = this.viewmodelKick.offsetY + pose.offsetY + loco.offsetY;
    vm.offsetZ = this.viewmodelKick.offsetZ + pose.offsetZ + loco.offsetZ;
    vm.rotX = this.viewmodelKick.rotX + pose.rotX + loco.rotX;
    vm.rotY = this.viewmodelKick.rotY + loco.rotY;
    vm.rotZ = this.viewmodelKick.rotZ + pose.rotZ + loco.rotZ;

    const wantFov = local.ads ? feel.view.fovAds : feel.view.fovHip;
    const fovStep = feel.view.fovLerpPerSec * dt;
    const fovDelta = wantFov - this.baseFov;
    this.baseFov +=
      fovDelta > fovStep ? fovStep : fovDelta < -fovStep ? -fovStep : fovDelta;

    // The punch rides ON TOP of the ADS lerp rather than inside it, so a shot
    // fired mid-scope does not fight the transition — and so the punch always
    // decays to wherever the player currently is.
    // EXPONENTIAL, not an approach rate. `x -= x * min(1, rate*dt)` collapses
    // to "remove all of it" the moment `rate * dt` reaches 1 — at 9/s that is
    // any frame longer than 111 ms, and the punch then does not exist at all
    // on a machine having a bad time. It was invisible under SwiftShader for
    // exactly that reason. `exp(-rate*dt)` decays the same amount per unit of
    // TIME whatever the frame rate, which is what the config number claims.
    this.fovPunch = approach(this.fovPunch, 0, feel.view.fovPunchReturnPerSec, dt);
    // The charge narrows the field as it builds. Not a punch and not decayed:
    // it is a LEVEL derived from the charge, so it follows the wind-up exactly
    // and snaps back the instant the amp discharges or the trigger is let go.
    local.fov = this.baseFov + this.fovPunch - feel.view.chargeFovDeg * local.chargeProgress;

    this.connection.maybePing(nowMs);
    this.updateStats(nowMs);
  };

  private updateStats(nowMs: number): void {
    if (nowMs - this.statsAt < STATS_INTERVAL_MS) return;
    const elapsed = (nowMs - this.statsAt) / 1000;
    this.statsAt = nowMs;

    const net = gameState.net;
    net.rttMs = this.connection.rttMs;
    net.snapshotHz = this.statsSnapshots / elapsed;
    net.downKbPerSec = (this.connection.bytesIn - this.statsBytesIn) / elapsed / 1024;
    net.upKbPerSec = this.statsBytesOut / elapsed / 1024;
    net.fps = this.statsFrames / elapsed;
    net.clientTick = this.clientTick;
    net.unackedCommands = this.prediction.unackedCommands;
    net.corrections = this.prediction.stats.corrections;
    net.lastErrorM = this.prediction.stats.lastErrorM;
    net.worstErrorM = this.prediction.stats.worstErrorM;
    net.snapshotsDropped = this.connection.snapshotsDropped;
    net.eventsIn = this.connection.eventsIn;
    net.bufferedFrames = this.interpolator.bufferedFrames;
    net.interpDelayMs = this.interpolator.interpDelayTicks * (1000 / 30);
    net.serverInputBacklog = this.steering.backlog;
    net.tickScale = this.steering.scale;
    net.shotsFired = effects.shotsFired;
    net.hitsConfirmed = effects.hitsConfirmed;

    this.statsSnapshots = 0;
    this.statsBytesIn = this.connection.bytesIn;
    this.statsBytesOut = 0;
    this.statsFrames = 0;
  }
}

const worldHit = { t: 0, nx: 0, ny: 0, nz: 0, id: 0, zone: 0 };
