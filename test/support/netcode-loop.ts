/**
 * The whole netcode loop, in one process, with a controllable network.
 *
 * `packages/client/test/prediction.test.ts` runs the client's prediction against
 * an idealised server that consumes exactly one command per tick. That is the
 * right test for "do the two sims agree", and it passes — but it cannot see the
 * failure mode that actually matters in play, which is what happens when the
 * client's tick phase and the server's tick phase drift against each other and
 * the server's input queue alternates between empty and backed up.
 *
 * So this test drives the REAL `Room` (server-raid) and the REAL `Prediction`
 * (client) through a link with latency and jitter, and measures what a player
 * would actually see: whether the rendered position ever moves backwards while
 * they are holding W.
 *
 * It lives in the root `test/` directory rather than in either package, because
 * client must never import server and server must never import client — that
 * rule is enforced in CI and this test is exactly the case it does not cover.
 */

import {
  BinaryReader,
  COMMAND_REDUNDANCY,
  GREYBOX_M0_WORLD,
  MsgId,
  Rng,
  TICK_DT,
  createDecodedSnapshot,
  quantizeMoveAxis,
  quantizePitch,
  quantizeYaw,
  readSnapshot,
  type WireCommand,
} from "@steel/shared";
import { ClientConn } from "../../packages/server-raid/src/net/client.ts";
import { Room } from "../../packages/server-raid/src/room.ts";
import { Prediction } from "../../packages/client/src/net/prediction.ts";
import { TickSteering } from "../../packages/client/src/net/tickSteering.ts";

interface LinkPacket {
  bytes: Uint8Array;
  arriveAt: number;
  /** Input packets only: the redundancy window and the newest tick in it. */
  cmds?: WireCommand[];
  newestTick?: number;
}

export interface LoopOptions {
  ticks: number;
  /** One-way latency, in ticks. */
  latency: number;
  /** Extra 0..jitter ticks of delay, drawn per packet. */
  jitter: number;
  /** 1 in N packets dropped, each way. 0 disables. */
  lossOneIn: number;
  /** Client tick rate as a multiple of the server's — models clock drift. */
  clientRateScale: number;
  /** Set false to measure what the loop looks like without tick steering. */
  steer?: boolean;
}

export interface LoopResult {
  corrections: number;
  worstErrorM: number;
  /** Largest single backwards step in rendered position while walking forward. */
  worstSnapBackM: number;
  /** How many rendered frames moved backwards at all. */
  snapBacks: number;
  /** Ticks on which the server had no command and had to invent one. */
  starvedTicks: number;
  adoptions: number;
  finalClientZ: number;
  finalServerZ: number;
}

/** Hold W, look down −Z. The simplest thing a player can do. */
function forwardCommand(): WireCommand {
  return {
    buttons: 0,
    qMoveX: 0,
    qMoveY: quantizeMoveAxis(1),
    qYaw: quantizeYaw(0),
    qPitch: quantizePitch(0),
  };
}

export function runLoop(opts: LoopOptions): LoopResult {
  const room = new Room(1);
  const toClient: LinkPacket[] = [];
  const toServer: LinkPacket[] = [];
  const rng = new Rng(0x5115);

  const conn = new ClientConn(1, (bytes) => {
    if (opts.lossOneIn > 0 && rng.int(opts.lossOneIn) === 0) return;
    toClient.push({
      bytes: new Uint8Array(bytes),
      arriveAt: room.world.tick + opts.latency + rng.int(opts.jitter + 1),
    });
  });
  room.addClient(conn, "loop");

  const prediction = new Prediction(GREYBOX_M0_WORLD);
  const steering = new TickSteering();
  const steer = opts.steer !== false;
  /** The client's C_INPUT redundancy window, as GameClient sends it. */
  const recent: { cmd: WireCommand; tick: number }[] = [];
  const decoded = createDecodedSnapshot();
  const reader = new BinaryReader(new ArrayBuffer(0));

  let clientTick = 0;
  let clientAccumulator = 0;
  let spawned = false;
  let renderedZ = Number.POSITIVE_INFINITY;
  let snapBacks = 0;
  let worstSnapBack = 0;
  let starvedTicks = 0;

  for (let serverTick = 1; serverTick <= opts.ticks; serverTick++) {
    // --- client frames for this slice of wall-clock time -------------------
    // The client runs on rAF, the server on its own deadline clock. They agree
    // on rate only on average, which is exactly the source of the trouble.
    clientAccumulator += TICK_DT * opts.clientRateScale * (steer ? steering.scale : 1);
    while (clientAccumulator >= TICK_DT) {
      clientAccumulator -= TICK_DT;
      clientTick++;
      const cmd = forwardCommand();
      prediction.predict(clientTick, cmd);
      recent.push({ cmd, tick: clientTick });
      while (recent.length > COMMAND_REDUNDANCY) recent.shift();

      if (opts.lossOneIn === 0 || rng.int(opts.lossOneIn) !== 0) {
        // One C_INPUT carries the newest command plus the previous two. That
        // redundancy is the whole reason the unreliable channel is survivable,
        // so the harness has to model it or it is testing a different protocol.
        toServer.push({
          bytes: new Uint8Array(0),
          arriveAt: serverTick + opts.latency + rng.int(opts.jitter + 1),
          cmds: recent.map((r) => r.cmd),
          newestTick: clientTick,
        } as LinkPacket);
      }
    }

    // --- deliver input -----------------------------------------------------
    // Ascending, so a burst of packets enqueues in the order they were sent.
    for (let i = 0; i < toServer.length; ) {
      const p = toServer[i]!;
      if (p.arriveAt <= serverTick) {
        conn.enqueueInput(p.cmds!, p.newestTick!);
        toServer.splice(i, 1);
      } else {
        i++;
      }
    }

    const backlogBefore = conn.backlog;
    room.tick();
    if (backlogBefore === 0) starvedTicks++;

    // --- deliver snapshots -------------------------------------------------
    for (let i = toClient.length - 1; i >= 0; i--) {
      const p = toClient[i]!;
      if (p.arriveAt > serverTick) continue;
      toClient.splice(i, 1);
      reader.reset(p.bytes);
      if (reader.u8() !== MsgId.S_SNAPSHOT) continue;
      readSnapshot(reader, decoded);
      if (!spawned) {
        spawned = true;
        prediction.reconcile(decoded.local, decoded.header.ackedClientTick);
        renderedZ = prediction.state.z;
        continue;
      }
      prediction.reconcile(decoded.local, decoded.header.ackedClientTick);
      steering.observe(decoded.header.inputBacklog);
      conn.ackServerTick(decoded.header.serverTick & 0xffff, room.world.tick);
    }

    // --- what the player sees ---------------------------------------------
    if (spawned) {
      const z = prediction.state.z + prediction.offsetZ;
      // Walking forward is −Z. Any increase in Z is the world moving backwards
      // under the player: a snap-back, and the thing that reads as stutter.
      if (z > renderedZ + 1e-6) {
        snapBacks++;
        worstSnapBack = Math.max(worstSnapBack, z - renderedZ);
      }
      renderedZ = z;
      prediction.decayOffset(TICK_DT);
    }
  }

  return {
    corrections: prediction.stats.corrections,
    worstErrorM: prediction.stats.worstErrorM,
    worstSnapBackM: worstSnapBack,
    snapBacks,
    starvedTicks,
    adoptions: prediction.stats.adoptions,
    finalClientZ: prediction.state.z,
    finalServerZ: 0,
  };
}
