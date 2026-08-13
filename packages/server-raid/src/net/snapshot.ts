/**
 * Snapshot assembly: per-client, delta against that client's acked baseline.
 */

import {
  PropKind,
  Throwable,
  ARCHETYPE,
  CHANGE,
  CHANNEL,
  M1_DRONE,
  Health,
  Orientation,
  MoveState,
  PROP_STATE,
  Position,
  Rotation,
  Rng,
  SNAP_FLAG,
  Velocity,
  WEAPON_PHASE,
  WeaponSlot,
  WeaponSlotB,
  Loadout,
  computeChangeMask,
  copyEntitySnapshot,
  createEntitySnapshot,
  createLocalBlock,
  quantizePitch,
  quantizePosXZ,
  quantizePosY,
  quantizeQuat,
  quantizeVel,
  quantizeYaw,
  writeEntityRecord,
  writeLocalBlock,
  writeSnapshotHeader,
  type EntitySnapshot,
} from "@steel/shared";
import { droneStateFlags } from "../ai/drone.ts";
import type { ClientConn } from "./client.ts";
import type { Room } from "../room.ts";

/**
 * Dev-build snapshot loss.
 *
 * The WebSocket transport pretends to have an unreliable channel; this is what
 * makes the pretence true. If loss is not injected from day one, the WebRTC
 * swap surfaces a year of latent "it always arrives" assumptions at once.
 * Seeded, so a bad frame is reproducible.
 */
const LOSS_RATE = Number(process.env.STEEL_SNAPSHOT_LOSS ?? (process.env.NODE_ENV === "production" ? "0" : "0.02"));
const lossRng = new Rng(0xc0ffee);

/**
 * Area-of-interest filter.
 *
 * In M0 every entity is in every client's interest set — one small room, eight
 * players. The hook exists here, called on the real path, because AoI is not an
 * optimisation: it is the only anti-wallhack a browser client gets, and it
 * ships with the raid in M3. When it does, this is the only function that
 * changes.
 */
function inInterestSet(_room: Room, _viewer: ClientConn, _eid: number): boolean {
  return true;
}

const emptyBaseline = new Map<number, EntitySnapshot>();

/** Reused scratch: this tick's absolute state for every replicated entity. */
const currentStates = new Map<number, EntitySnapshot>();
const statePool: EntitySnapshot[] = [];
let poolUsed = 0;

function takeState(): EntitySnapshot {
  if (poolUsed < statePool.length) return statePool[poolUsed++]!;
  const s = createEntitySnapshot();
  statePool.push(s);
  poolUsed++;
  return s;
}

const localBlock = createLocalBlock();

