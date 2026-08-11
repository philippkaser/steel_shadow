/**
 * ★ COUPLING POINT — `S_EVENT_BATCH` (0x83), the reliable sequenced channel.
 *
 * Snapshots describe state; events describe things that HAPPENED. The
 * difference matters because state can be delta-compressed and dropped — the
 * next snapshot supersedes it — and an event cannot. A missed `KILL` is a
 * missed kill, and no later packet repairs it.
 *
 * So events are sequenced and resent until acked. Over WebSocket that is
 * redundant, because TCP already guarantees it. It is here anyway, because
 * `docs/architecture.md` §6 promises the WebRTC swap happens without touching
 * game code, and an unreliable datagram channel is where this becomes the only
 * thing standing between a player and a kill that never registered.
 *
 * Batch layout (architecture §5.4):
 *
 *   0  u8    0x83
 *   1  u32   serverTick
 *   5  u16   firstSeq      — sequence number of the FIRST event in the batch
 *   7  u8    count
 *   8  …     count × { u8 type, u8 len, u8[len] }
 *
 * Two rules that are security properties, not stylistic ones, and both are
 * enforced by the server's routing rather than by anything in this file:
 * `HIT_CONFIRM` goes only to the shooter, `DAMAGE_TAKEN` only to the victim.
 * Broadcasting either hands every client a free ESP feed.
 */

import { MsgId } from "./messages.ts";
import type { BinaryReader } from "./reader.ts";
import type { BinaryWriter } from "./writer.ts";
import {
  decodeOct,
  dequantizePosXZ,
  dequantizePosY,
  encodeOct,
  quantizePosXZ,
  quantizePosY,
} from "./quantize.ts";

/** Event type ids. Append-only, exactly like message ids. */
export const EventId = {
  SHOT_FIRED: 0x01,
  IMPACT: 0x02,
  HIT_CONFIRM: 0x03,
  DAMAGE_TAKEN: 0x04,
  KILL: 0x05,
  RELOAD: 0x06,
  // Reserved in M0 so the numbering was settled before anything depended on it
  // — an id assigned late is an id assigned wrong. M3 spends them.
  EXTRACT: 0x07,
  ZONE_OPEN: 0x08,
  LOOT: 0x09,
  RAID_END: 0x0a,
  /**
   * Something went off. Broadcast to everyone, including whoever threw it.
   *
   * Unlike `SHOT_FIRED`, the thrower is NOT excluded. A grenade is not
   * predicted — it is a replicated entity from the tick it leaves the hand, and
   * the client has no idea when its fuse runs out — so the thrower needs the
   * event exactly as much as everyone else does.
   */
  EXPLOSION: 0x0b,
} as const;
export type EventId = (typeof EventId)[keyof typeof EventId];

/** `HIT_CONFIRM` flags. Append-only. */
export const HIT_FLAG = {
  Headshot: 1 << 0,
  Killed: 1 << 1,
  /** The victim is a drone, not a player — the hitmarker reads differently. */
  Ai: 1 << 2,
} as const;

/** `IMPACT` surface classes. Drives the decal and the impact sound. */
export const IMPACT_MATERIAL = {
  Concrete: 0,
  Metal: 1,
  Flesh: 2,
} as const;

/**
 * `IMPACT` flags. Append-only, same as everything else on the wire.
 *
 * The byte has been in the payload since M1 and was always zero, which was a
 * reservation rather than an oversight — this is what it was reserved for.
 *
 * It says what KIND of arrival this was, which the receiver genuinely cannot
 * derive: `SHOT_FIRED` names the weapon, but an impact is a separate event with
 * no weapon on it, and pairing the two would mean matching on position and
 * hoping. `Burn` is the difference between a bullet hole and a scorch mark, and
 * it is the whole cost of telling them apart.
 */
export const IMPACT_FLAG = {
  /** A beam weapon did this: it chars the surface rather than chipping it. */
  Burn: 1 << 0,
} as const;

/** Largest payload any event writes. Checked when queueing. */
export const MAX_EVENT_PAYLOAD = 32;

// ---------------------------------------------------------------------------
// Payload structs. Writers take world units and quantise; readers dequantise.
// One definition per quantity — the rule that keeps a metre a metre.
// ---------------------------------------------------------------------------

export interface ShotFiredEvent {
  shooter: number;
  weaponId: number;
  shotIndex: number;
  x: number;
  y: number;
  z: number;
  dirX: number;
  dirY: number;
  dirZ: number;
  subtick: number;
}

