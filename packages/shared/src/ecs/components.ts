/**
 * ★ COUPLING POINT — every component store in the game.
 *
 * bitECS, struct-of-arrays. One `World` per raid on the server, one on the
 * client. Fixed-size hot data only: anything variable-length, sparse, or cold
 * (inventory, above all) lives in a side table, not here — see §7 of
 * docs/architecture.md.
 */

import { defineComponent, Types } from "bitecs";

// ---------------------------------------------------------------------------
// Shared — replicated
// ---------------------------------------------------------------------------

/** Source of truth for transforms. Written by the movement step and by the
 *  physics write-back, and by nothing else. */
export const Position = defineComponent({ x: Types.f32, y: Types.f32, z: Types.f32 });

/** Players and drones. No roll — a rolled player is a bug, not a feature. */
export const Rotation = defineComponent({ yaw: Types.f32, pitch: Types.f32 });

/** Free-rotating entities only (debris, dropped kit). */
export const Orientation = defineComponent({
  x: Types.f32,
  y: Types.f32,
  z: Types.f32,
  w: Types.f32,
});

export const Velocity = defineComponent({ x: Types.f32, y: Types.f32, z: Types.f32 });

/** Wire id. Stable for the entity's lifetime; never reused within a raid. */
export const NetworkId = defineComponent({ id: Types.ui16 });

export const Replicated = defineComponent({
  mask: Types.ui8,
  priority: Types.ui8,
  lastSentTick: Types.ui32,
});

/** 0 means server-owned. */
export const Owner = defineComponent({ clientId: Types.ui16 });

export const Health = defineComponent({
  current: Types.ui16,
  max: Types.ui16,
  lastDamageTick: Types.ui32,
});

export const Team = defineComponent({ id: Types.ui8 });

export const MoveState = defineComponent({
  flags: Types.ui8,
  coyoteTicks: Types.ui8,
  lastGroundTick: Types.ui32,
});

/**
 * One equipped weapon.
 *
 * `nextFireTick` from the M0 schema is gone, replaced by `fireCreditQ8`: a tick
 * counter quantises fire rate to 1800/n RPM and 680 is not on that list, so
 * timing accrues in 1/256ths of a tick instead. See sim/weapons.ts.
 */
const weaponSchema = {
  configId: Types.ui16,
  ammoMag: Types.ui16,
  ammoReserve: Types.ui16,
  /** Accrued fire credit, 1/256-tick units. */
  fireCreditQ8: Types.ui16,
  /** Drives the deterministic spray pattern. */
  shotIndex: Types.ui16,
  /** Monotonic rounds-fired counter; keys the random cone. See sim/weapons.ts. */
  shotSeq: Types.ui16,
  lastFireTick: Types.i32,
  reloadEndTick: Types.ui32,
  /** The beam's post-burnout cooldown. 0 when idle. See sim/weapons.ts. */
  ventEndTick: Types.ui32,
  /** Accumulated random-cone bloom, radians. */
  bloom: Types.f32,
  /** Previous tick's buttons, for edge-triggered fire and reload. */
  lastButtons: Types.ui16,
  /** Rounds still owed by a committed burst. */
  burstRemaining: Types.ui8,
  /** Beam charge, in ticks. */
  charge: Types.ui8,
  /** The beam is live and committed. */
  beamActive: Types.ui8,
  /** Per-player, per-raid cone seed. Issued in S_WELCOME. */
  seed: Types.ui32,
} as const;

/**
 * The two carried weapons, primary first.
 *
 * TWO COMPONENTS rather than one component with array fields, because bitECS
 * array properties are a different access pattern (`Comp.field[eid][i]`) and
 * mixing the two in one bridge is how a slot index ends up being read as an
 * entity id. Indexed through `WEAPON_SLOT_STORES` so nothing outside
 * `ecs/weapon.ts` has to know there are two of them.
 */
export const WeaponSlot = defineComponent(weaponSchema);
export const WeaponSlotB = defineComponent(weaponSchema);

/**
 * Which weapon is up, and how long until it can be used.
 *
 * Separate from the two weapon components because it belongs to neither: it is
 * a property of the PLAYER, and putting it on the active one would mean it
 * moved every time they swapped.
 */
export const Loadout = defineComponent({
  activeSlot: Types.ui8,
  raiseTicks: Types.ui8,
  /** Previous tick's buttons, for the swap edge. See sim/loadout.ts. */
  lastButtons: Types.ui16,
});

/** Dimensions live in config, keyed by configId — not per entity. */
export const Hitbox = defineComponent({ configId: Types.ui16 });

export const Extracting = defineComponent({
  zoneId: Types.ui8,
  startTick: Types.ui32,
  progressTicks: Types.ui16,
});

export const Corpse = defineComponent({ ownerClientId: Types.ui16, despawnTick: Types.ui32 });

// Tags — zero size.
export const PlayerTag = defineComponent();
export const DroneTag = defineComponent();
export const LootTag = defineComponent();
export const ContainerTag = defineComponent();
export const ExtractZoneTag = defineComponent();
/** Dynamic physics debris. Server-simulated, never predicted. */
export const PropTag = defineComponent();
/** A dev-room shooting dummy. Server-simulated, damageable, respawning. */
export const TargetTag = defineComponent();
/**
 * A world pickup — ammunition or a health pack.
 *
 * Tagged rather than given its own component data: everything a pickup needs to
 * replicate (where it is, whether it is still there) is already `Position` and
 * `Health`, and its KIND is carried by the archetype byte the spawn record
 * already sends.
 */
export const PickupTag = defineComponent();

// ---------------------------------------------------------------------------
// Server-only
// ---------------------------------------------------------------------------

export const AIState = defineComponent({
  behaviour: Types.ui8,
  targetEid: Types.ui16,
  alertLevel: Types.ui8,
  lastSeenTick: Types.ui32,
  nodeIndex: Types.ui8,
});

export const Perception = defineComponent({
  fovCos: Types.f32,
  rangeSq: Types.f32,
  lastLosTick: Types.ui32,
});

export const PatrolRoute = defineComponent({
  routeId: Types.ui16,
  nodeIndex: Types.ui8,
  waitUntilTick: Types.ui32,
});

export const LootTable = defineComponent({
  tableId: Types.ui16,
  seed: Types.ui32,
  opened: Types.ui8,
});

// ---------------------------------------------------------------------------
// Client-only
// ---------------------------------------------------------------------------

/** Index into a plain JS array of Object3D. `shared` never sees the Object3D. */
export const RenderRef = defineComponent({ index: Types.ui32 });

/** Previous transform, for render-time smoothing between sim ticks. */
export const PrevTransform = defineComponent({
  x: Types.f32,
  y: Types.f32,
  z: Types.f32,
  yaw: Types.f32,
  pitch: Types.f32,
});

/** Tag — the local player only. */
export const Predicted = defineComponent();

export const AudioEmitter = defineComponent({ busId: Types.ui8, lastPlayTick: Types.ui32 });
