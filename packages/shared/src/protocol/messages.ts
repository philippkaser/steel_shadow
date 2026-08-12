/**
 * ★ COUPLING POINT — message ids and byte layouts.
 *
 * Everything on both sides of the wire agrees here or nowhere. Rules:
 *  - Client→server ids are 0x01–0x7F, server→client 0x80–0xFF, so a misrouted
 *    packet is detectable in one comparison.
 *  - Ids are append-only. Never reuse, never renumber.
 *  - Little-endian throughout.
 *  - Values on the wire are quantised ints (see quantize.ts). Baselines are kept
 *    in quantised form too, so "changed" means "changed on the wire" and a
 *    sub-quantum jitter can never pin a delta bit high forever.
 *
 * `PROTO_VERSION` is checked in C_HELLO. A browser game has stale tabs
 * connected across a deploy; this is not hypothetical.
 */

import type { BinaryReader } from "./reader.ts";
import type { BinaryWriter } from "./writer.ts";

/**
 * Bumped to 11: M3. The local block carries a CHANNEL and a core count, and
 * `S_RAID_STATE` starts being sent.
 *
 * The channel is three bytes — what you are doing, what to, and how far
 * through. It is server-owned for the reason the throwable belt is: extraction
 * depends on a zone being open, cracking on a vault still having something in
 * it, and looting on a body existing, and not one of those is a function of the
 * local command stream. The client draws the bar; authority decides whether it
 * fills.
 *
 * The core count rides here rather than in `S_INVENTORY` for the reason the
 * belt does — it is a number the player is looking at, and one that arrives
 * only when it changes is one that is wrong forever if a single message is
 * missed. One byte.
 *
 * `S_RAID_STATE` is a NEW ID and would not on its own need a version bump (see
 * the `S_DEV_REPLY` note). The local block growing five bytes does: a stale tab
 * would misparse every snapshot after the first.
 *
 * Bumped to 9: the local block describes a LOADOUT, not a weapon.
 *
 * A player carries two. Which is up, how long until it is usable, and both
 * magazines all have to survive a correction, for the same reason the single
 * magazine already did (see v4 below): they are pure functions of the command
 * stream right up until the server runs a step the client did not, and after
 * that nothing else in the protocol can resolve them.
 *
 * `weaponPhase` and `charge` come with them. They are the burst's unspent
 * rounds and the beam's wind-up — new weapon state that a replay reproduces
 * and a desync cannot, and both are cheap: four bits and a byte. Getting the
 * charge wrong is the expensive one, because it is the difference between the
 * amp discharging and not.
 *
 * Bumped to 8: `healthPacks` and `healTicks` in the local block.
 *
 * Both are predicted from the command stream, so in the healthy case the client
 * already has them — and both are also the only way it can resync after a
 * correction, exactly like the fire credit. Two bytes to the owning client
 * only, once per snapshot.
 *
 * Bumped to 7: `shotSeq` in the local block.
 *
 * The random cone was keyed on the spray index, which resets every burst, so
 * every burst drew the identical cone sequence and the first round of each was
 * thrown the same way all match. The fix keys it on a monotonic counter, and a
 * monotonic counter has to be reconciled like the rest of the weapon or a
 * replay would put the two sides on different lines.
 *
 * v6: a capability byte in `S_WELCOME`.
 *
 * The client used to be told what the server can do by a query parameter, which
 * is the client guessing. `?dev=1` against a production server produced a panel
 * whose every button was silently dropped. The server knows the answer, so it
 * says so once at the handshake.
 *
 * v5: `C_DEV` and a `devFlags` byte in the local block. Both are dev
 * facilities and both shift byte offsets, so a stale tab has to be turned away
 * rather than allowed to misparse every snapshot.
 *
 * v10: throwables. The command's button field widens to u32 (bits 14 and 15
 * were the last two free ones) and the local block carries the belt — which
 * slot is selected, how many of each remain, and the cook timer.
 *
 * v4: the local block carries the weapon's fire credit and spray index.
 *
 * They were left off on the grounds that both are pure functions of the command
 * stream and therefore cannot diverge. That is true right up until the server
 * runs a step the client did not — a join, a starved connection, a dropped
 * command — after which the two fire on different ticks forever and nothing in
 * the protocol can resolve it. The local block exists precisely to be "an
 * unambiguous authoritative state every tick"; omitting part of that state to
 * save four bytes cost a reconciliation loop instead.
 *
 * v3: sub-tick fire stamps, the cone seed in S_WELCOME, S_EVENT_BATCH.
 * v2: `inputBacklog` in the snapshot header (client tick steering).
 */
export const PROTO_VERSION = 11;

