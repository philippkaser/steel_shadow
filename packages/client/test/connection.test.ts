/**
 * The client's decode path against a real server.
 *
 * `prediction.test.ts` proves the two sims agree; this proves the bytes agree —
 * that the client reconstructs, from real delta-compressed snapshots, the state
 * the server actually holds. A delta baseline that goes wrong here would look
 * like remote players teleporting, and would be blamed on interpolation.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  ARCHETYPE,
  BinaryWriter,
  MAX_PACKET_BYTES,
  PROTO_VERSION,
  TICK_MS,
  dequantizePosXZ,
  quantizeMoveAxis,
  quantizePitch,
  quantizeYaw,
  writeHello,
  writeInput,
  type WireCommand,
} from "@steel/shared";
import { Connection } from "../src/net/connection.ts";
import { Interpolator } from "../src/net/interpolation.ts";
import { TransportState } from "../src/net/transport.ts";

const PORT = 8792;
const WS_URL = `ws://127.0.0.1:${PORT}/ws`;

let proc: Bun.Subprocess;

beforeAll(async () => {
  proc = Bun.spawn({
    cmd: ["bun", new URL("../../server-raid/src/index.ts", import.meta.url).pathname],
    env: { ...process.env, PORT: String(PORT), STEEL_SNAPSHOT_LOSS: "0" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const deadline = Date.now() + 10000;
  for (;;) {
    try {
      if ((await fetch(`http://127.0.0.1:${PORT}/health`)).ok) break;
    } catch {
      /* not up */
    }
    if (Date.now() > deadline) throw new Error("raid server did not start");
    await Bun.sleep(50);
  }
});

afterAll(() => proc?.kill());

/** A second player, driven straight over the wire, so the first one has
 *  something remote to decode. */
async function rawPlayer(name: string): Promise<{ drive(ticks: number): Promise<void>; close(): void }> {
  const ws = new WebSocket(WS_URL);
  ws.binaryType = "arraybuffer";
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error("ws error"));
  });

  const w = new BinaryWriter(MAX_PACKET_BYTES);
  writeHello(w, { protoVersion: PROTO_VERSION, token: name });
  ws.send(w.slice().slice().buffer as ArrayBuffer);

  let tick = 0;
  return {
    async drive(ticks: number) {
      for (let i = 0; i < ticks; i++) {
        tick++;
        const cmd: WireCommand = {
          buttons: 0,
          qMoveX: 0,
          qMoveY: quantizeMoveAxis(1),
          qYaw: quantizeYaw(0),
          qPitch: quantizePitch(0), subtick: 0
        };
        const p = new BinaryWriter(MAX_PACKET_BYTES);
        writeInput(p, { clientTick: tick, lastServerTick: 0, commands: [cmd] });
        ws.send(p.slice().slice().buffer as ArrayBuffer);
        await Bun.sleep(TICK_MS);
      }
    },
    close: () => ws.close(),
  };
}

describe("Connection against a live raid server", () => {
  test("decodes welcome, keyframes and deltas into coherent absolute state", async () => {
    let welcomeSeen = false;
    let snapshots = 0;
    let keyframes = 0;
    let deltas = 0;
    const interpolator = new Interpolator();
    const seenEntities = new Set<number>();
    let myEid = -1;

    const conn = new Connection(
      WS_URL,
      "conn-test",
      {
        onWelcome: (w) => {
          welcomeSeen = true;
          myEid = w.yourEntityId;
        },
        onSnapshot: (decoded, absolute) => {
          snapshots++;
          if (decoded.header.flags & 1) keyframes++;
          else deltas++;
          for (const eid of absolute.keys()) seenEntities.add(eid);
          interpolator.push(decoded.header.serverTick, absolute);
        },
        onReject: () => {},
        onStateChange: () => {},
      onEvent: () => {},
      onRaidState: () => {},
      },
      0,
    );

    conn.connect();

    const deadline = Date.now() + 5000;
    while (!welcomeSeen && Date.now() < deadline) await Bun.sleep(10);
    expect(welcomeSeen).toBe(true);
    expect(myEid).toBeGreaterThan(0);
    expect(conn.state).toBe(TransportState.Open);

    // Send input so the server has something to ack, and so our own snapshots
    // carry a moving local block.
    const cmd: WireCommand = {
      buttons: 0,
      qMoveX: 0,
      qMoveY: quantizeMoveAxis(1),
      qYaw: quantizeYaw(0),
      qPitch: quantizePitch(0), subtick: 0
    };
    for (let t = 1; t <= 30; t++) {
      conn.sendInput(t, [cmd, cmd, cmd]);
      await Bun.sleep(TICK_MS);
    }

    expect(snapshots).toBeGreaterThan(15);
    // The first snapshot must be a keyframe; the rest should be deltas, which
    // is the entire reason the ack/baseline handshake exists.
    expect(keyframes).toBeGreaterThanOrEqual(1);
    expect(deltas).toBeGreaterThan(keyframes);

    // The server acked our commands, which is what reconciliation anchors to.
    expect(conn.ackedClientTick).toBeGreaterThan(0);
    expect(conn.lastServerTick).toBeGreaterThan(0);
    expect(conn.snapshotsDropped).toBe(0);

    conn.close();
  }, 20000);

  test("a remote player decoded from deltas moves the way the server moved it", async () => {
    const positions: { tick: number; z: number }[] = [];
    let remoteEid = -1;
    let remoteName = "";
    const interpolator = new Interpolator();

    const conn = new Connection(
      WS_URL,
      "observer",
      {
        onWelcome: () => {},
        onSnapshot: (decoded, absolute) => {
          interpolator.push(decoded.header.serverTick, absolute);
          for (const [eid, s] of absolute) {
            // The room also contains physics props; this test is about players.
            if (s.archetype !== ARCHETYPE.Player) continue;
            remoteEid = eid;
            if (s.name !== "") remoteName = s.name;
            positions.push({ tick: decoded.header.serverTick, z: dequantizePosXZ(s.qz) });
          }
        },
        onReject: () => {},
        onStateChange: () => {},
      onEvent: () => {},
      onRaidState: () => {},
      },
      0,
    );
    conn.connect();
    await Bun.sleep(300);

    const mover = await rawPlayer("mover");
    await mover.drive(40);
    await Bun.sleep(150);

    expect(remoteEid).toBeGreaterThan(0);
    // The spawn descriptor rode in on a delta and was folded into the baseline.
    expect(remoteName).toBe("mover");

    // The remote walked forward (−Z) and the client saw it as continuous
    // motion, not a series of jumps back to a stale baseline.
    expect(positions.length).toBeGreaterThan(20);
    const first = positions[0]!.z;
    const last = positions.at(-1)!.z;
    expect(last).toBeLessThan(first - 1);

    let worstStep = 0;
    for (let i = 1; i < positions.length; i++) {
      const dz = Math.abs(positions[i]!.z - positions[i - 1]!.z);
      const dt = positions[i]!.tick - positions[i - 1]!.tick;
      if (dt > 0) worstStep = Math.max(worstStep, dz / dt);
    }
    // Max ground speed is 6.2 m/s ≈ 0.21 m/tick. Anything much above that means
    // a delta was applied to the wrong baseline.
    expect(worstStep).toBeLessThan(0.35);

    // And the interpolator produced a renderable remote from it.
    interpolator.update(1 / 60);
    const remote = interpolator.remotes.get(remoteEid);
    expect(remote).toBeDefined();
    expect(remote!.name).toBe("mover");

    mover.close();
    conn.close();
  }, 25000);
});
