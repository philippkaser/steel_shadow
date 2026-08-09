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
  ARCHETYPE,
  BinaryReader,
  COMMAND_REDUNDANCY,
  CompositeWorld,
  DynamicBoxWorld,
  GREYBOX_M0_WORLD,
  MsgId,
  PROP,
  PROP_STATE,
  Rng,
  STATE,
  SNAPSHOT_HISTORY_TICKS,
  TICK_DT,
  applySnapshot,
  createDecodedSnapshot,
  dequantizePosXZ,
  dequantizePosY,
  dequantizeQuat,
  quantizeMoveAxis,
  quantizePitch,
  quantizeYaw,
  readSnapshot,
  type EntitySnapshot,
  type WireCommand,
} from "@steel/shared";
import type { PhysicsWorld } from "../../packages/server-raid/src/physics.ts";
import {
  Health,
  Loadout,
  MoveState,
  Position,
  Rotation,
  WeaponSlot,
  WeaponSlotB,
  activeWeapon,
  hullFor,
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
  /** The client's newest applied snapshot when it sent this — C_INPUT carries it. */
  ackedServerTick?: number;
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
  /** Give the room a physics world so the room contains crates. */
  physics?: PhysicsWorld;
  /** Crates to spawn. Requires `physics`. */
  props?: number;
  /** Ticks to let the crates settle before the player starts moving. */
  settleTicks?: number;
  /** Command stream. Defaults to holding W. */
  command?: (tick: number) => WireCommand;
  /** Where the player starts. Defaults to the map's first spawn. */
  spawn?: { x: number; y: number; z: number; yaw: number };
  /** Capture a per-tick trace of the client's rendered position. */
  trace?: boolean;
  /**
   * Equip the client's predicted weapon, as `GameClient` does on S_WELCOME.
   *
   * Off by default so the M0 movement tests stay a movement measurement. On,
   * the loop exercises predicted firing — which is the half of the pipeline
   * that can put a player in a permanent correction loop without moving them
   * a single millimetre.
   */
  weapon?: boolean;
  /**
   * Kill the player on this server tick, by zeroing their health directly.
   *
   * Death is the state that broke worst in M1: the server used to consume and
   * ACK a command for a dead player and then not simulate it, which is the one
   * thing the whole architecture says never to do.
   */
  killAtTick?: number;
  /**
   * Dev commands to run on the server at a given server tick.
   *
   * Setting this also flips `devEnabled`, since the room refuses them otherwise.
   * Only the per-player commands make sense here — `SetMap` re-welcomes every
   * client, and this harness has no welcome path (see the dev-room room tests
   * for that one).
   */
  dev?: readonly { tick: number; cmd: number; arg: number }[];
  /** Set false to check that a server without STEEL_DEV=1 refuses them. */
  devEnabled?: boolean;
}

export interface TraceRow {
  tick: number;
  renderZ: number;
  stateZ: number;
  offsetZ: number;
  serverZ: number;
  corrections: number;
  adoptions: number;
  unacked: number;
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
  /**
   * Deepest the player's hull ever got inside a crate that was ASLEEP, metres.
   * A sleeping crate is in the same place on both sides, so this is the real
   * test of "solid" and it must stay at the collision skin width.
   */
  worstPenetrationSleepingM: number;
  /**
   * Deepest overlap with any crate, including one being actively shoved. Bounded
   * by how far a crate travels during one rewind window — the cost of resolving
   * movement against the crate the client predicted against rather than the one
   * the server has now.
   */
  worstPenetrationM: number;
  /** Corrections caused by the weapon disagreeing rather than the position. */
  ammoCorrections: number;
  /** Did the CLIENT's predicted state ever carry STATE.Downed? */
  clientDowned: boolean;
  /** The client's predicted dev flags at the end of the run. */
  clientDevFlags: number;
  /** Client and server magazine at the end of the run. Must be equal. */
  clientAmmo: number;
  serverAmmo: number;
  trace: TraceRow[];
  adoptions: number;
  finalClientZ: number;
  finalServerZ: number;
  playerX: number;
  playerY: number;
  playerZ: number;
  serverX: number;
  serverY: number;
  serverZ: number;
  room: Room;
}

/** Hold W, look down −Z. The simplest thing a player can do. */
function forwardCommand(): WireCommand {
  return {
    buttons: 0,
    qMoveX: 0,
    qMoveY: quantizeMoveAxis(1),
    qYaw: quantizeYaw(0),
    qPitch: quantizePitch(0), subtick: 0
  };
}

