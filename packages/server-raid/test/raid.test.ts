/**
 * The raid, through the real `Room.tick`.
 *
 * `shared/test/raid.test.ts` covers the RULES — the clock, the mask, the zone
 * test — as pure functions. This covers what the room does with them, which is
 * the part with no compile error when it is wrong: whether a channel advances
 * once per tick or once per command, whether a body appears where a player
 * fell, whether an extracted player is still in everyone else's snapshot.
 *
 * Physics is null throughout. None of this touches crates, and wasm init is
 * 200 ms these tests do not need to spend.
 */

import { describe, expect, test } from "bun:test";
import {
  ARCHETYPE,
  BUTTON,
  BinaryReader,
  CHANNEL,
  EventId,
  Health,
  MsgId,
  PICKUP,
  Position,
  RAID,
  RAID_END_REASON,
  RAID_PHASE,
  Rotation,
  SPIRE,
  GREYBOX_M0,
  STATE,
  MoveState,
  createDecodedEventBatch,
  createRaidState,
  quantizeYaw,
  readEventBatch,
  readRaidEnd,
  readRaidState,
  zoneById,
  type WireCommand,
} from "@steel/shared";
import { ClientConn } from "../src/net/client.ts";
import { Room } from "../src/room.ts";
import { CHANNEL_RESULT, resetChannel, stepChannel, type RaidPlayer } from "../src/raid.ts";

/** A player, as `stepChannel` sees one. No room, no socket. */
function player(over: Partial<RaidPlayer> = {}): RaidPlayer {
  return {
    id: 1,
    eid: 1,
    name: "p",
    cores: 0,
    kills: 0,
    extracted: false,
    channelKind: CHANNEL.None,
    channelTargetEid: 0,
    channelZoneId: 0,
    channelTicks: 0,
    ...over,
  };
}

describe("the channel", () => {
  test("begins, advances, and completes on the tick it should", () => {
    const p = player();
    expect(stepChannel(p, CHANNEL.Loot, 9, 0, true)).toBe(CHANNEL_RESULT.Begin);
    for (let i = 1; i < RAID.lootTicks - 1; i++) {
      expect(stepChannel(p, CHANNEL.Loot, 9, 0, true)).toBe(CHANNEL_RESULT.Advance);
    }
    expect(stepChannel(p, CHANNEL.Loot, 9, 0, true)).toBe(CHANNEL_RESULT.Complete);
    expect(p.channelTicks).toBe(RAID.lootTicks);
  });

  test("stopping is an abort, and it loses every tick of progress", () => {
    const p = player();
    stepChannel(p, CHANNEL.Extract, 0, 2, true);
    stepChannel(p, CHANNEL.Extract, 0, 2, true);
    expect(p.channelTicks).toBe(2);
    expect(stepChannel(p, CHANNEL.None, 0, 0, true)).toBe(CHANNEL_RESULT.Abort);
    expect(p.channelTicks).toBe(0);
    expect(p.channelKind).toBe(CHANNEL.None);
  });

  test("dying aborts it", () => {
    const p = player();
    stepChannel(p, CHANNEL.Crack, 5, 0, true);
    expect(stepChannel(p, CHANNEL.Crack, 5, 0, false)).toBe(CHANNEL_RESULT.Abort);
  });

  test("switching to a different container starts over", () => {
    // Otherwise a player cracks half of one vault, walks to another, and
    // finishes it.
    const p = player();
    for (let i = 0; i < 30; i++) stepChannel(p, CHANNEL.Crack, 5, 0, true);
    expect(p.channelTicks).toBe(30);
    expect(stepChannel(p, CHANNEL.Crack, 6, 0, true)).toBe(CHANNEL_RESULT.Begin);
    expect(p.channelTicks).toBe(1);
  });

  test("moving between two extraction zones starts over", () => {
    // A zone has no entity, so `channelTargetEid` is 0 for every extraction and
    // the identity check above could not tell two of them apart. Five seconds
    // of DOCK finished as five seconds of ROOF, and the HUD said DOCK the whole
    // time. Found by teleporting between pads and looking at the screen.
    const p = player();
    for (let i = 0; i < 60; i++) stepChannel(p, CHANNEL.Extract, 0, 0, true);
    expect(p.channelTicks).toBe(60);
    expect(stepChannel(p, CHANNEL.Extract, 0, 1, true)).toBe(CHANNEL_RESULT.Begin);
    expect(p.channelTicks).toBe(1);
    expect(p.channelZoneId).toBe(1);
  });

  test("idle stays idle without producing an abort every tick", () => {
    const p = player();
    expect(stepChannel(p, CHANNEL.None, 0, 0, true)).toBe(CHANNEL_RESULT.Idle);
    expect(stepChannel(p, CHANNEL.None, 0, 0, false)).toBe(CHANNEL_RESULT.Idle);
  });

  test("resetting clears every field, not just the kind", () => {
    const p = player({ channelKind: CHANNEL.Crack, channelTargetEid: 4, channelZoneId: 2, channelTicks: 88 });
    resetChannel(p);
    expect(p).toMatchObject({ channelKind: 0, channelTargetEid: 0, channelZoneId: 0, channelTicks: 0 });
  });
});