export function writeShotFired(w: BinaryWriter, e: ShotFiredEvent): void {
  const oct = encodeOct(e.dirX, e.dirY, e.dirZ);
  w.u16(e.shooter)
    .u16(e.weaponId)
    .u16(e.shotIndex & 0xffff)
    .u16(quantizePosXZ(e.x))
    .u16(quantizePosY(e.y))
    .u16(quantizePosXZ(e.z))
    .i16(oct.a)
    .i16(oct.b)
    .u8(e.subtick & 0xff);
}

export function readShotFired(r: BinaryReader, out: ShotFiredEvent): ShotFiredEvent {
  out.shooter = r.u16();
  out.weaponId = r.u16();
  out.shotIndex = r.u16();
  out.x = dequantizePosXZ(r.u16());
  out.y = dequantizePosY(r.u16());
  out.z = dequantizePosXZ(r.u16());
  const dir = decodeOct(r.i16(), r.i16());
  out.dirX = dir.x;
  out.dirY = dir.y;
  out.dirZ = dir.z;
  out.subtick = r.u8();
  return out;
}

export interface ImpactEvent {
  x: number;
  y: number;
  z: number;
  nx: number;
  ny: number;
  nz: number;
  material: number;
  flags: number;
}

export function writeImpact(w: BinaryWriter, e: ImpactEvent): void {
  const oct = encodeOct(e.nx, e.ny, e.nz);
  w.u16(quantizePosXZ(e.x))
    .u16(quantizePosY(e.y))
    .u16(quantizePosXZ(e.z))
    .i16(oct.a)
    .i16(oct.b)
    .u8(e.material)
    .u8(e.flags);
}

export function readImpact(r: BinaryReader, out: ImpactEvent): ImpactEvent {
  out.x = dequantizePosXZ(r.u16());
  out.y = dequantizePosY(r.u16());
  out.z = dequantizePosXZ(r.u16());
  const n = decodeOct(r.i16(), r.i16());
  out.nx = n.x;
  out.ny = n.y;
  out.nz = n.z;
  out.material = r.u8();
  out.flags = r.u8();
  return out;
}

/**
 * An explosion, as the client needs to draw it.
 *
 * The RADIUS is on the wire rather than the config id alone, and that is worth
 * defending: the id would be enough, and it is one byte fewer. But a barrel and
 * a frag and a swarm seeker all explode, they come from three different config
 * namespaces, and the day a fourth source appears the client would need a
 * fourth lookup table to know how big to draw the thing. A radius in
 * decimetres is one byte, is what the effect actually needs, and cannot get out
 * of step with the damage that was already applied on the server.
 */
export interface ExplosionEvent {
  x: number;
  y: number;
  z: number;
  /** Metres. Quantised to decimetres — 25.5 m is far bigger than any blast. */
  radiusM: number;
  /** `EXPLOSION_KIND`, which decides what it looks like, not what it did. */
  kind: number;
}

/**
 * What an explosion LOOKS like. Not what it does — the damage was applied on
 * the server before this was ever written.
 *
 * Deliberately not `ThrowableKind`: a barrel is not a throwable and a seeker is
 * not the grenade that spawned it, but all three want to be drawn, and the
 * renderer's question is "fire, smoke or electrical" rather than "which config
 * file". Append-only, like every other wire enum.
 */
export const EXPLOSION_KIND = {
  /** Fire and shrapnel. The frag, and barrels. */
  Blast: 0,
  /** A seeker, or a mine: smaller, and electrical rather than incendiary. */
  Arc: 1,
  /** A canister popping. No fire at all — the cloud is the event. */
  Smoke: 2,
} as const;

export function writeExplosion(w: BinaryWriter, e: ExplosionEvent): void {
  w.u16(quantizePosXZ(e.x))
    .u16(quantizePosY(e.y))
    .u16(quantizePosXZ(e.z))
    .u8(Math.max(0, Math.min(255, Math.round(e.radiusM * 10))))
    .u8(e.kind);
}

export function readExplosion(r: BinaryReader, out: ExplosionEvent): ExplosionEvent {
  out.x = dequantizePosXZ(r.u16());
  out.y = dequantizePosY(r.u16());
  out.z = dequantizePosXZ(r.u16());
  out.radiusM = r.u8() / 10;
  out.kind = r.u8();
  return out;
}

export interface HitConfirmEvent {
  victim: number;
  damage: number;
  zone: number;
  flags: number;
}

export function writeHitConfirm(w: BinaryWriter, e: HitConfirmEvent): void {
  w.u16(e.victim).u8(Math.min(255, Math.round(e.damage))).u8(e.zone).u8(e.flags);
}

export function readHitConfirm(r: BinaryReader, out: HitConfirmEvent): HitConfirmEvent {
  out.victim = r.u16();
  out.damage = r.u8();
  out.zone = r.u8();
  out.flags = r.u8();
  return out;
}

