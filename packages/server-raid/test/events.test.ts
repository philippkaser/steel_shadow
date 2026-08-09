/**
 * The reliable sequenced event channel.
 *
 * Over WebSocket this machinery is redundant — TCP already delivers everything
 * in order. It is here because `docs/architecture.md` §6 promises the WebRTC
 * swap happens without touching game code, and on an unreliable datagram
 * channel this is the only thing between a player and a kill that never
 * registered. So it is tested against loss, duplication and reordering NOW,
 * while the transport is still forgiving enough to hide the bugs.
 */

import { describe, expect, test } from "bun:test";
import {
  BinaryReader,
  BinaryWriter,
  EventId,
  HIT_FLAG,
  HITZONE,
  IMPACT_MATERIAL,
  MAX_PACKET_BYTES,
  MsgId,
  createDecodedEventBatch,
  readDamageTaken,
  readEventBatch,
  readHitConfirm,
  readImpact,
  readKill,
  readReload,
  readShotFired,
  seqNewerThan,
  writeDamageTaken,
  writeHitConfirm,
  writeImpact,
  writeKill,
  writeReload,
  writeShotFired,
} from "@steel/shared";
import { EventQueue } from "../src/net/events.ts";

function writer(): BinaryWriter {
  return new BinaryWriter(MAX_PACKET_BYTES);
}

