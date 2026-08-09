/**
 * Raid server entry point.
 *
 * One process, one room, for M0. The hosting shape — process per match, or a
 * pool of rooms per process — is an open question (architecture.md §12.9) and
 * is deliberately not decided here; `Room` is already independent of it.
 */

import {
  BinaryReader,
  BinaryWriter,
  MAX_PACKET_BYTES,
  MsgId,
  PROTO_VERSION,
  RejectReason,
  TICK_HZ,
  readHello,
  mapByName,
  overrideWeapon,
  readDev,
  readInput,
  writePong,
  writeReject,
  type DevCommand,
  type InputPacket,
  type WeaponOverrides,
} from "@steel/shared";
import { join, resolve, sep } from "node:path";
import { ClientConn } from "./net/client.ts";
import { PhysicsWorld } from "./physics.ts";
import { Room } from "./room.ts";
import { startTickLoop } from "./tick.ts";

const PORT = Number(process.env.PORT ?? 8080);

/**
 * Directory of a built client bundle to serve alongside the websocket, or null.
 *
 * This is what collapses the game to ONE process on ONE port. A websocket is an
 * HTTP Upgrade on an ordinary HTTP connection, not a second connection needing
 * a second port, so a listener that serves `index.html` can upgrade `/ws` on
 * the same port — and `http://host/` with no port is reachable on a network
 * that only allows 80. `PORT=80 STEEL_CLIENT_DIST=… bun run start`.
 *
 * Off unless set, because the raid server's job is the raid: a deployment that
 * puts the bundle on a CDN wants nothing to do with this, and the plain server
 * should stay plain.
 *
 * Files are read at RUNTIME, by path. Nothing here imports from `client/` and
 * nothing may — `check:boundaries` enforces it, and a raid server that had to
 * be rebuilt because a component changed would be the wrong shape entirely.
 */
const CLIENT_DIST = process.env.STEEL_CLIENT_DIST ?? null;

const SEED = Number(process.env.STEEL_SEED ?? 1);
/** Sandbox crates. Set to 0 for a bare room. */
const PROP_COUNT = Number(process.env.STEEL_PROPS ?? 24);
/** M1 target practice. Set to 0 for an empty room. */
/**
 * Sentry drones. **Zero by default** — the raid is PvPvE, but the E gets in the
 * way of testing the P.
 *
 * A drone that shoots you while you are trying to work out whether the netcode
 * between two players is right is noise in the measurement, and M1's drones are
 * good enough at their job to be a real distraction. The dev panel spawns them
 * back live (`0 / 1 / 3 / 8`) and `STEEL_DRONES=3` restores the old default, so
 * nothing was removed — it just stopped being on by default.
 */
const DRONE_COUNT = Number(process.env.STEEL_DRONES ?? 0);

/**
 * Dev mode. `bun run dev` sets it; `bun run start` does not.
 *
 * It is one switch with three effects — dev commands accepted, the dev room as
 * the starting map, the feel lab's write endpoint open — because in practice
 * you always want all three at once and remembering three variables is how you
 * end up debugging a dev panel whose buttons silently do nothing.
 *
 * It stays **opt-in**. Not "on unless production": a deployment that forgets to
 * set NODE_ENV must fail closed, and the failure mode here is a public server
 * where any client can fly. Each of the three is still individually
 * overridable below, so `STEEL_MAP=m0_room bun run dev` is a dev server that
 * starts in the greybox.
 */
const DEV = process.env.STEEL_DEV === "1";

/**
 * Feel-lab endpoint.
 *
 * The lab has to move the AUTHORITATIVE weapon numbers, not just the ones the
 * client predicts with — otherwise every slider produces reconciliation
 * corrections and the lab measures its own desync instead of the gun. This is
 * the only write path into sim config, and it is open in dev and nowhere else.
 */
const FEEL_LAB = (process.env.STEEL_FEEL_LAB ?? (DEV ? "1" : "0")) === "1";
/** Which map to start on. `m0_room` or `dev_room`. Dev starts in the dev room. */
const MAP = process.env.STEEL_MAP ?? (DEV ? "dev_room" : "m0_room");

