import { describe, expect, test } from "bun:test";
import { BinaryReader } from "../src/protocol/reader.ts";
import { BinaryWriter } from "../src/protocol/writer.ts";
import {
  CHANGE,
  LOCAL_BLOCK_BYTES,
  MAX_PACKET_BYTES,
  MsgId,
  PROTO_VERSION,
  SNAPSHOT_HEADER_BYTES,
  SNAP_FLAG,
  WIRE_COMMAND_BYTES,
  applySnapshot,
  computeChangeMask,
  createDecodedSnapshot,
  createEntitySnapshot,
  createLocalBlock,
  entityRecordBytes,
  readHello,
  readInput,
  readSnapshot,
  readWelcome,
  writeEntityRecord,
  writeHello,
  writeInput,
  writeLocalBlock,
  writeSnapshotHeader,
  writeWelcome,
  WELCOME_FLAG,
  type EntitySnapshot,
  type InputPacket,
} from "../src/protocol/messages.ts";

function writer(): BinaryWriter {
  return new BinaryWriter(MAX_PACKET_BYTES);
}

describe("message id space", () => {
  test("client ids are 0x01–0x7F and server ids are 0x80–0xFF", () => {
    // The whole point is that a misrouted packet is detectable in one compare.
    for (const [name, id] of Object.entries(MsgId)) {
      if (name.startsWith("C_")) expect(id).toBeGreaterThanOrEqual(0x01);
      if (name.startsWith("C_")) expect(id).toBeLessThan(0x80);
      if (name.startsWith("S_")) expect(id).toBeGreaterThanOrEqual(0x80);
      if (name.startsWith("S_")) expect(id).toBeLessThanOrEqual(0xff);
    }
  });

  test("no two messages share an id", () => {
    const ids = Object.values(MsgId);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("C_HELLO / S_WELCOME", () => {
  test("round trips", () => {
    const w = writer();
    writeHello(w, { protoVersion: PROTO_VERSION, token: "op-4711" });
    const r = new BinaryReader(w.slice());
    expect(r.u8()).toBe(MsgId.C_HELLO);
    const hello = readHello(r);
    expect(hello.protoVersion).toBe(PROTO_VERSION);
    expect(hello.token).toBe("op-4711");
  });

  test("welcome round trips", () => {
    const w = writer();
    writeWelcome(w, {
      protoVersion: PROTO_VERSION,
      yourEntityId: 42,
      serverTick: 1234,
      mapId: 1,
      raidEndTick: 21600,
      weaponSeed: 0xdeadbeef,
      flags: WELCOME_FLAG.Dev,
    });
    const r = new BinaryReader(w.slice());
    expect(r.u8()).toBe(MsgId.S_WELCOME);
    const m = readWelcome(r);
    expect(m.yourEntityId).toBe(42);
    expect(m.serverTick).toBe(1234);
    expect(m.raidEndTick).toBe(21600);
    expect(m.weaponSeed).toBe(0xdeadbeef);
    expect(m.mapId).toBe(1);
    expect(m.flags).toBe(WELCOME_FLAG.Dev);
  });

  test("a plain server advertises no capabilities at all", () => {
    // The zero case matters more than the set one: it is what a deployed server
    // sends, and it is what keeps the client's dev overlays off screen.
    const w = writer();
    writeWelcome(w, {
      protoVersion: PROTO_VERSION,
      yourEntityId: 1,
      serverTick: 0,
      mapId: 1,
      raidEndTick: 21600,
      weaponSeed: 0,
      flags: 0,
    });
    const r = new BinaryReader(w.slice());
    r.u8();
    expect(readWelcome(r).flags).toBe(0);
  });
});

describe("C_INPUT", () => {
  test("is 41 bytes with the documented redundancy, and round trips", () => {
    const packet: InputPacket = {
      clientTick: 900,
      lastServerTick: 880,
      commands: [
        { buttons: 0b1, qMoveX: -127, qMoveY: 127, qYaw: 65535, qPitch: -32767, subtick: 0 },
        { buttons: 0b1000, qMoveX: 0, qMoveY: 90, qYaw: 1000, qPitch: 500, subtick: 128 },
        { buttons: 0, qMoveX: 64, qMoveY: -64, qYaw: 32768, qPitch: 0, subtick: 255 },
      ],
    };
    const w = writer();
    writeInput(w, packet);
    // architecture.md §5.2 sized this at 8-byte header + 3 × 8-byte commands.
    // M1 added the sub-tick fire stamp (9 B), and throwables widened the button
    // field from u16 to u32 because bits 14 and 15 were the last two free ones
    // (11 B). 41 B at 30 Hz is 1.2 KB/s upstream — still an order of magnitude
    // under the upstream budget, and the alternative was shipping a field with
    // no room in it and paying the bump for the next thing instead.
    expect(w.length).toBe(8 + 3 * WIRE_COMMAND_BYTES);
    expect(w.length).toBe(41);

    const r = new BinaryReader(w.slice());
    expect(r.u8()).toBe(MsgId.C_INPUT);
    const out: InputPacket = { clientTick: 0, lastServerTick: 0, commands: [] };
    readInput(r, out);
    expect(out.clientTick).toBe(900);
    expect(out.lastServerTick).toBe(880);
    expect(out.commands).toEqual(packet.commands);
  });

  // The sub-tick byte took uplink from 0.94 KB/s to 1.03 KB/s. Worth stating
  // rather than moving the assertion quietly: it is 3 bytes per packet for
  // removing a 33 ms quantisation from every duel, and uplink was never the
  // constrained direction — the 30 KB/s budget is downstream.
  test("35 B at 30Hz stays trivial upstream", () => {
    expect((35 * 30) / 1024).toBeLessThan(2);
  });
});

describe("S_SNAPSHOT", () => {
  function entity(eid: number, over: Partial<EntitySnapshot> = {}): EntitySnapshot {
    return Object.assign(createEntitySnapshot(eid), {
      qx: 1000,
      qy: 2000,
      qz: 3000,
      qYaw: 400,
      qPitch: -200,
      stateFlags: 1,
      health: 100,
      archetype: 1,
      configId: 0,
      team: 1,
      name: "op-1",
      ...over,
    });
  }

  test("the header and local block are the documented sizes", () => {
    const w = writer();
    writeSnapshotHeader(w, {
      serverTick: 10,
      ackedClientTick: 9,
      baselineTick: 0,
      flags: SNAP_FLAG.Keyframe,
      inputBacklog: 2,
    });
    expect(w.length).toBe(SNAPSHOT_HEADER_BYTES);
    expect(SNAPSHOT_HEADER_BYTES).toBe(13);

    const before = w.length;
    writeLocalBlock(w, createLocalBlock());
    expect(w.length - before).toBe(LOCAL_BLOCK_BYTES);
    // 30 through v7; 32 from v8, which added `healthPacks` and `healTicks`; 43
    // from v9, which replaced one weapon with a LOADOUT — both slots' config id
    // and ammo, the active slot, the raise timer, and the burst and charge that
    // the new fire modes carry.
    //
    // The literal is the point of the test — it makes growing the block a
    // deliberate act with a version bump attached rather than a side effect of
    // adding a field, because the block goes out once per snapshot per client.
    // Eleven bytes is 330 B/s per client, against a 30 KB/s budget; the price
    // is in `bun run check:protocol` and it is paid knowingly.
    // 43 → 49: the throwable belt (a selected slot, four counts) and the cook
    // timer. Six bytes is 180 B/s per client against 30 KB/s, and the belt has
    // to be here rather than in an event because a count repaired only by an
    // event is a count that is wrong forever when one is missed.
    // 49 → 54: M3's channel (kind, target, a u16 of progress) and the core
    // count. All four are server-owned — extraction, cracking and looting each
    // depend on something the command stream does not imply — so there is no
    // predicted copy to reconcile and the block is the only place they can go.
    expect(LOCAL_BLOCK_BYTES).toBe(54);
  });

  test("entityRecordBytes agrees with what writeEntityRecord actually writes", () => {
    const masks = [
      CHANGE.Position,
      CHANGE.Position | CHANGE.Rotation,
      CHANGE.Position | CHANGE.Rotation | CHANGE.StateFlags,
      CHANGE.Position | CHANGE.Rotation | CHANGE.Velocity | CHANGE.StateFlags | CHANGE.Health,
    ];
    for (const mask of masks) {
      const w = writer();
      writeEntityRecord(w, entity(7), mask);
      expect(w.length).toBe(entityRecordBytes(mask));
    }
    // Spawn carries a length-prefixed name.
    const w = writer();
    const e = entity(7, { name: "abcd" });
    writeEntityRecord(w, e, CHANGE.Spawn);
    expect(w.length).toBe(entityRecordBytes(CHANGE.Spawn, 4));
  });

  test("a moving entity costs the 14 B the bandwidth budget assumes", () => {
    // If this changes, docs/architecture.md §5.3 is now wrong and so is the
    // 30 KB/s headroom that the drone count is sized against.
    expect(entityRecordBytes(CHANGE.Position | CHANGE.Rotation | CHANGE.StateFlags)).toBe(14);
  });

  test("keyframe round trips to identical absolute state", () => {
    const w = writer();
    writeSnapshotHeader(w, { serverTick: 100, ackedClientTick: 90, baselineTick: 0, flags: SNAP_FLAG.Keyframe, inputBacklog: 1 });
    writeLocalBlock(w, createLocalBlock());
    const setRemoved = w.reserveU8();
    setRemoved(0);
    const setCount = w.reserveU8();
    const full =
      CHANGE.Position | CHANGE.Rotation | CHANGE.Velocity | CHANGE.StateFlags | CHANGE.Health | CHANGE.Spawn;
    const a = entity(11, { name: "alpha" });
    const b = entity(12, { qx: 5000, name: "bravo", team: 0 });
    writeEntityRecord(w, a, full);
    writeEntityRecord(w, b, full);
    setCount(2);

    const r = new BinaryReader(w.slice());
    expect(r.u8()).toBe(MsgId.S_SNAPSHOT);
    const decoded = readSnapshot(r, createDecodedSnapshot());
    const absolute = applySnapshot(new Map(), decoded, new Map());

    expect(absolute.size).toBe(2);
    expect(absolute.get(11)).toEqual(a);
    expect(absolute.get(12)).toEqual(b);
  });

  test("a delta only carries what changed, and folds back to the full state", () => {
    const baseline = new Map<number, EntitySnapshot>([
      [11, entity(11, { name: "alpha" })],
      [12, entity(12, { name: "bravo" })],
    ]);

    // 11 moved; 12 is unchanged and must cost nothing at all.
    const next11 = entity(11, { qx: 1400, name: "alpha" });
    const next12 = entity(12, { name: "bravo" });

    const mask11 = computeChangeMask(baseline.get(11), next11);
    const mask12 = computeChangeMask(baseline.get(12), next12);
    expect(mask11).toBe(CHANGE.Position);
    expect(mask12).toBe(0);

    const w = writer();
    writeSnapshotHeader(w, { serverTick: 101, ackedClientTick: 91, baselineTick: 100, flags: 0, inputBacklog: 1 });
    writeLocalBlock(w, createLocalBlock());
    w.reserveU8()(0);
    w.reserveU8()(1);
    writeEntityRecord(w, next11, mask11);

    const r = new BinaryReader(w.slice());
    r.u8();
    const decoded = readSnapshot(r, createDecodedSnapshot());
    const absolute = applySnapshot(baseline, decoded, new Map());

    expect(absolute.get(11)!.qx).toBe(1400);
    // The unchanged entity survives the delta with its spawn data intact.
    expect(absolute.get(12)).toEqual(baseline.get(12)!);
    // And the delta really was small.
    expect(w.length).toBe(SNAPSHOT_HEADER_BYTES + LOCAL_BLOCK_BYTES + 2 + entityRecordBytes(CHANGE.Position));
  });

  test("removals drop entities from the delta result", () => {
    const baseline = new Map<number, EntitySnapshot>([
      [11, entity(11)],
      [12, entity(12)],
    ]);
    const w = writer();
    writeSnapshotHeader(w, { serverTick: 102, ackedClientTick: 92, baselineTick: 101, flags: 0, inputBacklog: 1 });
    writeLocalBlock(w, createLocalBlock());
    const setRemoved = w.reserveU8();
    w.u16(12);
    setRemoved(1);
    w.reserveU8()(0);

    const r = new BinaryReader(w.slice());
    r.u8();
    const decoded = readSnapshot(r, createDecodedSnapshot());
    const absolute = applySnapshot(baseline, decoded, new Map());
    expect(absolute.has(11)).toBe(true);
    expect(absolute.has(12)).toBe(false);
  });

  test("computeChangeMask reports everything for an entity with no baseline", () => {
    const mask = computeChangeMask(undefined, entity(9));
    expect(mask & CHANGE.Spawn).toBe(CHANGE.Spawn);
    expect(mask & CHANGE.Position).toBe(CHANGE.Position);
    expect(mask & CHANGE.Health).toBe(CHANGE.Health);
  });
});