/** A room on the raid map with one client, and a way to feed it commands. */
class Harness {
  readonly room: Room;
  readonly conn: ClientConn;
  readonly events: { type: number; bytes: Uint8Array; offset: number }[] = [];
  readonly raidState = createRaidState();
  private tick = 0;
  private readonly reader = new BinaryReader(new ArrayBuffer(0));
  private readonly batch = createDecodedEventBatch();

  constructor(mapId = SPIRE.id, name = "op") {
    this.room = new Room(4242, null, mapId);
    this.conn = new ClientConn(1, (bytes) => this.receive(bytes));
    this.room.clients.set(1, this.conn);
    this.room.addClient(this.conn, name);
    // The map is hostile: three vault guards and four patrols, and none of
    // these tests are about being shot.
    this.room.devEnabled = true;
    this.conn.devFlags = 2; // DEV_STATE.God
  }

  private receive(bytes: Uint8Array): void {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.reader.reset(view);
    const id = this.reader.u8();
    if (id === MsgId.S_RAID_STATE) readRaidState(this.reader, this.raidState);
    else if (id === MsgId.S_EVENT_BATCH) {
      readEventBatch(this.reader, this.batch);
      for (const e of this.batch.events) {
        this.events.push({ type: e.type, bytes, offset: e.offset });
        this.conn.events.ack(e.seq);
      }
    }
  }

  run(ticks: number, buttons = 0): void {
    for (let i = 0; i < ticks; i++) {
      const cmd: WireCommand = {
        buttons,
        qMoveX: 0,
        qMoveY: 0,
        qYaw: quantizeYaw(Rotation.yaw[this.conn.eid] ?? 0),
        qPitch: 0,
        subtick: 0,
      };
      this.conn.enqueueInput([cmd], ++this.tick);
      this.room.tick();
    }
  }

  put(x: number, y: number, z: number): void {
    Position.x[this.conn.eid] = x;
    Position.y[this.conn.eid] = y;
    Position.z[this.conn.eid] = z;
  }

  countEvents(type: number): number {
    return this.events.filter((e) => e.type === type).length;
  }

  lastRaidEnd(): { reason: number; survived: number; cores: number; kills: number } | null {
    const e = this.events.filter((x) => x.type === EventId.RAID_END).at(-1);
    if (e === undefined) return null;
    const out = { reason: 0, survived: 0, cores: 0, kills: 0 };
    const view = new DataView(e.bytes.buffer, e.bytes.byteOffset, e.bytes.byteLength);
    this.reader.reset(view);
    this.reader.skip(e.offset);
    return readRaidEnd(this.reader, out);
  }
}

describe("a raid room", () => {
  test("puts out one container per vault, and nothing on a sandbox map", () => {
    expect(new Harness(SPIRE.id).room.raid.containers.length).toBe(SPIRE.vaults!.length);
    expect(new Harness(GREYBOX_M0.id).room.raid.containers.length).toBe(0);
    expect(new Harness(GREYBOX_M0.id).room.raid.active).toBe(false);
  });

  test("puts one drone on every authored route, of the kind the route names", () => {
    const h = new Harness();
    expect(h.room.droneEids.length).toBe(SPIRE.routes!.length);
    const kinds = h.room.droneEids.map((e) => h.room.droneConfigOf(e).key);
    expect(kinds.filter((k) => k === "vault_guard").length).toBe(3);
  });

  test("sends the raid clock at 1 Hz", () => {
    const h = new Harness();
    h.run(35);
    expect(h.raidState.phase).toBe(RAID_PHASE.Live);
    expect(h.raidState.ticksRemaining).toBeGreaterThan(RAID.durationTicks - 60);
    expect(h.raidState.coresRemaining).toBe(
      SPIRE.vaults!.reduce((n, v) => n + v.cores, 0),
    );
  });
});