export interface DamageTakenEvent {
  attacker: number;
  damage: number;
  /** Direction the damage came FROM, world yaw, for the directional indicator. */
  dirYaw: number;
}

export function writeDamageTaken(w: BinaryWriter, e: DamageTakenEvent): void {
  let t = e.dirYaw / 6.283185307179586;
  t -= Math.floor(t);
  w.u16(e.attacker)
    .u8(Math.min(255, Math.round(e.damage)))
    .u16(Math.round(t * 65536) & 0xffff);
}

export function readDamageTaken(r: BinaryReader, out: DamageTakenEvent): DamageTakenEvent {
  out.attacker = r.u16();
  out.damage = r.u8();
  out.dirYaw = (r.u16() / 65536) * 6.283185307179586;
  return out;
}

export interface KillEvent {
  killer: number;
  victim: number;
  weaponId: number;
  flags: number;
}

export function writeKill(w: BinaryWriter, e: KillEvent): void {
  w.u16(e.killer).u16(e.victim).u16(e.weaponId).u8(e.flags);
}

export function readKill(r: BinaryReader, out: KillEvent): KillEvent {
  out.killer = r.u16();
  out.victim = r.u16();
  out.weaponId = r.u16();
  out.flags = r.u8();
  return out;
}

export interface ReloadEvent {
  entity: number;
  /** `RELOAD_PHASE` from sim/weapons.ts. */
  phase: number;
}

export function writeReload(w: BinaryWriter, e: ReloadEvent): void {
  w.u16(e.entity).u8(e.phase);
}

export function readReload(r: BinaryReader, out: ReloadEvent): ReloadEvent {
  out.entity = r.u16();
  out.phase = r.u8();
  return out;
}

// ---------------------------------------------------------------------------
// M3: the raid
// ---------------------------------------------------------------------------

/** Phases of an extraction, as everyone else sees it. Append-only. */
export const EXTRACT_PHASE = {
  /** Somebody has started the channel at this zone. */
  Begin: 0,
  /** They stopped, or were stopped. */
  Abort: 1,
  /** They are out, with everything they were carrying. */
  Complete: 2,
} as const;

/**
 * Somebody is extracting, and where.
 *
 * ── Broadcast, and deliberately so ──────────────────────────────────────────
 *
 * Every other piece of positional information in this protocol is rationed:
 * `HIT_CONFIRM` goes only to the shooter, `DAMAGE_TAKEN` only to the victim,
 * and area-of-interest culling exists because "who is where" is the thing a
 * cheat wants. This one is broadcast to the whole map on purpose, because the
 * brief says extraction "is the loudest thing you will ever do" and a secret
 * extraction is not loud.
 *
 * What it deliberately does NOT carry is WHO. The zone id is enough to light
 * the pad and put a line on everyone's HUD, and the zone's position is map data
 * both sides already have — so this says "somebody is leaving by the DOCK",
 * which is the tension, and not "player 4 is at (−41, 0, 0)", which is an ESP
 * feed with a justification attached.
 */
export interface ExtractEvent {
  zoneId: number;
  phase: number;
  /** 0–255 across the channel. Only meaningful on `Begin`. */
  progress: number;
}

export function writeExtract(w: BinaryWriter, e: ExtractEvent): void {
  w.u8(e.zoneId).u8(e.phase).u8(Math.max(0, Math.min(255, Math.round(e.progress))));
}

export function readExtract(r: BinaryReader, out: ExtractEvent): ExtractEvent {
  out.zoneId = r.u8();
  out.phase = r.u8();
  out.progress = r.u8();
  return out;
}

/**
 * The fourth extraction just opened. T-4:00, announced to everyone.
 *
 * An EVENT and not merely a bit in `S_RAID_STATE`, even though the mask in that
 * message carries the same fact one second later. The mask is state and this is
 * the announcement: state tells a player which doors are open if they look, and
 * a missed announcement is a player who never found out that the map changed.
 * The brief says "announced to everyone" and that is a different promise from
 * "visible on the HUD".
 *
 * The position rides along even though the zone is map data, because the client
 * needs somewhere to point a marker before it has decided which zone id that
 * was, and three quantised values are cheaper than a lookup that has to be
 * right.
 */
export interface ZoneOpenEvent {
  zoneId: number;
  x: number;
  y: number;
  z: number;
}

export function writeZoneOpen(w: BinaryWriter, e: ZoneOpenEvent): void {
  w.u8(e.zoneId).u16(quantizePosXZ(e.x)).u16(quantizePosY(e.y)).u16(quantizePosXZ(e.z));
}