export function runLoop(opts: LoopOptions): LoopResult {
  const room = new Room(1, opts.physics ?? null);
  if (opts.props !== undefined) room.spawnProps(opts.props);
  for (let i = 0; i < (opts.settleTicks ?? 0); i++) room.tick();
  const toClient: LinkPacket[] = [];
  const toServer: LinkPacket[] = [];
  const rng = new Rng(0x5115);

  const spawn = opts.spawn;
  const makeCommand = opts.command ?? forwardCommand;

  const conn = new ClientConn(1, (bytes) => {
    if (opts.lossOneIn > 0 && rng.int(opts.lossOneIn) === 0) return;
    toClient.push({
      bytes: new Uint8Array(bytes),
      arriveAt: room.world.tick + opts.latency + rng.int(opts.jitter + 1),
    });
  });
  room.addClient(conn, "loop");
  if (opts.dev !== undefined) room.devEnabled = opts.devEnabled !== false;
  if (spawn !== undefined) {
    Position.x[conn.eid] = spawn.x;
    Position.y[conn.eid] = spawn.y;
    Position.z[conn.eid] = spawn.z;
    Rotation.yaw[conn.eid] = spawn.yaw;
    room.physics?.setPlayerPosition(conn.eid, spawn.x, spawn.y, spawn.z, false);
  }

  // The client collides against crates too, exactly as GameClient does: bounds
  // rebuilt from the newest received snapshot, not from the render-time
  // interpolation. This is the property under test — a crate at rest must be
  // in the same place on both sides, or prediction corrects every tick.
  const propBounds = new DynamicBoxWorld();
  const prediction = new Prediction(new CompositeWorld(GREYBOX_M0_WORLD, propBounds));
  // The loadout is NOT equipped here, deliberately. `Prediction` learns what it
  // is holding from the first local block, exactly as `GameClient` does — so
  // this harness exercises the real path rather than a shortcut, and a bug in
  // that path (a client that never equips, or equips the wrong gun) shows up
  // here rather than only in a browser.
  prediction.weaponSeed = conn.weaponSeed;
  const clientHistory = new Map<number, Map<number, EntitySnapshot>>();
  const emptyBaseline = new Map<number, EntitySnapshot>();
  const quat = { x: 0, y: 0, z: 0, w: 1 };
  const steering = new TickSteering();
  const steer = opts.steer !== false;
  /** The client's C_INPUT redundancy window, as GameClient sends it. */
  const recent: { cmd: WireCommand; tick: number }[] = [];
  const decoded = createDecodedSnapshot();
  const reader = new BinaryReader(new ArrayBuffer(0));

  let clientTick = 0;
  let clientAccumulator = 0;
  /** Mirrors Connection.lastServerTick — what the client acks in every C_INPUT. */
  let clientLastServerTick = 0;
  let spawned = false;
  let renderedZ = Number.POSITIVE_INFINITY;
  let snapBacks = 0;
  let worstSnapBack = 0;
  let starvedTicks = 0;
  let clientDowned = false;
  let worstPenetration = 0;
  let worstPenetrationSleeping = 0;
  const trace: TraceRow[] = [];

  for (let step = 1; step <= opts.ticks; step++) {
    // The link is timed off the room's own clock. Using a loop counter instead
    // silently breaks delivery the moment anything ticks the room beforehand
    // (a settle phase, a warm-up) — the packets are then scheduled in a future
    // the loop never reaches, and every test quietly becomes "client alone".
    const serverTick = room.world.tick;
    if (opts.killAtTick !== undefined && serverTick === opts.killAtTick) {
      Health.current[conn.eid] = 0;
    }
    if (opts.dev !== undefined) {
      for (const d of opts.dev) {
        if (d.tick === serverTick) room.runDevCommand(conn, d.cmd, d.arg);
      }
    }
    // --- client frames for this slice of wall-clock time -------------------
    // The client runs on rAF, the server on its own deadline clock. They agree
    // on rate only on average, which is exactly the source of the trouble.
    clientAccumulator += TICK_DT * opts.clientRateScale * (steer ? steering.scale : 1);
    while (clientAccumulator >= TICK_DT) {
      clientAccumulator -= TICK_DT;
      clientTick++;
      const cmd = makeCommand(clientTick);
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
          ackedServerTick: clientLastServerTick,
        } as LinkPacket);
      }
    }

    if ((prediction.state.flags & STATE.Downed) !== 0) clientDowned = true;

    // --- deliver input -----------------------------------------------------
    // Ascending, so a burst of packets enqueues in the order they were sent.
    for (let i = 0; i < toServer.length; ) {
      const p = toServer[i]!;
      if (p.arriveAt <= serverTick) {
        conn.ackServerTick((p.ackedServerTick ?? 0) & 0xffff, room.world.tick);
        conn.enqueueInput(p.cmds!, p.newestTick!);
        toServer.splice(i, 1);
      } else {
        i++;
      }
    }

    const backlogBefore = conn.backlog;
    room.tick();
    if (backlogBefore === 0) starvedTicks++;
    const afterTick = room.world.tick;

    // --- deliver snapshots -------------------------------------------------
    for (let i = toClient.length - 1; i >= 0; i--) {
      const p = toClient[i]!;
      if (p.arriveAt > afterTick) continue;
      toClient.splice(i, 1);
      reader.reset(p.bytes);
      if (reader.u8() !== MsgId.S_SNAPSHOT) continue;
      readSnapshot(reader, decoded);

      // Mirror Connection.handle exactly. Getting this wrong makes the harness
      // quietly kinder than the real client: applying a stale snapshot, or
      // advancing the ack without applying one, desyncs the crate bounds from
      // the tick the client claims to be predicting against.
      const tick = decoded.header.serverTick;
      if (tick <= clientLastServerTick) continue; // latest wins
      const baseline =
        decoded.header.baselineTick === 0
          ? emptyBaseline
          : clientHistory.get(decoded.header.baselineTick);
      if (baseline === undefined) continue; // cannot reconstruct; wait for a keyframe

      const absolute = applySnapshot(baseline, decoded, new Map());
      clientHistory.set(tick, absolute);
      for (const t of clientHistory.keys()) {
        if (t < tick - SNAPSHOT_HISTORY_TICKS) clientHistory.delete(t);
      }
      clientLastServerTick = tick;

      // Crate bounds first: the replay inside reconcile has to resolve against
      // the same crates the server will use for these commands.
      propBounds.clear();
      for (const [eid, st] of absolute) {
        if (st.archetype !== ARCHETYPE.Prop) continue;
        if ((st.stateFlags & PROP_STATE.Solid) === 0) continue;
        dequantizeQuat(st.qOri, quat);
        propBounds.addOrientedCube(
          eid,
          dequantizePosXZ(st.qx),
          dequantizePosY(st.qy),
          dequantizePosXZ(st.qz),
          PROP.half,
          quat.x,
          quat.y,
          quat.z,
          quat.w,
        );
      }

      prediction.reconcile(decoded.local, decoded.header.ackedClientTick);
      steering.observe(decoded.header.inputBacklog);
      if (!spawned) {
        spawned = true;
        renderedZ = prediction.state.z;
      }
    }

    // --- solidity: is the player ever inside a crate? ---------------------
    {
      const px = Position.x[conn.eid]!;
      const py = Position.y[conn.eid]!;
      const pz = Position.z[conn.eid]!;
      const hull = hullFor(MoveState.flags[conn.eid]!);
      for (let i = 0; i < room.propCollision.size; i++) {
        const b = room.propCollision.boxes[i]!;
        const ox = Math.min(px + hull.radius, b.maxX) - Math.max(px - hull.radius, b.minX);
        const oy = Math.min(py + hull.height, b.maxY) - Math.max(py, b.minY);
        const oz = Math.min(pz + hull.radius, b.maxZ) - Math.max(pz - hull.radius, b.minZ);
        if (ox > 0 && oy > 0 && oz > 0) {
          const depth = Math.min(ox, oy, oz);
          worstPenetration = Math.max(worstPenetration, depth);
          if (room.physics?.isSleeping(b.id ?? 0) !== false) {
            worstPenetrationSleeping = Math.max(worstPenetrationSleeping, depth);
          }
        }
      }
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
      if (opts.trace === true) {
        trace.push({
          tick: room.world.tick,
          renderZ: z,
          stateZ: prediction.state.z,
          offsetZ: prediction.offsetZ,
          serverZ: Position.z[conn.eid]!,
          corrections: prediction.stats.corrections,
          adoptions: prediction.stats.adoptions,
          unacked: prediction.unackedCommands,
        });
      }
      renderedZ = z;
      prediction.decayOffset(TICK_DT);
    }
  }

  return {
    playerX: prediction.state.x,
    playerY: prediction.state.y,
    playerZ: prediction.state.z,
    serverX: Position.x[conn.eid]!,
    serverY: Position.y[conn.eid]!,
    serverZ: Position.z[conn.eid]!,
    room,
    ammoCorrections: prediction.stats.ammoCorrections,
    clientDowned,
    clientDevFlags: prediction.state.devFlags,
    clientAmmo: activeWeapon(prediction.loadout).ammoMag,
    serverAmmo:
      (Loadout.activeSlot[conn.eid] === 0 ? WeaponSlot : WeaponSlotB).ammoMag[conn.eid]!,
    corrections: prediction.stats.corrections,
    worstErrorM: prediction.stats.worstErrorM,
    worstSnapBackM: worstSnapBack,
    snapBacks,
    starvedTicks,
    worstPenetrationM: worstPenetration,
    worstPenetrationSleepingM: worstPenetrationSleeping,
    trace,
    adoptions: prediction.stats.adoptions,
    finalClientZ: prediction.state.z,
    finalServerZ: 0,
  };
}
