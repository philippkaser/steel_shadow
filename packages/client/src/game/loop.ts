/**
 * The game loop: a fixed-step accumulator on its own rAF.
 *
 * It is not a `useFrame`. React's frame callback drives *rendering*; the
 * simulation has to advance in fixed 33.33ms steps regardless of how often the
 * display refreshes, and it must keep doing so when the renderer is throttled.
 * Keeping the two separate is what makes "React is a view layer" structural
 * rather than a habit.
 */

import {
  ARCHETYPE,
  COMMAND_REDUNDANCY,
  CompositeWorld,
  DynamicBoxWorld,
  GREYBOX_M0_WORLD,
  PROP,
  PROP_STATE,
  TICK_DT,
  dequantizePosXZ,
  dequantizePosY,
  dequantizeQuat,
  eyeHeight,
  type DecodedSnapshot,
  type EntitySnapshot,
  type Welcome,
  type WireCommand,
} from "@steel/shared";
import { Connection } from "../net/connection.ts";
import { Interpolator } from "../net/interpolation.ts";
import { Prediction } from "../net/prediction.ts";
import { TickSteering } from "../net/tickSteering.ts";
import { TransportState } from "../net/transport.ts";
import { InputSampler } from "./input.ts";
import { gameState } from "./state.ts";

const quatScratch = { x: 0, y: 0, z: 0, w: 1 };

/** Guard against a monster dt after a tab has been backgrounded. */
const MAX_FRAME_DT = 0.25;
const STATS_INTERVAL_MS = 250;

export interface GameClientOptions {
  url: string;
  name: string;
  /** Fraction of outgoing input packets to drop in dev. See wsTransport. */
  inputLossRate?: number;
  onStatus?: (status: string) => void;
}

export class GameClient {
  readonly input: InputSampler;

  /**
   * Crate bounds, rebuilt from the newest snapshot.
   *
   * Prediction has to collide against the same crates the server does, or the
   * player walks through them locally and gets shoved back out on every ack.
   * Deliberately built from the newest RECEIVED snapshot rather than the
   * interpolated render state: the server resolves movement against where the
   * crates were at the end of the previous tick, and the newest snapshot is
   * exactly that. For a crate at rest the two are byte-identical, so prediction
   * stays exact — which is the case that matters, since crates are at rest
   * almost all of the time.
   */
  private readonly propBounds = new DynamicBoxWorld();
  private readonly prediction = new Prediction(
    new CompositeWorld(GREYBOX_M0_WORLD, this.propBounds),
  );
  private readonly interpolator = new Interpolator();
  private readonly steering = new TickSteering();
  private readonly connection: Connection;

  /** Ring of recently sent commands, for C_INPUT redundancy. */
  private readonly recent: WireCommand[] = [];

  private raf = 0;
  private running = false;
  private lastFrameMs = 0;
  private accumulator = 0;
  private clientTick = 0;
  private spawned = false;

  private statsAt = 0;
  private statsSnapshots = 0;
  private statsBytesIn = 0;
  private statsBytesOut = 0;
  private statsFrames = 0;

  constructor(
    private readonly opts: GameClientOptions,
    canvasProvider: () => HTMLElement | null,
  ) {
    this.input = new InputSampler(canvasProvider);
    this.connection = new Connection(
      opts.url,
      opts.name,
      {
        onWelcome: (w) => this.onWelcome(w),
        onSnapshot: (d, abs) => this.onSnapshot(d, abs),
        onReject: (reason) => this.opts.onStatus?.(`rejected (${reason})`),
        onStateChange: (s) => this.onTransportState(s),
      },
      opts.inputLossRate ?? 0,
    );
    gameState.remotes = this.interpolator.remotes;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.input.attach();
    this.connection.connect();
    this.lastFrameMs = performance.now();
    this.raf = requestAnimationFrame(this.frame);
  }

  stop(): void {
    this.running = false;
    cancelAnimationFrame(this.raf);
    this.input.detach();
    this.connection.close();
    gameState.connected = false;
  }

  requestPointerLock(): void {
    this.input.requestPointerLock();
  }

  private onTransportState(s: TransportState): void {
    gameState.connected = s === TransportState.Open;
    this.opts.onStatus?.(s);
    if (s !== TransportState.Open) {
      this.interpolator.reset();
      this.steering.reset();
      this.spawned = false;
    }
  }

  private onWelcome(w: Welcome): void {
    gameState.yourEid = w.yourEntityId;
    gameState.mapId = w.mapId;
    this.clientTick = 0;
    this.accumulator = 0;
    this.recent.length = 0;
    this.spawned = false;
    this.opts.onStatus?.("in raid");
  }

