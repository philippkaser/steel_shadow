/**
 * End-to-end: a real raid server process, a real WebSocket, real binary
 * packets. Everything else is unit-tested in isolation; this is the test that
 * catches the wiring — a message never dispatched, a tick loop that never
 * starts, a snapshot that is built but not sent.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  BinaryReader,
  BinaryWriter,
  BUTTON,
  MAX_PACKET_BYTES,
  MsgId,
  PROTO_VERSION,
  TICK_MS,
  createDecodedSnapshot,
  dequantizePosXZ,
  quantizeMoveAxis,
  quantizePitch,
  quantizeYaw,
  readSnapshot,
  readWelcome,
  writeHello,
  writeInput,
  type DecodedSnapshot,
  type Welcome,
  type WireCommand,
} from "@steel/shared";

const PORT = 8791;
const WS_URL = `ws://127.0.0.1:${PORT}/ws`;

let proc: Bun.Subprocess;

beforeAll(async () => {
  proc = Bun.spawn({
    cmd: ["bun", new URL("../src/index.ts", import.meta.url).pathname],
    env: {
      ...process.env,
      PORT: String(PORT),
      // Loss injection is a dev feature, not something this test should fight.
      STEEL_SNAPSHOT_LOSS: "0",
      // The greybox, EXPLICITLY. A plain server starts on the raid map as of
      // M3, and this test is about the netcode rather than about the raid — it
      // walks a player in a straight line and reads their position back, which
      // on `spire` would mean walking a player who is being shot at by four
      // patrols and two guards. Naming the map also stops this test from
      // silently changing meaning the next time the default does.
      STEEL_MAP: "m0_room",
    },
    stdout: "pipe",
    stderr: "pipe",
  });

  const deadline = Date.now() + 10000;
  for (;;) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/health`);
      if (res.ok) break;
    } catch {
      // not up yet
    }
    if (Date.now() > deadline) throw new Error("raid server did not start");
    await Bun.sleep(50);
  }
});

afterAll(() => {
  proc?.kill();
});

interface Session {
  ws: WebSocket;
  welcome: Welcome;
  snapshots: DecodedSnapshot[];
  latestLocal: { x: number; z: number };
  send(bytes: Uint8Array): void;
  close(): void;
}

async function connect(name: string): Promise<Session> {
  const ws = new WebSocket(WS_URL);
  ws.binaryType = "arraybuffer";
  const snapshots: DecodedSnapshot[] = [];
  const latestLocal = { x: 0, z: 0 };
  let welcome: Welcome | null = null;

  const opened = new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error("ws error"));
  });

  const reader = new BinaryReader(new ArrayBuffer(0));
  ws.onmessage = (ev) => {
    reader.reset(new DataView(ev.data as ArrayBuffer));
    const id = reader.u8();
    if (id === MsgId.S_WELCOME) {
      welcome = readWelcome(reader);
      return;
    }
    if (id === MsgId.S_SNAPSHOT) {
      const decoded = readSnapshot(reader, createDecodedSnapshot());
      // Deep-ish copy: the decoder reuses its output object.
      snapshots.push(JSON.parse(JSON.stringify(decoded)) as DecodedSnapshot);
      latestLocal.x = dequantizePosXZ(decoded.local.qx);
      latestLocal.z = dequantizePosXZ(decoded.local.qz);
    }
  };

  await opened;

  const w = new BinaryWriter(MAX_PACKET_BYTES);
  writeHello(w, { protoVersion: PROTO_VERSION, token: name });
  ws.send(w.slice().slice().buffer as ArrayBuffer);

  const deadline = Date.now() + 5000;
  while (welcome === null) {
    if (Date.now() > deadline) throw new Error("no S_WELCOME");
    await Bun.sleep(10);
  }

  return {
    ws,
    welcome: welcome as Welcome,
    snapshots,
    latestLocal,
    send: (bytes) => ws.send(bytes.slice().buffer as ArrayBuffer),
    close: () => ws.close(),
  };
}

function inputPacket(tick: number, cmd: WireCommand, lastServerTick: number): Uint8Array {
  const w = new BinaryWriter(MAX_PACKET_BYTES);
  writeInput(w, { clientTick: tick, lastServerTick, commands: [cmd, cmd, cmd] });
  return w.slice();
}

/** Walk forward for `ticks` ticks, at roughly tick rate. */
async function walk(session: Session, ticks: number, buttons = 0): Promise<void> {
  for (let t = 1; t <= ticks; t++) {
    const cmd: WireCommand = {
      buttons,
      qMoveX: 0,
      qMoveY: quantizeMoveAxis(1),
      qYaw: quantizeYaw(0),
      qPitch: quantizePitch(0),
      subtick: 0,
    };
    const last = session.snapshots.at(-1)?.header.serverTick ?? 0;
    session.send(inputPacket(t, cmd, last));
    await Bun.sleep(TICK_MS);
  }
}