/** Dev-only, and only reachable when FEEL_LAB is on. See the /dev/feel route. */
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "content-type",
} as const;

// Rapier is wasm: it has to be initialised before the room can build its
// static geometry. This is the only await on the server's startup path.
const physics = await PhysicsWorld.create();
const startMap = mapByName(MAP);
const room = new Room(SEED, physics, startMap.id);
room.devEnabled = DEV;
room.spawnProps(PROP_COUNT);
room.spawnDrones(DRONE_COUNT);
room.spawnTargets();
room.spawnPickups();
let nextClientId = 1;

interface SocketData {
  clientId: number;
}

const reader = new BinaryReader(new ArrayBuffer(0));
const inputScratch: InputPacket = { clientTick: 0, lastServerTick: 0, commands: [] };
const devScratch: DevCommand = { cmd: 0, arg: 0 };
const outWriter = new BinaryWriter(MAX_PACKET_BYTES);

/**
 * Serve one file out of the built client bundle.
 *
 * Falls back to `index.html` so a deep link reaches the app rather than a 404 —
 * the client owns its own routing. Async because `Bun.file(...).exists()` is,
 * and returning the promise keeps it off the tick loop's back.
 */
async function serveClient(pathname: string): Promise<Response> {
  const dist = CLIENT_DIST as string;
  const rel = pathname === "/" ? "/index.html" : pathname;
  if (rel.includes("\0")) return new Response("no", { status: 400 });

  // Containment is asserted on the RESOLVED path, not on the shape of the
  // request. `new URL` in the caller already folds `../` out of a pathname, so
  // a `.includes("..")` check passes everything on a normalised string and
  // looks like it is doing the work — it is not, and the day something reaches
  // here without having been through `new URL` it would be the only guard.
  // Resolving and comparing prefixes does not care how the path was spelled.
  const root = resolve(dist);
  const target = resolve(join(root, rel));
  if (target !== root && !target.startsWith(root + sep)) {
    return new Response("no", { status: 400 });
  }

  const file = Bun.file(target);
  if (await file.exists()) return new Response(file);

  const index = Bun.file(join(dist, "index.html"));
  if (await index.exists()) return new Response(index);

  return new Response(
    `STEEL_CLIENT_DIST is set to ${dist} but there is no index.html there. ` +
      `Run \`bun run build\` first.`,
    { status: 503 },
  );
}

