/**
 * Client-side prediction and reconciliation for the local player.
 *
 * The rule that makes this work: the client predicts with `shared/sim/movement`
 * — the same function the server runs for authority — fed commands that have
 * already been round-tripped through `shared/protocol/quantize`. Predicting
 * from raw mouse deltas while the server integrates the rounded ones produces a
 * correction every single tick, and it looks exactly like a network problem.
 */

import {
  copyCharacterState,
  createCharacterState,
  dequantizeMoveAxis,
  dequantizePitch,
  dequantizeYaw,
  stepCharacter,
  type CharacterState,
  type CollisionWorld,
  type Command,
  type LocalBlock,
  type WireCommand,
} from "@steel/shared";
import {
  dequantizePosXZ,
  dequantizePosY,
  dequantizeVel,
} from "@steel/shared/protocol/quantize.ts";

/** How far predicted and authoritative may differ before we replay. Above the
 *  7.81mm position quantum by a wide margin, so quantisation alone never
 *  triggers a correction. */
const CORRECTION_THRESHOLD_M = 0.02;
/** Above this we stop smoothing the correction and just snap — a teleport, a
 *  respawn, or a desync we would rather see than hide. */
const SNAP_THRESHOLD_M = 1.5;
/** Visual correction decay. Higher is snappier and more visible. */
const SMOOTHING_PER_SEC = 12;

const MAX_HISTORY = 128;

interface HistoryEntry {
  tick: number;
  cmd: WireCommand;
  /** Predicted state AFTER this command was applied. */
  state: CharacterState;
}

export interface ReconcileStats {
  corrections: number;
  lastErrorM: number;
  worstErrorM: number;
  replayedCommands: number;
  /**
   * Times we threw our prediction away and took the server's state wholesale,
   * because the acked tick was not in our history. Should be 1 (the join) for a
   * whole session. Anything more means the input pipeline is broken somewhere,
   * and it is felt as the player being yanked around.
   */
  adoptions: number;
}

const scratchCmd: Command = { tick: 0, buttons: 0, moveX: 0, moveY: 0, yaw: 0, pitch: 0 };

function wireToCommand(tick: number, c: WireCommand, out: Command): Command {
  out.tick = tick;
  out.buttons = c.buttons;
  out.moveX = dequantizeMoveAxis(c.qMoveX);
  out.moveY = dequantizeMoveAxis(c.qMoveY);
  out.yaw = dequantizeYaw(c.qYaw);
  out.pitch = dequantizePitch(c.qPitch);
  return out;
}

export class Prediction {
  /** Authoritative-plus-prediction state, at the latest simulated tick. */
  readonly state = createCharacterState();
  /** State at the previous tick, for render-time interpolation between ticks. */
  readonly prevState = createCharacterState();

  /**
   * Residual visual offset left over from a correction, decayed to zero over a
   * few frames. Without it every correction is a visible pop; with it, small
   * corrections are invisible and large ones read as a shove.
   */
  offsetX = 0;
  offsetY = 0;
  offsetZ = 0;

  readonly stats: ReconcileStats = {
    corrections: 0,
    lastErrorM: 0,
    worstErrorM: 0,
    replayedCommands: 0,
    adoptions: 0,
  };

  private readonly history: HistoryEntry[] = [];

  /**
   * Newest client tick we have already reconciled against. Snapshots repeating
   * an ack we have seen carry no new information about our own state, and
   * acting on one is the single worst thing this class can do — see reconcile().
   */
  private lastAckedTick = -1;

  constructor(private readonly world: CollisionWorld) {}

  reset(x: number, y: number, z: number, yaw: number): void {
    this.history.length = 0;
    this.lastAckedTick = -1;
    this.state.x = x;
    this.state.y = y;
    this.state.z = z;
    this.state.vx = 0;
    this.state.vy = 0;
    this.state.vz = 0;
    this.state.yaw = yaw;
    this.state.pitch = 0;
    this.state.flags = 0;
    this.state.coyoteTicks = 0;
    copyCharacterState(this.state, this.prevState);
    this.offsetX = 0;
    this.offsetY = 0;
    this.offsetZ = 0;
  }

  /** Apply one locally-generated command immediately. */
  predict(tick: number, cmd: WireCommand): void {
    copyCharacterState(this.state, this.prevState);
    stepCharacter(this.state, wireToCommand(tick, cmd, scratchCmd), this.world);

    this.history.push({
      tick,
      cmd,
      state: copyCharacterState(this.state, createCharacterState()),
    });
    if (this.history.length > MAX_HISTORY) this.history.shift();
  }