export function readZoneOpen(r: BinaryReader, out: ZoneOpenEvent): ZoneOpenEvent {
  out.zoneId = r.u8();
  out.x = dequantizePosXZ(r.u16());
  out.y = dequantizePosY(r.u16());
  out.z = dequantizePosXZ(r.u16());
  return out;
}

/**
 * You took something out of a container. Sent to the taker only.
 *
 * Nobody else needs to know, and telling them would be a live feed of which
 * vaults are still worth walking to — which is information the map is supposed
 * to make you earn by going and looking.
 */
export interface LootEvent {
  /** The container. */
  containerEid: number;
  /** Data cores taken. */
  cores: number;
  /** Rounds added to the reserve, across both weapons. */
  ammo: number;
  /** Health packs taken. */
  packs: number;
}

export function writeLoot(w: BinaryWriter, e: LootEvent): void {
  w.u16(e.containerEid)
    .u8(Math.min(255, e.cores))
    .u16(Math.min(65535, e.ammo))
    .u8(Math.min(255, e.packs));
}

export function readLoot(r: BinaryReader, out: LootEvent): LootEvent {
  out.containerEid = r.u16();
  out.cores = r.u8();
  out.ammo = r.u16();
  out.packs = r.u8();
  return out;
}

/**
 * The raid is over, and how it went for you.
 *
 * Per-client rather than broadcast, because `survived` and `cores` are answers
 * to "what did YOU come away with". The reason is the same for everyone; the
 * rest is not.
 */
export interface RaidEndEvent {
  /** `RAID_END_REASON` from `sim/raid.ts`. */
  reason: number;
  /** Whether this client got out. Zero means they did not. */
  survived: number;
  /** Cores banked. Zero unless they extracted — that is the whole game. */
  cores: number;
  /** Players killed this raid. */
  kills: number;
}

export function writeRaidEnd(w: BinaryWriter, e: RaidEndEvent): void {
  w.u8(e.reason).u8(e.survived).u8(Math.min(255, e.cores)).u8(Math.min(255, e.kills));
}

export function readRaidEnd(r: BinaryReader, out: RaidEndEvent): RaidEndEvent {
  out.reason = r.u8();
  out.survived = r.u8();
  out.cores = r.u8();
  out.kills = r.u8();
  return out;
}

// ---------------------------------------------------------------------------
// Batch envelope
// ---------------------------------------------------------------------------

export const EVENT_BATCH_HEADER_BYTES = 8;

export interface EventBatchHeader {
  serverTick: number;
  firstSeq: number;
  count: number;
}

export function writeEventBatchHeader(w: BinaryWriter, h: EventBatchHeader): void {
  w.u8(MsgId.S_EVENT_BATCH).u32(h.serverTick).u16(h.firstSeq & 0xffff).u8(h.count);
}

/** One decoded event: the type, and a reader positioned at its payload. */
export interface DecodedEvent {
  seq: number;
  type: number;
  /** Offset of the payload within the packet, and its length. */
  offset: number;
  length: number;
}

export interface DecodedEventBatch {
  serverTick: number;
  firstSeq: number;
  events: DecodedEvent[];
}

export function createDecodedEventBatch(): DecodedEventBatch {
  return { serverTick: 0, firstSeq: 0, events: [] };
}

/**
 * Decode a batch envelope. The message id byte must already be consumed.
 *
 * Payloads are located, not parsed: the caller reads the ones it cares about
 * with the type-specific readers above, seeking the reader to `offset`. An
 * unknown type is skipped by its declared length rather than being fatal, which
 * is what lets a server add an event before every client has been reloaded.
 */
export function readEventBatch(r: BinaryReader, out: DecodedEventBatch): DecodedEventBatch {
  out.serverTick = r.u32();
  out.firstSeq = r.u16();
  const count = r.u8();
  out.events.length = 0;
  for (let i = 0; i < count; i++) {
    const type = r.u8();
    const length = r.u8();
    out.events.push({ seq: (out.firstSeq + i) & 0xffff, type, offset: r.position, length });
    r.skip(length);
  }
  return out;
}

export function writeAckEvent(w: BinaryWriter, seq: number): void {
  w.u8(MsgId.C_ACK_EVENT).u16(seq & 0xffff);
}

/**
 * Sequence numbers are u16 and they wrap. Comparing them with `<` breaks
 * exactly once per 65536 events, which on a busy raid is roughly every ten
 * minutes — long enough to ship and short enough to happen to a player.
 */
export function seqNewerThan(a: number, b: number): boolean {
  return ((a - b) & 0xffff) !== 0 && ((a - b) & 0xffff) < 0x8000;
}