const server = Bun.serve<SocketData>({
  port: PORT,
  fetch(req, srv) {
    const url = new URL(req.url);
    if (url.pathname === "/health") {
      return Response.json({
        ok: true,
        tick: room.world.tick,
        map: room.map.name,
        dev: DEV,
        players: room.playerCount,
        props: room.propEids.length,
        drones: room.droneEids.length,
        targets: room.targets_.length,
        shotsResolved: room.shotsResolved,
        hitsRegistered: room.hitsRegistered,
        lastTickMs: Number(room.lastTickMs.toFixed(3)),
        peakTickMs: Number(room.peakTickMs.toFixed(3)),
      });
    }
    if (url.pathname === "/dev/feel") {
      if (!FEEL_LAB) return new Response("feel lab disabled", { status: 404 });
      // In dev the client is on :3000 and this is on :8080, so the lab's
      // push is a cross-origin request and the browser preflights it. Wide-open
      // CORS is fine here and nowhere else: the endpoint only exists when
      // STEEL_FEEL_LAB=1, which is never true in a deployed build.
      if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
      if (req.method !== "POST") return new Response("POST only", { status: 405, headers: CORS });
      return req
        .json()
        .then((patch) => {
          const cfg = overrideWeapon("vk9", patch as WeaponOverrides);
          console.log(`[raid] feel lab: vk9 now ${cfg.rpm} RPM, ${cfg.damage} dmg`);
          return Response.json({ ok: true, rpm: cfg.rpm, damage: cfg.damage }, { headers: CORS });
        })
        .catch((e: unknown) =>
          Response.json({ ok: false, error: String(e) }, { status: 400, headers: CORS }),
        );
    }
    if (url.pathname === "/ws") {
      const clientId = nextClientId++;
      if (srv.upgrade(req, { data: { clientId } })) return undefined;
      return new Response("upgrade failed", { status: 400 });
    }
    if (CLIENT_DIST !== null) return serveClient(url.pathname);
    return new Response("steel-shadow raid server", { status: 200 });
  },
  websocket: {
    // Compression on 32-byte binary packets at 30Hz costs CPU and saves nothing.
    perMessageDeflate: false,
    open(ws) {
      const conn = new ClientConn(ws.data.clientId, (bytes) => {
        ws.sendBinary(bytes);
      });
      room.clients.set(conn.id, conn);
    },
    close(ws) {
      room.removeClient(ws.data.clientId);
    },
    message(ws, message) {
      if (typeof message === "string") return; // never JSON in the hot path
      const conn = room.clients.get(ws.data.clientId);
      if (conn === undefined) return;
      conn.packetsIn++;

      reader.reset(message as Uint8Array);
      const id = reader.u8();

      // Client→server ids are 0x01–0x7F. A server id here is a misrouted packet.
      if (id >= 0x80) return;

      switch (id) {
        case MsgId.C_HELLO: {
          const hello = readHello(reader);
          if (hello.protoVersion !== PROTO_VERSION) {
            outWriter.reset();
            writeReject(outWriter, RejectReason.VersionMismatch);
            ws.sendBinary(outWriter.slice());
            ws.close();
            return;
          }
          if (room.isFull()) {
            outWriter.reset();
            writeReject(outWriter, RejectReason.RoomFull);
            ws.sendBinary(outWriter.slice());
            ws.close();
            return;
          }
          // M0 has no meta service, so the ticket is just a display name.
          // M4 replaces this with Ed25519 verification — locally, never a DB query.
          const name = hello.token.slice(0, 24) || `player${conn.id}`;
          room.addClient(conn, name);
          // The room owns the welcome, because a map change has to send exactly
          // the same message and two copies of it would drift.
          room.sendWelcome(conn);
          console.log(`[raid] ${name} joined as eid ${conn.eid} (${room.playerCount} in room)`);
          return;
        }

        case MsgId.C_INPUT: {
          if (!conn.authed) return;
          readInput(reader, inputScratch);
          conn.ackServerTick(inputScratch.lastServerTick, room.world.tick);
          conn.enqueueInput(inputScratch.commands, inputScratch.clientTick);
          return;
        }

        case MsgId.C_ACK_EVENT: {
          if (!conn.authed) return;
          conn.events.ack(reader.u16());
          return;
        }

        case MsgId.C_DEV: {
          if (!DEV || !conn.authed) return;
          readDev(reader, devScratch);
          const note = room.runDevCommand(conn, devScratch.cmd, devScratch.arg);
          if (note !== null) console.log(`[dev] ${note}`);
          return;
        }

        case MsgId.C_PING: {
          const clientTimeMs = reader.u32();
          outWriter.reset();
          writePong(outWriter, clientTimeMs, Date.now() >>> 0);
          ws.sendBinary(outWriter.slice());
          return;
        }

        default:
          return;
      }
    },
  },
});

startTickLoop(() => room.tick());

console.log(
  `[raid] listening on :${server.port} — ws://localhost:${server.port}/ws — ${TICK_HZ}Hz, ` +
    `map "${room.map.name}", seed ${SEED}, ${room.propEids.length} physics props, ` +
    `${room.droneEids.length} drones, ${room.targets_.length} targets`,
);
console.log(
  DEV
    ? "[raid] DEV MODE — dev commands accepted, feel lab endpoint open. The client " +
        "shows its dev panel automatically. Never run this on a public port."
    : "[raid] production mode — no dev commands, no feel lab endpoint.",
);