export function buildAndSendSnapshots(room: Room): void {
  const tick = room.world.tick;

  // 1. Quantise every replicated entity once, not once per viewer.
  poolUsed = 0;
  currentStates.clear();
  for (const client of room.clients.values()) {
    if (!client.authed) continue;
    // An extracted player is OUT OF THE WORLD. Leaving them in would leave a
    // body standing on the pad for the rest of the raid — and, worse, one that
    // moves, because they are still sending commands while they watch the
    // result. Dropping them here removes them from every other client's view
    // through the ordinary removal path, which is exactly what happened.
    if (client.extracted) continue;
    const eid = client.eid;
    const s = takeState();
    s.eid = eid;
    s.qx = quantizePosXZ(Position.x[eid]!);
    s.qy = quantizePosY(Position.y[eid]!);
    s.qz = quantizePosXZ(Position.z[eid]!);
    s.qYaw = quantizeYaw(Rotation.yaw[eid]!);
    s.qPitch = quantizePitch(Rotation.pitch[eid]!);
    // Velocity is deliberately NOT replicated for remote entities.
    //
    // Snapshot interpolation renders remotes between two received positions;
    // it never needs their velocity. Sending it anyway costs 6 B per moving
    // entity per tick — about 30% of the entire snapshot budget (18.2 KB/s vs
    // 13.5 KB/s in the brief's worst case) for information the client does not
    // consume. This is also the assumption behind the 415 B/tick figure in
    // architecture.md §5.3.
    //
    // CHANGE.Velocity stays in the protocol for the case that will eventually
    // want it: extrapolating an entity whose interpolation buffer has run dry.
    // When that lands, set these here and the delta mask handles the rest. The
    // baseline recorded below must always match what the client actually holds,
    // so the field is zeroed rather than masked off after the fact.
    s.qvx = 0;
    s.qvy = 0;
    s.qvz = 0;
    s.qOri = 0; // players replicate yaw/pitch, not a full quaternion
    s.stateFlags = MoveState.flags[eid]!;
    s.health = Math.min(255, Health.current[eid]!);
    s.archetype = room.archetypeOf(eid);
    s.configId = 0;
    s.team = client.team;
    s.name = client.name;
    currentStates.set(eid, s);
  }

  // Drones. Replicated like players — position, facing, health — but with a
  // configId, because the client needs to know WHICH enemy to draw and M5 will
  // have several. `stateFlags` carries nothing yet; a drone has no crouch.
  for (let i = 0; i < room.droneEids.length; i++) {
    const eid = room.droneEids[i]!;
    const s2 = takeState();
    s2.eid = eid;
    s2.qx = quantizePosXZ(Position.x[eid]!);
    s2.qy = quantizePosY(Position.y[eid]!);
    s2.qz = quantizePosXZ(Position.z[eid]!);
    s2.qYaw = quantizeYaw(Rotation.yaw[eid]!);
    s2.qPitch = quantizePitch(Rotation.pitch[eid]!);
    s2.qvx = 0;
    s2.qvy = 0;
    s2.qvz = 0;
    s2.qOri = 0;
    // What it is visibly doing: alert, winding up, firing, staggered. The byte
    // was always zero and is already in the record, so the whole telegraph is
    // free — see `DRONE_STATE`.
    s2.stateFlags = droneStateFlags(eid, tick);
    s2.health = Math.min(255, Health.current[eid]!);
    s2.archetype = ARCHETYPE.Drone;
    s2.configId = room.droneConfigOf(eid).id;
    s2.team = 255;
    s2.name = "";
    currentStates.set(eid, s2);
  }

  // Dev-room targets. Replicated like a drone: position, facing, health.
  for (let i = 0; i < room.targets_.length; i++) {
    const eid = room.targets_[i]!.eid;
    const s3 = takeState();
    s3.eid = eid;
    s3.qx = quantizePosXZ(Position.x[eid]!);
    s3.qy = quantizePosY(Position.y[eid]!);
    s3.qz = quantizePosXZ(Position.z[eid]!);
    s3.qYaw = quantizeYaw(Rotation.yaw[eid]!);
    s3.qPitch = 0;
    s3.qvx = 0;
    s3.qvy = 0;
    s3.qvz = 0;
    s3.qOri = 0;
    s3.stateFlags = 0;
    s3.health = Math.min(255, Health.current[eid]!);
    s3.archetype = ARCHETYPE.Target;
    s3.configId = 0;
    s3.team = 255;
    s3.name = "";
    currentStates.set(eid, s3);
  }

  // Pickups. Position and availability, and nothing else — they do not rotate,
  // they have no facing, and their bob and spin are a client-side view effect
  // derived from the clock rather than something worth a byte a tick.
  //
  // `health` is availability: 1 on the floor, 0 taken. A pickup that nobody has
  // touched quantises to exactly what it did last tick, so `computeChangeMask`
  // returns 0 and it costs nothing at all until someone takes it.
  for (let i = 0; i < room.pickups_.length; i++) {
    const eid = room.pickups_[i]!.eid;
    const s4 = takeState();
    s4.eid = eid;
    s4.qx = quantizePosXZ(Position.x[eid]!);
    s4.qy = quantizePosY(Position.y[eid]!);
    s4.qz = quantizePosXZ(Position.z[eid]!);
    s4.qYaw = 0;
    s4.qPitch = 0;
    s4.qvx = 0;
    s4.qvy = 0;
    s4.qvz = 0;
    s4.qOri = 0;
    s4.stateFlags = 0;
    s4.health = Math.min(255, Health.current[eid]!);
    s4.archetype = room.archetypeOf(eid);
    s4.configId = 0;
    s4.team = 255;
    s4.name = "";
    currentStates.set(eid, s4);
  }

  // Vaults and bodies. Position, facing, and one bit of "is there anything in
  // it" carried by `health`, exactly as a pickup carries availability.
  //
  // How MUCH is in one is deliberately not replicated: a player three floors
  // away is not entitled to know whether a vault is worth the walk, and the
  // whole shape of the map is built around making them go and find out.
  for (let i = 0; i < room.raid.containerEids.length; i++) {
    const eid = room.raid.containerEids[i]!;
    const s5 = takeState();
    s5.eid = eid;
    s5.qx = quantizePosXZ(Position.x[eid]!);
    s5.qy = quantizePosY(Position.y[eid]!);
    s5.qz = quantizePosXZ(Position.z[eid]!);
    s5.qYaw = quantizeYaw(Rotation.yaw[eid]!);
    s5.qPitch = 0;
    s5.qvx = 0;
    s5.qvy = 0;
    s5.qvz = 0;
    s5.qOri = 0;
    s5.stateFlags = 0;
    s5.health = Math.min(255, Health.current[eid]!);
    s5.archetype = room.archetypeOf(eid);
    s5.configId = 0;
    s5.team = 255;
    // The name is what the interact prompt says: a vault's name, or whose kit
    // this was. Sent once in the spawn descriptor and never again.
    s5.name = room.raid.containerOf(eid)?.name ?? "";
    currentStates.set(eid, s5);
  }

  // Physics props. Position and orientation only — they have no health, no
  // state flags and no name. A sleeping prop quantises to exactly what it
  // quantised to last tick, so `computeChangeMask` returns 0 and it costs
  // nothing at all until something hits it.
  for (let i = 0; i < room.propEids.length; i++) {
    const eid = room.propEids[i]!;
    const s = takeState();
    s.eid = eid;
    s.qx = quantizePosXZ(Position.x[eid]!);
    s.qy = quantizePosY(Position.y[eid]!);
    s.qz = quantizePosXZ(Position.z[eid]!);
    s.qYaw = 0;
    s.qPitch = 0;
    s.qvx = 0;
    s.qvy = 0;
    s.qvz = 0;
    s.qOri = quantizeQuat(
      Orientation.x[eid]!,
      Orientation.y[eid]!,
      Orientation.z[eid]!,
      Orientation.w[eid]!,
    );
    // Solidity is replicated, not inferred, because the client must collide
    // against exactly the same crates — see PROP_STATE in sim/constants.ts.
    s.stateFlags = room.isPropSolid(eid) ? PROP_STATE.Solid : 0;
    // Health, so a barrel can look damaged and so a destroyed one can stop
    // being drawn. A crate has none and quantises to a constant zero, which
    // costs nothing at all through the delta mask.
    s.health = Math.min(255, Health.current[eid] ?? 0);
    s.archetype = ARCHETYPE.Prop;
    // What KIND of prop. Previously always zero; a barrel and a crate are the
    // same body and differ only in what running out of health means.
    s.configId = PropKind.kind[eid] ?? 0;
    s.team = 0;
    s.name = "";
    currentStates.set(eid, s);
  }

  // Thrown devices: grenades in flight, mines on walls, seekers hunting.
  //
  // Replicated like props — a position and a full orientation, no health, no
  // name — with two differences that matter. `configId` names the throwable so
  // the client knows what to draw, and `stateFlags` carries `THROWABLE_STATE`,
  // which is the only way a client can know that a mine has ARMED. That is not
  // decoration: an armed mine projects a beam and an unarmed one is a lump on
  // the floor, and the difference is a server decision on a fuse nobody else
  // can see.
  for (let i = 0; i < room.throwableEids.length; i++) {
    const eid = room.throwableEids[i]!;
    const s = takeState();
    s.eid = eid;
    s.qx = quantizePosXZ(Position.x[eid]!);
    s.qy = quantizePosY(Position.y[eid]!);
    s.qz = quantizePosXZ(Position.z[eid]!);
    s.qYaw = 0;
    s.qPitch = 0;
    s.qvx = 0;
    s.qvy = 0;
    s.qvz = 0;
    s.qOri = quantizeQuat(
      Orientation.x[eid]!,
      Orientation.y[eid]!,
      Orientation.z[eid]!,
      Orientation.w[eid]!,
    );
    s.stateFlags = Throwable.flags[eid]!;
    s.health = 0;
    s.archetype = room.archetypeOf(eid);
    s.configId = Throwable.configId[eid]!;
    s.team = 255;
    s.name = "";
    currentStates.set(eid, s);
  }

  // 2. One packet per client.
  for (const client of room.clients.values()) {
    if (!client.authed) continue;

    const baseline = client.snapshotHistory.get(client.lastAckedServerTick) ?? emptyBaseline;
    const keyframe = baseline === emptyBaseline;

    const w = client.writer.reset();
    writeSnapshotHeader(w, {
      serverTick: tick,
      ackedClientTick: client.lastProcessedClientTick,
      baselineTick: keyframe ? 0 : client.lastAckedServerTick,
      flags: keyframe ? SNAP_FLAG.Keyframe : 0,
      inputBacklog: client.inputBacklog,
    });

    // Local player block — always full, never delta.
    const eid = client.eid;
    localBlock.qx = quantizePosXZ(Position.x[eid]!);
    localBlock.qy = quantizePosY(Position.y[eid]!);
    localBlock.qz = quantizePosXZ(Position.z[eid]!);
    localBlock.qvx = quantizeVel(Velocity.x[eid]!);
    localBlock.qvy = quantizeVel(Velocity.y[eid]!);
    localBlock.qvz = quantizeVel(Velocity.z[eid]!);
    localBlock.qYaw = quantizeYaw(Rotation.yaw[eid]!);
    localBlock.qPitch = quantizePitch(Rotation.pitch[eid]!);
    localBlock.health = Math.min(255, Health.current[eid]!);
    localBlock.stateFlags = MoveState.flags[eid]!;
    // The whole loadout, every tick. Both magazines, because a swap must not be
    // the thing that discovers they disagree; only the ACTIVE weapon's fire
    // credit and spray index, because nothing about a stowed one can advance.
    const active = Loadout.activeSlot[eid]!;
    const store = active === 0 ? WeaponSlot : WeaponSlotB;
    localBlock.activeSlot = active;
    localBlock.slotConfigIds[0] = WeaponSlot.configId[eid]!;
    localBlock.slotConfigIds[1] = WeaponSlotB.configId[eid]!;
    localBlock.slotAmmoMag[0] = WeaponSlot.ammoMag[eid]!;
    localBlock.slotAmmoMag[1] = WeaponSlotB.ammoMag[eid]!;
    localBlock.slotAmmoReserve[0] = WeaponSlot.ammoReserve[eid]!;
    localBlock.slotAmmoReserve[1] = WeaponSlotB.ammoReserve[eid]!;
    localBlock.raiseTicks = Loadout.raiseTicks[eid]!;
    localBlock.fireCreditQ8 = store.fireCreditQ8[eid]!;
    localBlock.shotIndex = store.shotIndex[eid]!;
    localBlock.shotSeq = store.shotSeq[eid]!;
    localBlock.weaponPhase =
      (store.burstRemaining[eid]! & WEAPON_PHASE.BurstMask) |
      (store.beamActive[eid]! !== 0 ? WEAPON_PHASE.BeamActive : 0);
    localBlock.charge = store.charge[eid]!;
    localBlock.devFlags = client.devFlags;
    localBlock.throwSelected = client.throwSelected;
    for (let i = 0; i < localBlock.throwCounts.length; i++) {
      localBlock.throwCounts[i] = client.throwCounts[i] ?? 0;
    }
    localBlock.cookTicks = client.cookTicks;
    localBlock.healthPacks = client.healthPacks;
    localBlock.healTicks = client.healTicks;
    localBlock.channelKind = client.channelKind;
    // The zone id for an extraction, the low byte of the container's id
    // otherwise. See the field's note in `protocol/messages.ts` for why one
    // byte is enough for something the client only uses to label a bar.
    localBlock.channelTarget =
      client.channelKind === CHANNEL.Extract ? client.channelZoneId : client.channelTargetEid & 0xff;
    localBlock.channelTicks = client.channelTicks;
    localBlock.cores = Math.min(255, client.cores);
    writeLocalBlock(w, localBlock);

    // The state this client will hold once it applies this packet — which is
    // what the next delta must be computed against, so we record it below.
    const view = new Map<number, EntitySnapshot>();
    for (const [otherEid, s] of currentStates) {
      if (otherEid === eid) continue;
      if (!inInterestSet(room, client, otherEid)) continue;
      view.set(otherEid, s);
    }

    // Removals: in the baseline, gone from the view. Covers both "left the
    // raid" and "left my interest set", which the client treats identically.
    const setRemoved = w.reserveU8();
    let removedCount = 0;
    if (!keyframe) {
      for (const otherEid of baseline.keys()) {
        if (!view.has(otherEid)) {
          w.u16(otherEid);
          removedCount++;
        }
      }
    }
    setRemoved(removedCount);

    const setCount = w.reserveU8();
    let count = 0;
    const recorded = new Map<number, EntitySnapshot>();
    for (const [otherEid, s] of view) {
      const prev = keyframe ? undefined : baseline.get(otherEid);
      let mask = computeChangeMask(prev, s);
      // A keyframe is self-contained: no baseline to fill the gaps from.
      if (keyframe) mask |= CHANGE.Spawn;
      if (mask !== 0) {
        writeEntityRecord(w, s, mask);
        count++;
      }
      recorded.set(otherEid, copyEntitySnapshot(s, createEntitySnapshot()));
    }
    setCount(count);

    // The server cannot know a packet was lost, so history is recorded whether
    // or not we then drop it. That is exactly the real case.
    client.recordSnapshot(tick, recorded);

    if (LOSS_RATE > 0 && lossRng.float() < LOSS_RATE) continue;

    const bytes = w.slice();
    client.send(bytes);
    client.packetsOut++;
    client.bytesOut += bytes.length;
  }
}