  /**
   * Fold in an authoritative local-player block.
   * `ackedTick` is the client tick of the last command the server consumed.
   */
  reconcile(block: LocalBlock, ackedTick: number): void {
    // A snapshot whose ack we have already folded in tells us nothing new about
    // our own state, and its local block is one tick staler than what we have
    // already reconciled against. Acting on it means adopting a stale position
    // and discarding every unacked command — a visible snap backwards of one
    // tick of travel, about 20cm at walking speed.
    //
    // This is not an edge case. The server repeats an ack whenever it has no
    // command for a tick, which at 30Hz with two unrelated clocks happens
    // several times a second on a LAN. It was the dominant source of movement
    // stutter, and `test/netcode-loop.test.ts` exists to keep it fixed.
    if (ackedTick <= this.lastAckedTick) return;
    this.lastAckedTick = ackedTick;

    const sx = dequantizePosXZ(block.qx);
    const sy = dequantizePosY(block.qy);
    const sz = dequantizePosXZ(block.qz);

    // Find what we predicted for that tick, if we still have it.
    let idx = -1;
    for (let i = 0; i < this.history.length; i++) {
      if (this.history[i]!.tick === ackedTick) {
        idx = i;
        break;
      }
    }

    let error = Number.POSITIVE_INFINITY;
    if (idx !== -1) {
      const predicted = this.history[idx]!.state;
      const dx = sx - predicted.x;
      const dy = sy - predicted.y;
      const dz = sz - predicted.z;
      error = Math.sqrt(dx * dx + dy * dy + dz * dz);
      this.stats.lastErrorM = error;
      if (error > this.stats.worstErrorM) this.stats.worstErrorM = error;
    } else {
      // Nothing to compare against — we just joined, or a stall left the server
      // acking a tick we no longer hold. Take the server's word for it.
      this.stats.adoptions++;
    }

    // Retire only what the server has actually consumed. Commands NEWER than
    // the ack are still in flight and must survive: dropping them means the
    // player's most recent input is silently thrown away, and — because the
    // next ack then names a tick we no longer have — the next snapshot adopts
    // too, and the next, forever. That cascade was 593 adoptions in 600 ticks.
    let retire = 0;
    while (retire < this.history.length && this.history[retire]!.tick <= ackedTick) retire++;
    this.history.splice(0, retire);

    if (idx !== -1 && error <= CORRECTION_THRESHOLD_M) return;
    if (idx !== -1) this.stats.corrections++;

    // Remember where we were rendering, so the correction can be absorbed
    // visually instead of teleporting the camera.
    const beforeX = this.state.x;
    const beforeY = this.state.y;
    const beforeZ = this.state.z;

    this.adoptServerState(block, sx, sy, sz);

    // Replay every command the server has not consumed yet.
    for (let i = 0; i < this.history.length; i++) {
      const h = this.history[i]!;
      stepCharacter(this.state, wireToCommand(h.tick, h.cmd, scratchCmd), this.world);
      copyCharacterState(this.state, h.state);
      this.stats.replayedCommands++;
    }
    copyCharacterState(this.state, this.prevState);

    const offX = beforeX - this.state.x;
    const offY = beforeY - this.state.y;
    const offZ = beforeZ - this.state.z;
    if (Math.sqrt(offX * offX + offY * offY + offZ * offZ) < SNAP_THRESHOLD_M) {
      this.offsetX += offX;
      this.offsetY += offY;
      this.offsetZ += offZ;
    } else {
      this.offsetX = 0;
      this.offsetY = 0;
      this.offsetZ = 0;
    }
  }

  private adoptServerState(block: LocalBlock, sx: number, sy: number, sz: number): void {
    this.state.x = sx;
    this.state.y = sy;
    this.state.z = sz;
    this.state.vx = dequantizeVel(block.qvx);
    this.state.vy = dequantizeVel(block.qvy);
    this.state.vz = dequantizeVel(block.qvz);
    // Yaw/pitch stay client-owned in M0: the player is looking where they are
    // looking, and the server has not applied recoil yet. From M1 the server's
    // yaw is authoritative because recoil is server-applied, and this becomes
    // an assignment from the block.
    this.state.flags = block.stateFlags;
    copyCharacterState(this.state, this.prevState);
  }

  /** Decay the visual correction offset. Called once per rendered frame. */
  decayOffset(dtSeconds: number): void {
    const k = Math.exp(-SMOOTHING_PER_SEC * dtSeconds);
    this.offsetX *= k;
    this.offsetY *= k;
    this.offsetZ *= k;
    if (Math.abs(this.offsetX) < 1e-4) this.offsetX = 0;
    if (Math.abs(this.offsetY) < 1e-4) this.offsetY = 0;
    if (Math.abs(this.offsetZ) < 1e-4) this.offsetZ = 0;
  }

  get unackedCommands(): number {
    return this.history.length;
  }
}