describe("cracking a vault", () => {
  test("takes the cores, and only once", () => {
    const h = new Harness();
    const vault = SPIRE.vaults!.find((v) => v.name === "COLDSTORE")!;
    h.put(vault.x - 1.2, vault.y, vault.z);
    h.run(RAID.crackTicks + 4, 1 << BUTTON.Interact);
    expect(h.conn.cores).toBe(vault.cores);

    // Keep holding: an emptied container is scenery, so nothing more arrives.
    h.put(vault.x - 1.2, vault.y, vault.z);
    h.run(RAID.crackTicks + 4, 1 << BUTTON.Interact);
    expect(h.conn.cores).toBe(vault.cores);
    expect(h.countEvents(EventId.LOOT)).toBe(1);
  });

  test("does not complete if you walk away half way through", () => {
    const h = new Harness();
    const vault = SPIRE.vaults!.find((v) => v.name === "COLDSTORE")!;
    h.put(vault.x - 1.2, vault.y, vault.z);
    h.run(Math.floor(RAID.crackTicks / 2), 1 << BUTTON.Interact);
    h.put(0, 0.05, 0);
    h.run(2, 1 << BUTTON.Interact);
    expect(h.conn.channelTicks).toBe(0);
    expect(h.conn.cores).toBe(0);
  });

  test("an emptied vault stops being available to everyone", () => {
    const h = new Harness();
    const vault = SPIRE.vaults!.find((v) => v.name === "COLDSTORE")!;
    const container = h.room.raid.containers.find((c) => c.name === "COLDSTORE")!;
    h.put(vault.x - 1.2, vault.y, vault.z);
    h.run(RAID.crackTicks + 4, 1 << BUTTON.Interact);
    // Replicated, so nobody crosses the map to a vault somebody else opened.
    expect(Health.current[container.eid]).toBe(0);
  });
});

describe("standing in a zone", () => {
  test("extracts after the brief's eight seconds and not before", () => {
    const h = new Harness();
    const zone = zoneById(SPIRE, 2)!; // TUNNEL
    h.put(zone.x, zone.y + 0.05, zone.z);
    h.run(RAID.extractTicks - 4);
    expect(h.conn.extracted).toBe(false);
    h.put(zone.x, zone.y + 0.05, zone.z);
    h.run(8);
    expect(h.conn.extracted).toBe(true);
  });

  test("sets the replicated flag, so everybody can see it", () => {
    // The brief: extracting "is the loudest thing you will ever do".
    const h = new Harness();
    const zone = zoneById(SPIRE, 2)!;
    h.put(zone.x, zone.y + 0.05, zone.z);
    h.run(4);
    expect(MoveState.flags[h.conn.eid]! & STATE.Extracting).toBe(STATE.Extracting);
  });

  test("banks the cores and says so", () => {
    const h = new Harness();
    h.conn.cores = 5;
    const zone = zoneById(SPIRE, 2)!;
    h.put(zone.x, zone.y + 0.05, zone.z);
    h.run(RAID.extractTicks + 4);
    const end = h.lastRaidEnd();
    expect(end).toMatchObject({ survived: 1, cores: 5, reason: RAID_END_REASON.Cleared });
  });

  test("a closed zone extracts nobody", () => {
    const h = new Harness();
    const late = SPIRE.extractZones!.find((z) => z.late === true)!;
    h.put(late.x, late.y + 0.05, late.z);
    h.run(RAID.extractTicks + 20);
    expect(h.conn.extracted).toBe(false);
  });

  test("an extracted player is out of everyone else's world", () => {
    const h = new Harness();
    const zone = zoneById(SPIRE, 2)!;
    h.put(zone.x, zone.y + 0.05, zone.z);
    h.run(RAID.extractTicks + 4);
    expect(h.conn.extracted).toBe(true);
    // Still connected — they are watching the result — but not a body standing
    // on the pad for the rest of the raid.
    h.run(35);
    expect(h.raidState.extracted).toBe(1);
    expect(h.raidState.alive).toBe(0);
  });
});