export const MsgId = {
  // client → server
  C_HELLO: 0x01,
  C_INPUT: 0x02,
  C_ACTION: 0x03,
  C_PING: 0x04,
  C_ACK_EVENT: 0x05,
  /** Dev room only. Refused unless the server was started with STEEL_DEV=1. */
  C_DEV: 0x06,
  // server → client
  S_WELCOME: 0x80,
  S_REJECT: 0x81,
  S_SNAPSHOT: 0x82,
  S_EVENT_BATCH: 0x83,
  S_PONG: 0x84,
  S_INVENTORY: 0x85,
  S_RAID_STATE: 0x86,
  /**
   * The answer to a `C_DEV`, as a line of text for the console.
   *
   * A new server→client id and NOT a `PROTO_VERSION` bump, which is worth
   * saying out loud because the rule elsewhere is the opposite. The version
   * gate exists so a stale tab cannot misparse a packet whose LAYOUT moved;
   * this adds an id rather than moving any byte of any existing message, and
   * the client's dispatch already ignores ids it does not know (see the
   * `default` in `net/connection.ts`). An old client talking to a new server
   * drops these on the floor and is otherwise correct — which is exactly the
   * behaviour a version bump would be protecting against.
   */
  S_DEV_REPLY: 0x87,
} as const;
export type MsgId = (typeof MsgId)[keyof typeof MsgId];

export const RejectReason = {
  BadTicket: 1,
  VersionMismatch: 2,
  RoomFull: 3,
  RaidOver: 4,
} as const;

/** Per-entity delta bits in `changeMask`. Append-only. */
export const CHANGE = {
  Position: 1 << 0,
  Rotation: 1 << 1,
  Velocity: 1 << 2,
  StateFlags: 1 << 3,
  Health: 1 << 4,
  Spawn: 1 << 5,
  /** Full 3D rotation, for entities that tumble. Players use Rotation instead. */
  Orientation: 1 << 6,
} as const;

/** Snapshot header flags. */
export const SNAP_FLAG = {
  Keyframe: 1 << 0,
  MoreFollows: 1 << 1,
} as const;

/** Largest packet either side will build. Snapshots are the driver. */
export const MAX_PACKET_BYTES = 8192;

// ---------------------------------------------------------------------------
// C_HELLO — 0x01
// ---------------------------------------------------------------------------

export interface Hello {
  protoVersion: number;
  /** The signed match ticket from the meta service. M0 sends a display name. */
  token: string;
}

export function writeHello(w: BinaryWriter, h: Hello): void {
  w.u8(MsgId.C_HELLO).u8(h.protoVersion).str8(h.token);
}

export function readHello(r: BinaryReader): Hello {
  return { protoVersion: r.u8(), token: r.str8() };
}

// ---------------------------------------------------------------------------
// C_INPUT — 0x02  (hot path, 30 Hz, unreliable-tolerant)
// ---------------------------------------------------------------------------

/** One command as it appears on the wire: 11 bytes, all quantised. */
export interface WireCommand {
  /**
   * `BUTTON` bits. A u32 on the wire, not a u16.
   *
   * Throwables took bits 14 and 15, which were the last two. Two more bytes a
   * command is 180 B/s upstream at 30 Hz with the redundancy, against a
   * downstream budget of 30 KB/s that this does not touch at all — and the
   * alternative was shipping a field with no room in it and paying a protocol
   * bump for the next thing anyway. The bump is now, once.
   */
  buttons: number;
  qMoveX: number;
  qMoveY: number;
  qYaw: number;
  qPitch: number;
  /**
   * Sub-tick fire timestamp, 0–255 across the tick. One byte, and it removes a
   * whole class of "I shot first" — see the `Command.subtick` comment and
   * docs/architecture.md §3. Held automatic fire ignores it; the weapon step
   * derives its own offset from the fire-rate accumulator.
   */
  subtick: number;
}

export const WIRE_COMMAND_BYTES = 11;

export interface InputPacket {
  /** Tick of the NEWEST command in the packet. */
  clientTick: number;
  /** Newest snapshot this client has applied — the delta baseline ack. */
  lastServerTick: number;
  /** Oldest first. */
  commands: WireCommand[];
}

export function writeInput(w: BinaryWriter, p: InputPacket): void {
  w.u8(MsgId.C_INPUT)
    .u32(p.clientTick)
    .u16(p.lastServerTick & 0xffff)
    .u8(p.commands.length);
  for (let i = 0; i < p.commands.length; i++) {
    const c = p.commands[i]!;
    w.u32(c.buttons).i8(c.qMoveX).i8(c.qMoveY).u16(c.qYaw).i16(c.qPitch).u8(c.subtick);
  }
}