describe("raid server end to end", () => {
  test("health endpoint reports a running tick loop", async () => {
    const a = (await (await fetch(`http://127.0.0.1:${PORT}/health`)).json()) as { tick: number };
    await Bun.sleep(200);
    const b = (await (await fetch(`http://127.0.0.1:${PORT}/health`)).json()) as { tick: number };
    // ~6 ticks in 200ms at 30Hz. Just assert it is advancing, not the exact rate.
    expect(b.tick).toBeGreaterThan(a.tick);
  });

  test("a client can join, move, and see itself move", async () => {
    const session = await connect("e2e-walker");
    expect(session.welcome.protoVersion).toBe(PROTO_VERSION);
    expect(session.welcome.yourEntityId).toBeGreaterThan(0);
    expect(session.welcome.mapId).toBe(1);

    await Bun.sleep(100);
    const startZ = session.latestLocal.z;

    await walk(session, 45);

    // yaw 0 is −Z, so walking forward decreases Z.
    expect(session.latestLocal.z).toBeLessThan(startZ - 1);

    // Snapshots arrived, in order, at about tick rate.
    expect(session.snapshots.length).toBeGreaterThan(20);
    for (let i = 1; i < session.snapshots.length; i++) {
      expect(session.snapshots[i]!.header.serverTick).toBeGreaterThan(
        session.snapshots[i - 1]!.header.serverTick,
      );
    }

    // The server told us which of our commands it consumed — without that,
    // reconciliation has nothing to anchor to.
    expect(session.snapshots.at(-1)!.header.ackedClientTick).toBeGreaterThan(0);

    session.close();
  }, 15000);

  test("two clients see each other, and the first snapshot is a self-contained keyframe", async () => {
    const a = await connect("e2e-a");
    const b = await connect("e2e-b");

    await walk(a, 20);
    await Bun.sleep(200);

    const first = a.snapshots[0]!;
    // A client with no baseline must be sent a keyframe, or it can never start.
    expect(first.header.flags & 1).toBe(1);
    expect(first.header.baselineTick).toBe(0);

    // A now knows about B, with B's spawn descriptor.
    const withB = a.snapshots.find((s) => s.records.some((r) => r.eid === b.welcome.yourEntityId));
    expect(withB).toBeDefined();
    const spawnRecord = a.snapshots
      .flatMap((s) => s.records)
      .find((r) => r.eid === b.welcome.yourEntityId && (r.mask & 32) !== 0);
    expect(spawnRecord).toBeDefined();
    expect(spawnRecord!.state.name).toBe("e2e-b");

    // A never receives its own entity in the entity section — it is in the
    // local block instead, and duplicating it would be 14 wasted bytes a tick.
    for (const s of a.snapshots) {
      for (const r of s.records) expect(r.eid).not.toBe(a.welcome.yourEntityId);
    }

    // Deltas: once both are settled, most snapshots are not keyframes.
    const keyframes = a.snapshots.filter((s) => (s.header.flags & 1) !== 0).length;
    expect(keyframes).toBeLessThan(a.snapshots.length);

    a.close();
    b.close();
  }, 20000);

  test("a version mismatch is rejected rather than silently misparsed", async () => {
    const ws = new WebSocket(WS_URL);
    ws.binaryType = "arraybuffer";
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("ws error"));
    });

    let rejectReason = -1;
    ws.onmessage = (ev) => {
      const r = new BinaryReader(new DataView(ev.data as ArrayBuffer));
      if (r.u8() === MsgId.S_REJECT) rejectReason = r.u8();
    };

    const w = new BinaryWriter(MAX_PACKET_BYTES);
    writeHello(w, { protoVersion: PROTO_VERSION + 99, token: "stale-tab" });
    ws.send(w.slice().slice().buffer as ArrayBuffer);

    const deadline = Date.now() + 3000;
    while (rejectReason === -1 && Date.now() < deadline) await Bun.sleep(10);
    expect(rejectReason).toBe(2); // RejectReason.VersionMismatch
    ws.close();
  }, 10000);

  test("jump input reaches the sim through the wire", async () => {
    const session = await connect("e2e-jumper");
    await Bun.sleep(150);
    const grounded = session.snapshots.at(-1)!.local.stateFlags & 1;
    expect(grounded).toBe(1);

    await walk(session, 12, 1 << BUTTON.Jump);
    const airborne = session.snapshots.some((s) => (s.local.stateFlags & 1) === 0);
    expect(airborne).toBe(true);

    session.close();
  }, 15000);
});