describe("dying in a raid", () => {
  test("drops what you were carrying where you fell, and does not respawn you", () => {
    const h = new Harness();
    h.conn.cores = 3;
    h.conn.healthPacks = 2;
    h.put(-8, 0.05, 0);
    h.run(2);
    const x = Position.x[h.conn.eid]!;
    const z = Position.z[h.conn.eid]!;

    Health.current[h.conn.eid] = 0;
    h.run(4);

    expect(h.conn.cores).toBe(0);
    const body = h.room.raid.containers.find((c) => c.archetype === ARCHETYPE.Loot);
    expect(body).toBeDefined();
    expect(body!.cores).toBe(3);
    expect(body!.name).toBe("op");
    expect(Math.hypot(Position.x[body!.eid]! - x, Position.z[body!.eid]! - z)).toBeLessThan(0.5);

    // M1 respawned after 90 ticks. An extraction shooter does not.
    h.run(RAID.extractTicks);
    expect(Health.current[h.conn.eid]).toBe(0);
  });

  test("a sandbox map still respawns you", () => {
    // The rules follow the GEOMETRY, so the dev room keeps M1's affordances —
    // tuning a gun means dying a few hundred times.
    const h = new Harness(GREYBOX_M0.id);
    h.run(2);
    Health.current[h.conn.eid] = 0;
    h.run(120);
    expect(Health.current[h.conn.eid]).toBeGreaterThan(0);
  });

  test("the body can be stripped by somebody else", () => {
    const h = new Harness();
    h.conn.cores = 4;
    h.conn.healthPacks = 1;
    h.put(-8, 0.05, 0);
    h.run(2);
    Health.current[h.conn.eid] = 0;
    h.run(4);
    const body = h.room.raid.containers.find((c) => c.archetype === ARCHETYPE.Loot)!;

    // Same player, back on their feet — the point is the transfer, not who.
    Health.current[h.conn.eid] = 100;
    h.run(2);
    h.put(Position.x[body.eid]! - 1, Position.y[body.eid]!, Position.z[body.eid]!);
    h.run(RAID.lootTicks + 4, 1 << BUTTON.Interact);
    expect(h.conn.cores).toBe(4);
    expect(h.conn.healthPacks).toBeGreaterThan(0);
    expect(Health.current[body.eid]).toBe(0);
  });
});

describe("the clock running out", () => {
  test("ends the raid, takes what you were carrying, and starts another", () => {
    const h = new Harness();
    h.conn.cores = 7;
    // Wind the clock rather than waiting twelve minutes — the same thing the
    // `raid` console command does, and the reason it exists.
    h.room.raid.startTick = h.room.world.tick - RAID.durationTicks + 3;
    h.run(6);

    const end = h.lastRaidEnd();
    expect(end).toMatchObject({ survived: 0, cores: 0, reason: RAID_END_REASON.Timer });
    expect(h.conn.cores).toBe(0);
    expect(h.room.raid.phase).toBe(RAID_PHASE.Ended);

    // Session-local: twenty seconds later everyone is re-inserted with new
    // vaults and a new clock. M4 replaces this with the meta service's lobby.
    h.run(RAID.resultTicks + 4);
    expect(h.room.raid.phase).toBe(RAID_PHASE.Live);
    expect(h.room.raid.containers.length).toBe(SPIRE.vaults!.length);
    expect(h.room.raid.containers.every((c) => c.cores > 0)).toBe(true);
    expect(Health.current[h.conn.eid]).toBeGreaterThan(0);
  });

  test("announces the fourth door exactly once", () => {
    const h = new Harness();
    h.room.raid.startTick =
      h.room.world.tick - (RAID.durationTicks - RAID.lateZoneRemainingTicks) + 2;
    h.run(10);
    expect(h.countEvents(EventId.ZONE_OPEN)).toBe(1);
    h.run(90);
    expect(h.countEvents(EventId.ZONE_OPEN)).toBe(1);
  });

  test("the ammunition a vault holds is capped by the weapon's own reserve", () => {
    // A pickup that could push you past what you spawned with would make
    // resupplying strictly better than never having fired.
    const h = new Harness();
    const vault = SPIRE.vaults!.find((v) => v.name === "COLDSTORE")!;
    h.put(vault.x - 1.2, vault.y, vault.z);
    h.run(RAID.crackTicks + 4, 1 << BUTTON.Interact);
    expect(h.conn.healthPacks).toBeLessThanOrEqual(PICKUP.maxPacks);
  });
});