export function readInput(r: BinaryReader, out: InputPacket): InputPacket {
  out.clientTick = r.u32();
  out.lastServerTick = r.u16();
  const count = r.u8();
  out.commands.length = 0;
  for (let i = 0; i < count; i++) {
    out.commands.push({
      buttons: r.u32(),
      qMoveX: r.i8(),
      qMoveY: r.i8(),
      qYaw: r.u16(),
      qPitch: r.i16(),
      subtick: r.u8(),
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// C_PING / S_PONG — 0x04 / 0x84
// ---------------------------------------------------------------------------

export function writePing(w: BinaryWriter, clientTimeMs: number): void {
  w.u8(MsgId.C_PING).u32(clientTimeMs >>> 0);
}

export function writePong(w: BinaryWriter, clientTimeMs: number, serverTimeMs: number): void {
  w.u8(MsgId.S_PONG).u32(clientTimeMs >>> 0).u32(serverTimeMs >>> 0);
}

// ---------------------------------------------------------------------------
// S_WELCOME — 0x80 / S_REJECT — 0x81
// ---------------------------------------------------------------------------

/**
 * What this server is willing to do, sent once in `S_WELCOME`.
 *
 * A capability the client asks for with a query parameter is the client
 * guessing. The server is the only thing that knows, and it knows at the
 * handshake, so it says so there. Append-only, like every other wire constant.
 */
export const WELCOME_FLAG = {
  /** `C_DEV` is accepted: dev panel, map switching, the powers. */
  Dev: 1 << 0,
} as const;

export interface Welcome {
  protoVersion: number;
  yourEntityId: number;
  serverTick: number;
  mapId: number;
  raidEndTick: number;
  /** `WELCOME_FLAG` bits. Zero on any server that was not started for dev. */
  flags: number;
  /**
   * Per-player, per-raid seed for the weapon's random cone.
   *
   * The client has to draw the tracer along the same line the server resolves
   * the hit on, so the cone is derived rather than drawn — `hash32(seed,
   * shotIndex)` on both sides. Issued once here instead of four bytes per shot
   * on the wire. See `shared/sim/weapons.ts`.
   */
  weaponSeed: number;
}

export function writeWelcome(w: BinaryWriter, m: Welcome): void {
  w.u8(MsgId.S_WELCOME)
    .u8(m.protoVersion)
    .u16(m.yourEntityId)
    .u32(m.serverTick)
    .u16(m.mapId)
    .u32(m.raidEndTick)
    .u32(m.weaponSeed >>> 0)
    .u8(m.flags);
}

export function readWelcome(r: BinaryReader): Welcome {
  return {
    protoVersion: r.u8(),
    yourEntityId: r.u16(),
    serverTick: r.u32(),
    mapId: r.u16(),
    raidEndTick: r.u32(),
    weaponSeed: r.u32(),
    flags: r.u8(),
  };
}

export function writeReject(w: BinaryWriter, reason: number): void {
  w.u8(MsgId.S_REJECT).u8(reason);
}

// ---------------------------------------------------------------------------
// S_SNAPSHOT — 0x82  (hot path, 30 Hz)
// ---------------------------------------------------------------------------

/**
 * The local player block is ALWAYS full, never delta-compressed.
 * Reconciliation needs an unambiguous authoritative state every tick; delta-
 * compressing it saves 15 bytes and costs a class of bug.
 */
export interface LocalBlock {
  qx: number;
  qy: number;
  qz: number;
  qvx: number;
  qvy: number;
  qvz: number;
  qYaw: number;
  qPitch: number;
  health: number;
  stateFlags: number;
  /** Which slot is up: 0 primary, 1 secondary. */
  activeSlot: number;
  /**
   * Config id in each slot, in slot order. 0 means the slot is empty.
   *
   * Sent every tick rather than once at the handshake, and the two bytes are
   * worth it: this is how the client learns what it is holding at all. A
   * loadout can change mid-raid — a respawn, M4's stash, the dev picker — and a
   * client that was told once would go on predicting with the wrong rate of
   * fire and the wrong magazine size for the rest of the match.
   */
  slotConfigIds: [number, number];
  /** Magazine and reserve, in slot order. Both slots, always. */
  slotAmmoMag: [number, number];
  slotAmmoReserve: [number, number];
  /** Ticks before the active weapon may be used. See `sim/loadout.ts`. */
  raiseTicks: number;
  /**
   * Fire-rate accumulator and spray index, for the ACTIVE weapon.
   *
   * Both are derived from the command stream, so in the healthy case the client
   * already has them — and in the unhealthy case they are the only way it can
   * ever get back in step. See the PROTO_VERSION note. The stowed weapon needs
   * none of it: nothing about it can advance while it is put away.
   */
  fireCreditQ8: number;
  shotIndex: number;
  /** Monotonic rounds-fired counter. Keys the random cone — see sim/weapons.ts. */
  shotSeq: number;
  /**
   * `WEAPON_PHASE` bits for the active weapon: unspent burst rounds, and
   * whether the beam is live.
   *
   * Packed rather than given a byte each because they are both tiny and both
   * only mean anything to one fire mode, and the local block is the one
   * structure in the protocol paid for on every tick of every client.
   */
  weaponPhase: number;
  /** Beam charge, in ticks. 0 on anything that does not charge. */
  charge: number;
  /**
   * `DEV_STATE` bits — noclip, god, frozen.
   *
   * In the local block rather than the replicated entity `stateFlags` for two
   * reasons: that byte has one bit left and these are three, and nobody else
   * needs to know you are noclipping. The owning client is the only one that
   * receives this.
   */
  devFlags: number;
  /**
   * The throwable belt: which slot is selected, and how many of each remain.
   *
   * SERVER-OWNED and replicated every tick, not predicted. A thrown device is
   * not a function of the local command stream after the tick it leaves the
   * hand — nobody predicts a grenade for the same reason nobody predicts a
   * crate — so the count is authority's to state and the client's to display.
   *
   * It rides here rather than in a correction because of the rule that caught
   * `SERVER_OWNED_STATE`: a player who throws while standing still never
   * diverges in POSITION, so a count that only travelled with a position
   * correction would never arrive at all.
   *
   * Five bytes a tick per client. The alternative — an event on pickup and on
   * throw — is a count that is wrong forever if one event is missed, which for
   * a number the player is looking at is worse than the bandwidth.
   */
  throwSelected: number;
  throwCounts: number[];
  /**
   * Ticks left on a grenade being COOKED in the hand, or 0.
   *
   * Only the frag cooks. It is here rather than derived because the fuse is
   * authoritative — a client that ran its own cook timer would show a number
   * that is not the one deciding when the thing goes off in its hand.
   */
  cookTicks: number;
  /** Health packs carried. See `sim/heal.ts`. */
  healthPacks: number;
  /** Ticks left in the heal channel, 0 when idle. */
  healTicks: number;
  /**
   * `CHANNEL` — extracting, cracking a vault, or stripping a body.
   *
   * SERVER-OWNED, and not predicted at all. Every one of the three depends on
   * something the command stream does not imply: whether the zone is open,
   * whether the vault still holds anything, whether the body is still there.
   * A client that predicted the bar would fill it and then be told it had not.
   */
  channelKind: number;
  /**
   * What the channel is against: a zone id, or the low byte of a container's
   * entity id.
   *
   * A byte, not a `u16`, and that is a real constraint rather than a saving:
   * the client uses it only to LABEL the bar, and it re-resolves the target
   * itself through `interactionAt` every frame anyway. Ambiguity between two
   * containers 256 ids apart costs a wrong word on a prompt for the duration of
   * a channel, and never costs the wrong thing being looted, because the server
   * holds the real id.
   */
  channelTarget: number;
  /**
   * Ticks accumulated. `u16`, because extraction is 240 and a `u8` would be
   * one refactor away from silently wrapping at eight and a half seconds.
   */
  channelTicks: number;
  /** Data cores carried. The score, and what you lose by dying. */
  cores: number;
}

/**
 * `weaponPhase` bits. Append-only, like every other wire constant.
 *
 * Four bits of burst is a burst of up to 15, which is comfortably past
 * `BurstConfig.count`'s own ceiling — so the packing can never silently
 * truncate a legal config.
 */
export const WEAPON_PHASE = {
  BurstMask: 0x0f,
  BeamActive: 1 << 4,
} as const;

export const LOCAL_BLOCK_BYTES = 54;
export const SNAPSHOT_HEADER_BYTES = 13;

export function createLocalBlock(): LocalBlock {
  return {
    qx: 0,
    qy: 0,
    qz: 0,
    qvx: 0,
    qvy: 0,
    qvz: 0,
    qYaw: 0,
    qPitch: 0,
    health: 0,
    stateFlags: 0,
    activeSlot: 0,
    slotConfigIds: [0, 0],
    slotAmmoMag: [0, 0],
    slotAmmoReserve: [0, 0],
    raiseTicks: 0,
    fireCreditQ8: 0,
    shotIndex: 0,
    shotSeq: 0,
    weaponPhase: 0,
    charge: 0,
    devFlags: 0,
    throwSelected: 0,
    throwCounts: [0, 0, 0, 0],
    cookTicks: 0,
    healthPacks: 0,
    healTicks: 0,
    channelKind: 0,
    channelTarget: 0,
    channelTicks: 0,
    cores: 0,
  };
}

/** Replicated entity state, held quantised on both sides. */
export interface EntitySnapshot {
  eid: number;
  qx: number;
  qy: number;
  qz: number;
  qYaw: number;
  qPitch: number;
  qvx: number;
  qvy: number;
  qvz: number;
  /** Smallest-three packed unit quaternion. Only set on tumbling entities. */
  qOri: number;
  stateFlags: number;
  health: number;
  // Spawn descriptor — sent once, when the entity enters the interest set.
  archetype: number;
  configId: number;
  team: number;
  name: string;
}

export function createEntitySnapshot(eid = 0): EntitySnapshot {
  return {
    eid,
    qx: 0,
    qy: 0,
    qz: 0,
    qYaw: 0,
    qPitch: 0,
    qvx: 0,
    qvy: 0,
    qvz: 0,
    qOri: 0,
    stateFlags: 0,
    health: 0,
    archetype: 0,
    configId: 0,
    team: 0,
    name: "",
  };
}

export function copyEntitySnapshot(src: EntitySnapshot, dst: EntitySnapshot): EntitySnapshot {
  dst.eid = src.eid;
  dst.qx = src.qx;
  dst.qy = src.qy;
  dst.qz = src.qz;
  dst.qYaw = src.qYaw;
  dst.qPitch = src.qPitch;
  dst.qvx = src.qvx;
  dst.qvy = src.qvy;
  dst.qvz = src.qvz;
  dst.qOri = src.qOri;
  dst.stateFlags = src.stateFlags;
  dst.health = src.health;
  dst.archetype = src.archetype;
  dst.configId = src.configId;
  dst.team = src.team;
  dst.name = src.name;
  return dst;
}

/**
 * Which fields differ between a baseline and the current state.
 * This function defines what "changed" means on the wire, so it lives here
 * rather than in the server, even though only the server calls it.
 */
export function computeChangeMask(
  prev: EntitySnapshot | undefined,
  next: EntitySnapshot,
): number {
  if (prev === undefined) {
    return (
      CHANGE.Spawn |
      CHANGE.Position |
      CHANGE.Rotation |
      CHANGE.Velocity |
      CHANGE.StateFlags |
      CHANGE.Health |
      (next.qOri !== 0 ? CHANGE.Orientation : 0)
    );
  }
  let mask = 0;
  if (prev.qx !== next.qx || prev.qy !== next.qy || prev.qz !== next.qz) mask |= CHANGE.Position;
  if (prev.qYaw !== next.qYaw || prev.qPitch !== next.qPitch) mask |= CHANGE.Rotation;
  if (prev.qvx !== next.qvx || prev.qvy !== next.qvy || prev.qvz !== next.qvz)
    mask |= CHANGE.Velocity;
  if (prev.stateFlags !== next.stateFlags) mask |= CHANGE.StateFlags;
  if (prev.health !== next.health) mask |= CHANGE.Health;
  if (prev.qOri !== next.qOri) mask |= CHANGE.Orientation;
  return mask;
}

export interface SnapshotHeader {
  serverTick: number;
  ackedClientTick: number;
  baselineTick: number;
  flags: number;
  /**
   * How many of this client's commands are still queued on the server after
   * this tick consumed one, or −1 if the queue was empty and the server had
   * nothing to simulate.
   *
   * This is the feedback signal for the client's tick-rate steering. Client and
   * server both nominally run at 30Hz but from unrelated clocks — rAF versus a
   * timer deadline — so their phase drifts continuously. Without a control
   * loop the server's queue oscillates between empty and backed up, and an
   * empty queue means the server has no command for a tick the client has
   * already predicted. One byte per snapshot buys a stable pipeline.
   */
  inputBacklog: number;
}

export function writeSnapshotHeader(w: BinaryWriter, h: SnapshotHeader): void {
  w.u8(MsgId.S_SNAPSHOT)
    .u32(h.serverTick)
    .u32(h.ackedClientTick)
    .u16(h.baselineTick & 0xffff)
    .u8(h.flags)
    .i8(h.inputBacklog);
}

export function writeLocalBlock(w: BinaryWriter, b: LocalBlock): void {
  w.u16(b.qx)
    .u16(b.qy)
    .u16(b.qz)
    .i16(b.qvx)
    .i16(b.qvy)
    .i16(b.qvz)
    .u16(b.qYaw)
    .i16(b.qPitch)
    .u8(b.health)
    .u8(b.stateFlags)
    .u8(b.activeSlot)
    .u16(b.slotConfigIds[0])
    .u16(b.slotConfigIds[1])
    .u16(b.slotAmmoMag[0])
    .u16(b.slotAmmoMag[1])
    .u16(b.slotAmmoReserve[0])
    .u16(b.slotAmmoReserve[1])
    .u8(b.raiseTicks)
    .u16(b.fireCreditQ8)
    .u16(b.shotIndex)
    .u16(b.shotSeq)
    .u8(b.weaponPhase)
    .u8(b.charge)
    .u8(b.devFlags)
    .u8(b.throwSelected)
    .u8(b.throwCounts[0] ?? 0)
    .u8(b.throwCounts[1] ?? 0)
    .u8(b.throwCounts[2] ?? 0)
    .u8(b.throwCounts[3] ?? 0)
    .u8(b.cookTicks)
    .u8(b.healthPacks)
    .u8(b.healTicks)
    .u8(b.channelKind)
    .u8(b.channelTarget)
    .u16(b.channelTicks)
    .u8(b.cores);
}

export function writeEntityRecord(w: BinaryWriter, e: EntitySnapshot, mask: number): void {
  w.u16(e.eid).u8(mask);
  if (mask & CHANGE.Position) w.u16(e.qx).u16(e.qy).u16(e.qz);
  if (mask & CHANGE.Rotation) w.u16(e.qYaw).i16(e.qPitch);
  if (mask & CHANGE.Velocity) w.i16(e.qvx).i16(e.qvy).i16(e.qvz);
  if (mask & CHANGE.StateFlags) w.u8(e.stateFlags);
  if (mask & CHANGE.Health) w.u8(e.health);
  if (mask & CHANGE.Spawn) w.u8(e.archetype).u16(e.configId).u8(e.team).str8(e.name);
  if (mask & CHANGE.Orientation) w.u32(e.qOri);
}

/** Bytes an entity record occupies for a given mask — used by the size budget tool. */
export function entityRecordBytes(mask: number, nameBytes = 0): number {
  let n = 3;
  if (mask & CHANGE.Position) n += 6;
  if (mask & CHANGE.Rotation) n += 4;
  if (mask & CHANGE.Velocity) n += 6;
  if (mask & CHANGE.StateFlags) n += 1;
  if (mask & CHANGE.Health) n += 1;
  if (mask & CHANGE.Spawn) n += 5 + nameBytes;
  if (mask & CHANGE.Orientation) n += 4;
  return n;
}

export interface DecodedEntityRecord {
  eid: number;
  mask: number;
  state: EntitySnapshot;
}

export interface DecodedSnapshot {
  header: SnapshotHeader;
  local: LocalBlock;
  removed: number[];
  records: DecodedEntityRecord[];
}

export function createDecodedSnapshot(): DecodedSnapshot {
  return {
    header: { serverTick: 0, ackedClientTick: 0, baselineTick: 0, flags: 0, inputBacklog: 0 },
    local: createLocalBlock(),
    removed: [],
    records: [],
  };
}

/**
 * Decode a snapshot payload. The message id byte must already be consumed.
 * Partial fields land in `record.state`; fields not present in the mask are left
 * at zero and must be filled from the baseline by `applySnapshot`.
 */
export function readSnapshot(r: BinaryReader, out: DecodedSnapshot): DecodedSnapshot {
  const h = out.header;
  h.serverTick = r.u32();
  h.ackedClientTick = r.u32();
  h.baselineTick = r.u16();
  h.flags = r.u8();
  h.inputBacklog = r.i8();

  const b = out.local;
  b.qx = r.u16();
  b.qy = r.u16();
  b.qz = r.u16();
  b.qvx = r.i16();
  b.qvy = r.i16();
  b.qvz = r.i16();
  b.qYaw = r.u16();
  b.qPitch = r.i16();
  b.health = r.u8();
  b.stateFlags = r.u8();
  b.activeSlot = r.u8();
  b.slotConfigIds[0] = r.u16();
  b.slotConfigIds[1] = r.u16();
  b.slotAmmoMag[0] = r.u16();
  b.slotAmmoMag[1] = r.u16();
  b.slotAmmoReserve[0] = r.u16();
  b.slotAmmoReserve[1] = r.u16();
  b.raiseTicks = r.u8();
  b.fireCreditQ8 = r.u16();
  b.shotIndex = r.u16();
  b.shotSeq = r.u16();
  b.weaponPhase = r.u8();
  b.charge = r.u8();
  b.devFlags = r.u8();
  b.throwSelected = r.u8();
  b.throwCounts[0] = r.u8();
  b.throwCounts[1] = r.u8();
  b.throwCounts[2] = r.u8();
  b.throwCounts[3] = r.u8();
  b.cookTicks = r.u8();
  b.healthPacks = r.u8();
  b.healTicks = r.u8();
  b.channelKind = r.u8();
  b.channelTarget = r.u8();
  b.channelTicks = r.u16();
  b.cores = r.u8();

  out.removed.length = 0;
  const removedCount = r.u8();
  for (let i = 0; i < removedCount; i++) out.removed.push(r.u16());

  out.records.length = 0;
  const entityCount = r.u8();
  for (let i = 0; i < entityCount; i++) {
    const eid = r.u16();
    const mask = r.u8();
    const s = createEntitySnapshot(eid);
    if (mask & CHANGE.Position) {
      s.qx = r.u16();
      s.qy = r.u16();
      s.qz = r.u16();
    }
    if (mask & CHANGE.Rotation) {
      s.qYaw = r.u16();
      s.qPitch = r.i16();
    }
    if (mask & CHANGE.Velocity) {
      s.qvx = r.i16();
      s.qvy = r.i16();
      s.qvz = r.i16();
    }
    if (mask & CHANGE.StateFlags) s.stateFlags = r.u8();
    if (mask & CHANGE.Health) s.health = r.u8();
    if (mask & CHANGE.Spawn) {
      s.archetype = r.u8();
      s.configId = r.u16();
      s.team = r.u8();
      s.name = r.str8();
    }
    if (mask & CHANGE.Orientation) s.qOri = r.u32();
    out.records.push({ eid, mask, state: s });
  }
  return out;
}

/**
 * Fold a decoded delta onto a baseline, producing the absolute state at
 * `header.serverTick`. `baseline` is not mutated.
 *
 * Both sides use this: the server to reconstruct what a client believes, the
 * client to reconstruct what the server sent. One implementation, so "what does
 * a missing bit mean" can only have one answer.
 */
export function applySnapshot(
  baseline: ReadonlyMap<number, EntitySnapshot>,
  decoded: DecodedSnapshot,
  out: Map<number, EntitySnapshot>,
): Map<number, EntitySnapshot> {
  out.clear();
  const keyframe = (decoded.header.flags & SNAP_FLAG.Keyframe) !== 0;
  if (!keyframe) {
    for (const [eid, s] of baseline) out.set(eid, copyEntitySnapshot(s, createEntitySnapshot()));
    for (let i = 0; i < decoded.removed.length; i++) out.delete(decoded.removed[i]!);
  }

  for (let i = 0; i < decoded.records.length; i++) {
    const rec = decoded.records[i]!;
    let target = out.get(rec.eid);
    if (target === undefined) {
      target = createEntitySnapshot(rec.eid);
      out.set(rec.eid, target);
    }
    const s = rec.state;
    if (rec.mask & CHANGE.Position) {
      target.qx = s.qx;
      target.qy = s.qy;
      target.qz = s.qz;
    }
    if (rec.mask & CHANGE.Rotation) {
      target.qYaw = s.qYaw;
      target.qPitch = s.qPitch;
    }
    if (rec.mask & CHANGE.Velocity) {
      target.qvx = s.qvx;
      target.qvy = s.qvy;
      target.qvz = s.qvz;
    }
    if (rec.mask & CHANGE.StateFlags) target.stateFlags = s.stateFlags;
    if (rec.mask & CHANGE.Health) target.health = s.health;
    if (rec.mask & CHANGE.Spawn) {
      target.archetype = s.archetype;
      target.configId = s.configId;
      target.team = s.team;
      target.name = s.name;
    }
    if (rec.mask & CHANGE.Orientation) target.qOri = s.qOri;
  }
  return out;
}

// ---------------------------------------------------------------------------
// S_RAID_STATE — 0x86
// ---------------------------------------------------------------------------

/**
 * The raid clock and the doors, at 1 Hz.
 *
 * Declared in `MsgId` since M0 and never sent until now, with the note "timer,
 * zone states — 1 Hz, it changes slowly". It does, and that is the whole
 * argument for it being its own message rather than fields in the snapshot:
 * eleven bytes thirty times a second, per client, to carry a number that
 * changes once a second and a mask that changes twice a raid, would be 2.6 KB/s
 * of the 30 KB/s budget spent on nothing.
 *
 * It is not delta-compressed and not acked. A dropped one costs a second of
 * stale clock and is replaced by the next; there is nothing in it that a later
 * message cannot repair, which is exactly the property that separates state
 * from an event. The ANNOUNCEMENT that the fourth door opened is an event
 * (`ZONE_OPEN`), because a missed announcement is a missed announcement.
 */
export interface RaidState {
  /** `RAID_PHASE`. */
  phase: number;
  /** Ticks left on the clock. Zero once the raid is over. */
  ticksRemaining: number;
  /** Bit N is extraction zone N. See `sim/raid.ts`. */
  openZones: number;
  /** Players still in the raid, alive and not yet extracted. */
  alive: number;
  /** Players who got out with what they were carrying. */
  extracted: number;
  /**
   * Data cores still in unopened vaults.
   *
   * On the wire because it is the one number that tells a player whether the
   * map is worth staying on, and it is not derivable from anything else they
   * can see — a vault three floors away is not in their interest set.
   */
  coresRemaining: number;
}

export function createRaidState(): RaidState {
  return { phase: 0, ticksRemaining: 0, openZones: 0, alive: 0, extracted: 0, coresRemaining: 0 };
}

export function writeRaidState(w: BinaryWriter, s: RaidState): void {
  w.u8(MsgId.S_RAID_STATE)
    .u8(s.phase)
    .u32(s.ticksRemaining)
    .u8(s.openZones)
    .u8(s.alive)
    .u8(s.extracted)
    .u8(s.coresRemaining);
}

export function readRaidState(r: BinaryReader, out: RaidState): RaidState {
  out.phase = r.u8();
  out.ticksRemaining = r.u32();
  out.openZones = r.u8();
  out.alive = r.u8();
  out.extracted = r.u8();
  out.coresRemaining = r.u8();
  return out;
}

// ---------------------------------------------------------------------------
// C_DEV — 0x06  (dev room only)
// ---------------------------------------------------------------------------

/**
 * Dev commands, on the websocket rather than over HTTP.
 *
 * The alternative — a `/dev/…` endpoint like the feel lab's — cannot identify
 * WHICH client is asking without inventing a session, and every one of these
 * except the map change is per-player. The socket already knows.
 *
 * The whole message is refused unless the raid server was started with
 * `STEEL_DEV=1`, so none of it is reachable in a deployed build.
 */
export const DevCmd = {
  /** `arg` is a map id. Everyone is re-inserted; see Room.setMap. */
  SetMap: 1,
  /** `arg` is an index into the map's `stations`. */
  Teleport: 2,
  /** `arg` is a `DEV_STATE` bit to toggle. */
  ToggleDev: 3,
  /** `arg` drones to keep alive in the room. */
  SetDrones: 4,
  /** Advance the sim `arg` ticks while frozen, then freeze again. */
  Step: 5,
  /** Put every target and drone back. `arg` is ignored. */
  Reset: 6,
  /** `arg` is a health value. Used to test damage and death on demand. */
  SetHealth: 7,
  /**
   * Re-issue this player's loadout. `arg` is `primaryId | secondaryId << 8`.
   *
   * Config ids rather than slot indices, because `ids.lock.json` is the only
   * stable name a weapon has (see `config/registry.ts`) and a dev command that
   * addressed weapons by array position would repoint itself the next time
   * someone dropped a JSON file in.
   */
  SetLoadout: 8,
  /**
   * Wind the raid clock to `arg` SECONDS remaining.
   *
   * The single most useful dev command M3 adds, and it is worth saying why:
   * everything interesting about a raid happens at two moments twelve minutes
   * apart, and without this the only way to see either is to wait. `raid 241`
   * puts you one second before the fourth door opens.
   */
  SetRaidClock: 9,
  /** Put `arg` data cores in your own bag, for testing the result screen. */
  SetCores: 10,
} as const;
export type DevCmd = (typeof DevCmd)[keyof typeof DevCmd];

export interface DevCommand {
  cmd: number;
  arg: number;
}

export function writeDev(w: BinaryWriter, c: DevCommand): void {
  w.u8(MsgId.C_DEV).u8(c.cmd).i32(c.arg);
}

export function readDev(r: BinaryReader, out: DevCommand): DevCommand {
  out.cmd = r.u8();
  out.arg = r.i32();
  return out;
}

// ---------------------------------------------------------------------------
// S_DEV_REPLY — 0x87  (dev room only)
// ---------------------------------------------------------------------------

/**
 * What the server did with a dev command, in words.
 *
 * `Room.runDevCommand` has always produced this string and always thrown it
 * away into a server-side log, which is the wrong place for it: the person who
 * needs to know that a command was REFUSED is the one who typed it. Without
 * this the console can only report what it sent, which makes "nothing happened"
 * and "the server said no" look identical.
 */
export function writeDevReply(w: BinaryWriter, ok: boolean, text: string): void {
  w.u8(MsgId.S_DEV_REPLY).u8(ok ? 1 : 0).str8(text);
}

export function readDevReply(r: BinaryReader): { ok: boolean; text: string } {
  return { ok: r.u8() !== 0, text: r.str8() };
}