describe("payload round trips", () => {
  test("SHOT_FIRED survives quantisation well enough to draw a tracer", () => {
    const w = writer();
    writeShotFired(w, {
      shooter: 42,
      weaponId: 1,
      shotIndex: 17,
      x: 12.5,
      y: 1.62,
      z: -8.25,
      dirX: 0,
      dirY: 0,
      dirZ: -1,
      subtick: 200,
    });
    const out = {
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
    readShotFired(new BinaryReader(w.slice()), out);
    expect(out.shooter).toBe(42);
    expect(out.shotIndex).toBe(17);
    expect(out.subtick).toBe(200);
    // 7.81 mm on XZ, 3.91 mm on Y.
    expect(out.x).toBeCloseTo(12.5, 2);
    expect(out.y).toBeCloseTo(1.62, 2);
    expect(out.z).toBeCloseTo(-8.25, 2);
    // Octahedral direction, ~0.005°.
    expect(out.dirZ).toBeCloseTo(-1, 4);
  });

  test("SHOT_FIRED is the 17-byte payload architecture §5.4 specifies", () => {
    const w = writer();
    writeShotFired(w, {
      shooter: 1,
      weaponId: 1,
      shotIndex: 1,
      x: 0,
      y: 0,
      z: 0,
      dirX: 0,
      dirY: 0,
      dirZ: -1,
      subtick: 0,
    });
    expect(w.length).toBe(17);
  });

  test("IMPACT round trips with its normal and material", () => {
    const w = writer();
    writeImpact(w, {
      x: -3.5,
      y: 2,
      z: 9,
      nx: 1,
      ny: 0,
      nz: 0,
      material: IMPACT_MATERIAL.Metal,
      flags: 0,
    });
    expect(w.length).toBe(12);
    const out = { x: 0, y: 0, z: 0, nx: 0, ny: 0, nz: 0, material: 0, flags: 0 };
    readImpact(new BinaryReader(w.slice()), out);
    expect(out.material).toBe(IMPACT_MATERIAL.Metal);
    expect(out.nx).toBeCloseTo(1, 4);
    expect(out.x).toBeCloseTo(-3.5, 2);
  });

  test("HIT_CONFIRM carries the zone and the flags the hitmarker reads", () => {
    const w = writer();
    writeHitConfirm(w, {
      victim: 9,
      damage: 71,
      zone: HITZONE.Head,
      flags: HIT_FLAG.Headshot | HIT_FLAG.Killed,
    });
    const out = { victim: 0, damage: 0, zone: 0, flags: 0 };
    readHitConfirm(new BinaryReader(w.slice()), out);
    expect(out).toEqual({
      victim: 9,
      damage: 71,
      zone: HITZONE.Head,
      flags: HIT_FLAG.Headshot | HIT_FLAG.Killed,
    });
  });

  test("HIT_CONFIRM clamps damage into its byte rather than wrapping", () => {
    // A 300-damage hit reading as 44 would be a very confusing bug report.
    const w = writer();
    writeHitConfirm(w, { victim: 1, damage: 300, zone: 0, flags: 0 });
    const out = { victim: 0, damage: 0, zone: 0, flags: 0 };
    readHitConfirm(new BinaryReader(w.slice()), out);
    expect(out.damage).toBe(255);
  });

  test("DAMAGE_TAKEN round trips the direction the HUD arrow points", () => {
    const w = writer();
    writeDamageTaken(w, { attacker: 3, damage: 12, dirYaw: 2.5 });
    const out = { attacker: 0, damage: 0, dirYaw: 0 };
    readDamageTaken(new BinaryReader(w.slice()), out);
    expect(out.attacker).toBe(3);
    expect(out.dirYaw).toBeCloseTo(2.5, 3);
  });

  test("DAMAGE_TAKEN wraps negative yaw rather than clamping it", () => {
    const w = writer();
    writeDamageTaken(w, { attacker: 3, damage: 12, dirYaw: -1 });
    const out = { attacker: 0, damage: 0, dirYaw: 0 };
    readDamageTaken(new BinaryReader(w.slice()), out);
    expect(out.dirYaw).toBeCloseTo(2 * Math.PI - 1, 3);
  });

  test("KILL and RELOAD round trip", () => {
    const w = writer();
    writeKill(w, { killer: 1, victim: 2, weaponId: 1, flags: HIT_FLAG.Headshot });
    const k = { killer: 0, victim: 0, weaponId: 0, flags: 0 };
    readKill(new BinaryReader(w.slice()), k);
    expect(k).toEqual({ killer: 1, victim: 2, weaponId: 1, flags: HIT_FLAG.Headshot });

    const w2 = writer();
    writeReload(w2, { entity: 5, phase: 1 });
    const r = { entity: 0, phase: 0 };
    readReload(new BinaryReader(w2.slice()), r);
    expect(r).toEqual({ entity: 5, phase: 1 });
  });
});

describe("sequence arithmetic", () => {
  test("handles the u16 wrap that happens every ~10 minutes of a busy raid", () => {
    expect(seqNewerThan(5, 3)).toBe(true);
    expect(seqNewerThan(3, 5)).toBe(false);
    // 1 is newer than 65534. A plain `<` gets this backwards, and it gets it
    // backwards exactly once per 65536 events rather than never.
    expect(seqNewerThan(1, 65534)).toBe(true);
    expect(seqNewerThan(65534, 1)).toBe(false);
  });

  test("a sequence is not newer than itself", () => {
    expect(seqNewerThan(7, 7)).toBe(false);
  });
});

/** Push a KILL with a distinguishable victim id. */
function pushKill(q: EventQueue, victim: number): void {
  const w = q.begin();
  writeKill(w, { killer: 1, victim, weaponId: 1, flags: 0 });
  q.commit(EventId.KILL);
}

/** Decode a batch and return the victim ids it carried, with their seqs. */
function drain(bytes: Uint8Array): { seq: number; victim: number }[] {
  const r = new BinaryReader(bytes);
  expect(r.u8()).toBe(MsgId.S_EVENT_BATCH);
  const batch = createDecodedEventBatch();
  readEventBatch(r, batch);
  const out: { seq: number; victim: number }[] = [];
  const k = { killer: 0, victim: 0, weaponId: 0, flags: 0 };
  for (const e of batch.events) {
    const rr = new BinaryReader(bytes);
    rr.skip(e.offset);
    readKill(rr, k);
    out.push({ seq: e.seq, victim: k.victim });
  }
  return out;
}

describe("EventQueue", () => {
  test("sends queued events once, in order", () => {
    const q = new EventQueue();
    pushKill(q, 10);
    pushKill(q, 11);
    pushKill(q, 12);

    const w = writer();
    expect(q.writeBatch(w, 100)).toBe(true);
    const got = drain(w.slice());
    expect(got.map((g) => g.victim)).toEqual([10, 11, 12]);
    expect(got.map((g) => g.seq)).toEqual([0, 1, 2]);
  });

  test("does not resend immediately — that would be pure duplication", () => {
    // Resending everything unacked at 30 Hz is ~16 KB/s against a 30 KB/s
    // budget once eight people are firing. See the header of net/events.ts.
    const q = new EventQueue();
    pushKill(q, 10);
    expect(q.writeBatch(writer(), 100)).toBe(true);
    expect(q.writeBatch(writer(), 101)).toBe(false);
    expect(q.writeBatch(writer(), 103)).toBe(false);
  });

  test("resends after the timeout when no ack arrives", () => {
    const q = new EventQueue();
    pushKill(q, 10);
    q.writeBatch(writer(), 100);
    const w = writer();
    // 6 ticks is 200 ms — above any reasonable RTT, below noticing.
    expect(q.writeBatch(w, 106)).toBe(true);
    expect(drain(w.slice()).map((g) => g.victim)).toEqual([10]);
  });

  test("an ack retires the event and stops the resend", () => {
    const q = new EventQueue();
    pushKill(q, 10);
    q.writeBatch(writer(), 100);
    expect(q.pendingCount).toBe(1);
    q.ack(0);
    expect(q.pendingCount).toBe(0);
    expect(q.writeBatch(writer(), 106)).toBe(false);
  });

  test("an ack retires everything up to it, not just the one", () => {
    const q = new EventQueue();
    pushKill(q, 10);
    pushKill(q, 11);
    pushKill(q, 12);
    q.writeBatch(writer(), 100);
    q.ack(1);
    expect(q.pendingCount).toBe(1);
  });

  test("a stale ack does not un-retire anything", () => {
    // Out-of-order acks are normal on an unreliable channel.
    const q = new EventQueue();
    pushKill(q, 10);
    pushKill(q, 11);
    q.writeBatch(writer(), 100);
    q.ack(1);
    q.ack(0);
    expect(q.pendingCount).toBe(0);
  });

  test("a batch stays contiguous rather than leaving a hole", () => {
    // The batch header carries only the FIRST sequence; the client numbers the
    // rest by position. Skipping one mid-batch would misnumber every event
    // after it, which is worse than sending them a tick later.
    const q = new EventQueue();
    pushKill(q, 10);
    q.writeBatch(writer(), 100); // seq 0 sent
    pushKill(q, 11); // seq 1, never sent

    const w = writer();
    expect(q.writeBatch(w, 101)).toBe(true);
    const got = drain(w.slice());
    // seq 0 is not due for resend yet, so the batch starts at 1.
    expect(got.map((g) => g.seq)).toEqual([1]);
    expect(got.map((g) => g.victim)).toEqual([11]);
  });

  test("survives a client that never acks, without unbounded memory", () => {
    const q = new EventQueue();
    for (let i = 0; i < 1000; i++) pushKill(q, i);
    expect(q.pendingCount).toBeLessThanOrEqual(256);
    expect(q.dropped).toBeGreaterThan(0);
  });

  test("reset clears everything, as a reconnect must", () => {
    const q = new EventQueue();
    pushKill(q, 10);
    q.reset();
    expect(q.pendingCount).toBe(0);
    expect(q.writeBatch(writer(), 100)).toBe(false);
  });

  test("rejects a payload that would overflow its slot", () => {
    const q = new EventQueue();
    const w = q.begin();
    for (let i = 0; i < 40; i++) w.u8(1);
    expect(() => q.commit(EventId.KILL)).toThrow();
  });

  test("an unknown event type is skipped by its length, not fatal", () => {
    // What lets a server add an event before every stale tab has reloaded.
    const w = writer();
    w.u8(MsgId.S_EVENT_BATCH).u32(50).u16(0).u8(2);
    w.u8(0xfe).u8(3).u8(1).u8(2).u8(3); // unknown type, 3 bytes
    const kw = writer();
    writeKill(kw, { killer: 1, victim: 77, weaponId: 1, flags: 0 });
    const payload = kw.slice();
    w.u8(EventId.KILL).u8(payload.length).raw(payload);

    const bytes = w.slice();
    const r = new BinaryReader(bytes);
    r.u8();
    const batch = createDecodedEventBatch();
    readEventBatch(r, batch);
    expect(batch.events.length).toBe(2);
    expect(batch.events[0]!.type).toBe(0xfe);
    expect(batch.events[1]!.type).toBe(EventId.KILL);

    const rr = new BinaryReader(bytes);
    rr.skip(batch.events[1]!.offset);
    const k = { killer: 0, victim: 0, weaponId: 0, flags: 0 };
    readKill(rr, k);
    expect(k.victim).toBe(77);
  });
});