  private onSnapshot(
    decoded: DecodedSnapshot,
    absolute: ReadonlyMap<number, EntitySnapshot>,
  ): void {
    const block = decoded.local;

    if (!this.spawned) {
      // First authoritative state. Adopt the server's spawn orientation rather
      // than starting everyone facing yaw 0 — the spawns are staggered and the
      // facing is part of the insertion.
      this.spawned = true;
      this.input.yaw = (block.qYaw / 65536) * 6.283185307179586;
      this.input.pitch = 0;
    }

    // Refresh the crate bounds BEFORE reconciling: the replay inside
    // reconciliation must collide against the same crates the server used.
    this.rebuildPropBounds(absolute);

    this.prediction.reconcile(block, decoded.header.ackedClientTick);
    this.interpolator.push(decoded.header.serverTick, absolute);
    // Close the loop on our own tick rate — see net/tickSteering.ts.
    this.steering.observe(decoded.header.inputBacklog);

    gameState.local.health = block.health;
    gameState.local.ammoMag = block.ammoMag;
    gameState.local.ammoReserve = block.ammoReserve;
    gameState.net.serverTick = decoded.header.serverTick;
    gameState.net.ackedClientTick = decoded.header.ackedClientTick;
    this.statsSnapshots++;
  }

  private rebuildPropBounds(absolute: ReadonlyMap<number, EntitySnapshot>): void {
    this.propBounds.clear();
    for (const [eid, s] of absolute) {
      if (s.archetype !== ARCHETYPE.Prop) continue;
      // Only crates the server has marked solid. A solid crate is asleep, so it
      // sits in the same place here as on the server no matter how old this
      // snapshot is — which is what makes colliding with one free of prediction
      // error. See PROP_STATE in shared/sim/constants.ts.
      if ((s.stateFlags & PROP_STATE.Solid) === 0) continue;
      const q = dequantizeQuat(s.qOri, quatScratch);
      this.propBounds.addOrientedCube(
        eid,
        dequantizePosXZ(s.qx),
        dequantizePosY(s.qy),
        dequantizePosXZ(s.qz),
        PROP.half,
        q.x,
        q.y,
        q.z,
        q.w,
      );
    }
  }

  private frame = (nowMs: number): void => {
    if (!this.running) return;
    this.raf = requestAnimationFrame(this.frame);

    let dt = (nowMs - this.lastFrameMs) / 1000;
    this.lastFrameMs = nowMs;
    if (dt > MAX_FRAME_DT) dt = MAX_FRAME_DT;
    if (dt < 0) dt = 0;
    this.statsFrames++;

    // --- fixed-step simulation -------------------------------------------
    // The scale is the control loop holding the server's input queue at a
    // small positive depth. It is never far from 1; the sim step itself is
    // still exactly TICK_DT, because a variable dt would break determinism.
    this.accumulator += dt * this.steering.scale;
    let steps = 0;
    while (this.accumulator >= TICK_DT && steps < 5) {
      this.accumulator -= TICK_DT;
      steps++;
      this.clientTick++;

      const cmd = this.input.sample();
      this.prediction.predict(this.clientTick, cmd);

      this.recent.push(cmd);
      while (this.recent.length > COMMAND_REDUNDANCY) this.recent.shift();
      this.connection.sendInput(this.clientTick, this.recent);
      this.statsBytesOut += 8 + this.recent.length * 8;
    }
    if (steps === 5) this.accumulator = 0; // we are far behind; do not spiral

    // --- render-time state ------------------------------------------------
    this.prediction.decayOffset(dt);
    this.interpolator.update(dt);

    // Interpolate the local player between the last two simulated ticks, so a
    // 30Hz sim does not read as 30fps movement on a 144Hz display.
    const alpha = this.accumulator / TICK_DT;
    const a = this.prediction.prevState;
    const b = this.prediction.state;
    const local = gameState.local;
    local.x = a.x + (b.x - a.x) * alpha + this.prediction.offsetX;
    local.y = a.y + (b.y - a.y) * alpha + this.prediction.offsetY;
    local.z = a.z + (b.z - a.z) * alpha + this.prediction.offsetZ;
    local.flags = b.flags;
    local.eye = eyeHeight(b.flags);
    // Look angles come from the live sampler, not the simulated state: aiming
    // should be as responsive as the display, not as the tick.
    local.yaw = this.input.yaw;
    local.pitch = this.input.pitch;

    this.connection.maybePing(nowMs);
    this.updateStats(nowMs);
  };

  private updateStats(nowMs: number): void {
    if (nowMs - this.statsAt < STATS_INTERVAL_MS) return;
    const elapsed = (nowMs - this.statsAt) / 1000;
    this.statsAt = nowMs;

    const net = gameState.net;
    net.rttMs = this.connection.rttMs;
    net.snapshotHz = this.statsSnapshots / elapsed;
    net.downKbPerSec = (this.connection.bytesIn - this.statsBytesIn) / elapsed / 1024;
    net.upKbPerSec = this.statsBytesOut / elapsed / 1024;
    net.fps = this.statsFrames / elapsed;
    net.clientTick = this.clientTick;
    net.unackedCommands = this.prediction.unackedCommands;
    net.corrections = this.prediction.stats.corrections;
    net.lastErrorM = this.prediction.stats.lastErrorM;
    net.worstErrorM = this.prediction.stats.worstErrorM;
    net.snapshotsDropped = this.connection.snapshotsDropped;
    net.bufferedFrames = this.interpolator.bufferedFrames;
    net.interpDelayMs = this.interpolator.interpDelayTicks * (1000 / 30);
    net.serverInputBacklog = this.steering.backlog;
    net.tickScale = this.steering.scale;

    this.statsSnapshots = 0;
    this.statsBytesIn = this.connection.bytesIn;
    this.statsBytesOut = 0;
    this.statsFrames = 0;
  }
}
