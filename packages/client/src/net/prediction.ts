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
  activeConfig,
  activeWeapon,
  applyLoadoutFlags,
  copyCharacterState,
  copyLoadoutState,
  createCharacterState,
  createFiredShot,
  createLoadoutState,
  createLoadoutStepResult,
  dequantizeMoveAxis,
  dequantizePitch,
  equipLoadout,
  SERVER_OWNED_STATE,
  SLOT_COUNT,
  WEAPON_PHASE,
  dequantizeYaw,
  eyeHeight,
  stepCharacter,
  stepLoadout,
  weaponById,
  type CharacterState,
  type CollisionWorld,
  type Command,
  type FiredShot,
  type LoadoutState,
  type LoadoutStepResult,
  type LocalBlock,
  type WeaponConfig,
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
  /** Loadout after the same command, so a replay reproduces the burst. */
  loadout: LoadoutState;
}

export interface ReconcileStats {
  corrections: number;
  lastErrorM: number;
  worstErrorM: number;
  replayedCommands: number;
  /**
   * Times the server's magazine disagreed with what we predicted for that tick.
   *
   * Should be 0 on a healthy connection. Anything sustained means commands are
   * being lost on the way up, and it is felt as rounds that do not come out.
   */
  ammoCorrections: number;
  /**
   * Times we threw our prediction away and took the server's state wholesale,
   * because the acked tick was not in our history. Should be 1 (the join) for a
   * whole session. Anything more means the input pipeline is broken somewhere,
   * and it is felt as the player being yanked around.
   */
  adoptions: number;
}

const scratchCmd: Command = {
  tick: 0,
  buttons: 0,
  moveX: 0,
  moveY: 0,
  yaw: 0,
  pitch: 0,
  subtick: 0,
};

/** Shots one predicted tick may produce. Matches MAX_SHOTS_PER_TICK in the sim. */
const shotBuffer: FiredShot[] = Array.from({ length: 4 }, createFiredShot);
const weaponResult: LoadoutStepResult = createLoadoutStepResult();
/** Holds the acked tick's loadout across the history trim. */
const loadoutAtAckScratch: LoadoutState = createLoadoutState();

/**
 * What the client does with a locally-predicted shot.
 *
 * Fired ONLY from `predict`, never from a reconciliation replay: the flash and
 * the tracer already played when the command was first simulated, and playing
 * them again because a correction re-ran the tick would double every muzzle
 * event on a lossy connection.
 */
export type ShotSink = (shot: FiredShot, tick: number, cfg: WeaponConfig) => void;

/**
 * Reloads, swaps, dry fires and the beam's two edges, so the HUD, the audio and
 * the viewmodel can react without polling.
 */
export type WeaponEventSink = (result: LoadoutStepResult, tick: number) => void;

function wireToCommand(tick: number, c: WireCommand, out: Command): Command {
  out.tick = tick;
  out.buttons = c.buttons;
  out.moveX = dequantizeMoveAxis(c.qMoveX);
  out.moveY = dequantizeMoveAxis(c.qMoveY);
  out.yaw = dequantizeYaw(c.qYaw);
  out.pitch = dequantizePitch(c.qPitch);
  out.subtick = c.subtick;
  return out;
}

export class Prediction {
  /** Authoritative-plus-prediction state, at the latest simulated tick. */
  readonly state = createCharacterState();
  /** State at the previous tick, for render-time interpolation between ticks. */
  readonly prevState = createCharacterState();
  /**
   * Predicted loadout: both weapons, which is up, and how far into the raise.
   *
   * Predicted for the same reason movement is: waiting for the server to say
   * "yes, you fired" costs a full round trip, and a gun that responds in 80 ms
   * is a gun that feels broken. Everything in `LoadoutState` is derived from
   * the command stream, so a replay reproduces it exactly — ammo included,
   * which is why a correction never invents or loses a round.
   *
   * The SWAP is predicted too, and it has to be for the same reason: a weapon
   * change that waited for an ack would put a round trip between the key and
   * the gun moving, which is the single most obvious latency a shooter has.
   */
  readonly loadout = createLoadoutState();

  /**
   * Called when the equipped loadout changes, so the client can rebind the
   * weapon-owned feel numbers and swap the viewmodel. Not a per-frame path:
   * this fires on a join, a respawn and a dev re-issue, and nowhere else.
   */
  onLoadoutChanged: (() => void) | null = null;

  /** The config currently up, or null when the hands are empty. */
  get weaponConfig(): WeaponConfig | null {
    return activeConfig(this.loadout) ?? null;
  }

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
    ammoCorrections: 0,
    adoptions: 0,
  };

  private readonly history: HistoryEntry[] = [];

  /**
   * Newest client tick we have already reconciled against. Snapshots repeating
   * an ack we have seen carry no new information about our own state, and
   * acting on one is the single worst thing this class can do — see reconcile().
   */
  private lastAckedTick = -1;

  constructor(
    private readonly world: CollisionWorld,
    private readonly onShot: ShotSink | null = null,
    private readonly onWeaponEvent: WeaponEventSink | null = null,
  ) {}

  /**
   * Equip a loadout, and seed the deterministic cone.
   *
   * Shared with the server's `Room.equipLoadoutFor`. It must be: the two sides
   * once initialised weapon state separately and disagreed about a single
   * integer, which was enough to desynchronise every firing player.
   *
   * Driven from the LOCAL BLOCK rather than from `S_WELCOME`, because the
   * loadout can change mid-raid — a respawn, the dev picker, M4's stash — and
   * a client told once at the handshake would go on predicting with the wrong
   * rate of fire for the rest of the match. See `syncLoadout`.
   */
  equip(configs: readonly (WeaponConfig | null)[], seed: number, activeSlot = 0): void {
    equipLoadout(this.loadout, configs, seed, activeSlot);
    this.onLoadoutChanged?.();
  }

  /** Per-raid cone seed, from `S_WELCOME`. Kept so a re-equip can reuse it. */
  weaponSeed = 0;

  /**
   * Re-equip if the server says we are carrying something different.
   *
   * Compares CONFIG IDS, not ammo: ammo diverging is ordinary and is handled by
   * reconciliation, but a different weapon in a slot is a new gun and every
   * derived number — magazine size, rate of fire, the whole feel block — has to
   * be rebuilt from it. Returns true when it re-equipped, so the caller knows
   * the ammo it is about to adopt belongs to a weapon that was just issued.
   */
  private syncLoadout(block: LocalBlock): boolean {
    let changed = false;
    for (let i = 0; i < SLOT_COUNT; i++) {
      if (this.loadout.slots[i]!.configId !== block.slotConfigIds[i]!) changed = true;
    }
    if (!changed) return false;
    const configs: (WeaponConfig | null)[] = [];
    for (let i = 0; i < SLOT_COUNT; i++) {
      configs.push(weaponById(block.slotConfigIds[i]!) ?? null);
    }
    this.equip(configs, this.weaponSeed, block.activeSlot);
    return true;
  }

  /**
   * Forget the acked-tick history, for a re-insertion (a join, or a map change).
   *
   * `lastAckedTick` is the trap. The server restarts its per-client tick
   * counter when it re-welcomes, so its next ack is 1 — and `reconcile` ignores
   * any ack that is not newer than the last one it folded in. A client holding
   * 5000 from the previous map would discard every ack the new one sent and
   * stand frozen in a room it could not leave, which is the same shape as the
   * bug that made a map change unusable in the first place.
   *
   * Position is deliberately NOT set here: the first snapshot from the new map
   * has no matching history entry, so `reconcile` adopts the server's state
   * wholesale, which is exactly right.
   */
  reinsert(): void {
    this.history.length = 0;
    this.lastAckedTick = -1;
    this.offsetX = 0;
    this.offsetY = 0;
    this.offsetZ = 0;
    this.state.devFlags = 0;
  }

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
    const command = wireToCommand(tick, cmd, scratchCmd);
    stepCharacter(this.state, command, this.world);
    this.stepWeaponFor(command, tick, true);

    this.history.push({
      tick,
      cmd,
      state: copyCharacterState(this.state, createCharacterState()),
      loadout: copyLoadoutState(this.loadout, createLoadoutState()),
    });
    if (this.history.length > MAX_HISTORY) this.history.shift();
  }

  private stepWeaponFor(command: Command, tick: number, emit: boolean): void {
    stepLoadout(
      this.loadout,
      command,
      this.state,
      eyeHeight(this.state.flags),
      tick,
      shotBuffer,
      weaponResult,
    );
    applyLoadoutFlags(this.state, this.loadout, tick);
    if (!emit) return;
    // The config is read AFTER the step, because a command that swaps and fires
    // resolves the swap first — see `Room.stepClientLoadout`, which has to make
    // the same call for the same reason.
    const cfg = activeConfig(this.loadout);
    if (this.onShot !== null && cfg !== undefined) {
      for (let i = 0; i < weaponResult.shotCount; i++) this.onShot(shotBuffer[i]!, tick, cfg);
    }
    if (
      this.onWeaponEvent !== null &&
      (weaponResult.reloadPhase >= 0 ||
        weaponResult.dryFire ||
        weaponResult.swappedTo >= 0 ||
        weaponResult.beamStarted ||
        weaponResult.beamEnded ||
        weaponResult.burstStarted)
    ) {
      this.onWeaponEvent(weaponResult, tick);
    }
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

    // Are we even holding what the server thinks we are? This is checked BEFORE
    // anything compares ammo, because after a re-equip every magazine in the
    // history belongs to a weapon that is no longer in that slot, and comparing
    // against it would report a divergence on a tick where nothing was wrong.
    const reEquipped = this.syncLoadout(block);

    // Server-owned state bits come across on every fresh ack, not only when a
    // correction happens to carry them. Death is the case that matters: nothing
    // in the command stream implies it, so a player killed while standing still
    // would never diverge, never be corrected, and therefore never learn — they
    // would keep predicting as a live player against a server that has frozen
    // them, and the HUD would still say they were fine.
    this.state.flags =
      (this.state.flags & ~SERVER_OWNED_STATE) | (block.stateFlags & SERVER_OWNED_STATE);
    // Dev powers arrive the same way and for the same reason: nothing in the
    // command stream says "you are now noclipping", so the client has to be
    // told, every ack, or it predicts walking while the server flies.
    this.state.devFlags = block.devFlags;
    copyCharacterState(this.state, this.prevState);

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
    let ammoDiverged = false;
    if (idx !== -1) {
      const predicted = this.history[idx]!.state;
      const dx = sx - predicted.x;
      const dy = sy - predicted.y;
      const dz = sz - predicted.z;
      error = Math.sqrt(dx * dx + dy * dy + dz * dz);
      this.stats.lastErrorM = error;
      if (error > this.stats.worstErrorM) this.stats.worstErrorM = error;

      // Ammo is compared against what we predicted FOR THAT TICK, not against
      // what we hold now. The two are different by every round fired since,
      // and treating the ack's magazine as current hands the player those
      // rounds back — a burst that should have run dry keeps going, and the
      // divergence compounds for the rest of the raid.
      // Only when a weapon is actually equipped. A client that has not been
      // told what it is holding has no opinion about ammo, and comparing its
      // zeroed magazine against the server's would force a correction — and
      // therefore a position adopt — on every single tick.
      //
      // A re-equip skips the comparison entirely: it has just overwritten the
      // live loadout with a freshly issued one, so "we disagree" is guaranteed
      // and meaningless. The adopt below then takes the server's ammo, which is
      // what a freshly issued loadout should have anyway.
      if (!reEquipped && this.weaponConfig !== null) {
        const predicted = this.history[idx]!.loadout;
        const predictedWeapon = predicted.slots[predicted.activeSlot]!;
        ammoDiverged =
          predicted.activeSlot !== block.activeSlot ||
          predicted.raiseTicks !== block.raiseTicks ||
          predictedWeapon.fireCreditQ8 !== block.fireCreditQ8 ||
          predictedWeapon.shotIndex !== block.shotIndex ||
          predictedWeapon.shotSeq !== block.shotSeq ||
          predictedWeapon.burstRemaining !== (block.weaponPhase & WEAPON_PHASE.BurstMask) ||
          predictedWeapon.beamActive !== ((block.weaponPhase & WEAPON_PHASE.BeamActive) !== 0) ||
          predictedWeapon.charge !== block.charge;
        // BOTH magazines. The stowed one cannot change while it is stowed, so
        // in the healthy case this is free — but a swap is exactly when a
        // disagreement about it would surface, and surfacing it one swap late
        // means the player fires a magazine that does not exist.
        for (let i = 0; i < SLOT_COUNT && !ammoDiverged; i++) {
          const w = predicted.slots[i]!;
          if (w.ammoMag !== block.slotAmmoMag[i]! || w.ammoReserve !== block.slotAmmoReserve[i]!) {
            ammoDiverged = true;
          }
        }
        if (ammoDiverged) this.stats.ammoCorrections++;
      }

      // The health-pack inventory diverging is the same class of problem as the
      // magazine diverging: the client would go on believing it can start a
      // channel it cannot afford, and the disagreement never resolves itself
      // because nothing else in the command stream mentions packs. A pickup the
      // client could not predict is exactly how it happens.
      {
        const predictedChar = this.history[idx]!.state;
        if (
          predictedChar.healthPacks !== block.healthPacks ||
          predictedChar.healTicks !== block.healTicks
        ) {
          ammoDiverged = true;
        }
      }
    } else {
      // Nothing to compare against — we just joined, or a stall left the server
      // acking a tick we no longer hold. Take the server's word for it.
      this.stats.adoptions++;
    }

    // Snapshot the acked tick's loadout before the history is trimmed — the
    // replay needs somewhere to start from.
    const loadoutAtAck =
      idx !== -1 && !reEquipped
        ? copyLoadoutState(this.history[idx]!.loadout, loadoutAtAckScratch)
        : null;

    // Retire only what the server has actually consumed. Commands NEWER than
    // the ack are still in flight and must survive: dropping them means the
    // player's most recent input is silently thrown away, and — because the
    // next ack then names a tick we no longer have — the next snapshot adopts
    // too, and the next, forever. That cascade was 593 adoptions in 600 ticks.
    let retire = 0;
    while (retire < this.history.length && this.history[retire]!.tick <= ackedTick) retire++;
    this.history.splice(0, retire);

    if (idx !== -1 && error <= CORRECTION_THRESHOLD_M && !ammoDiverged && !reEquipped) return;
    if (idx !== -1 && error > CORRECTION_THRESHOLD_M) this.stats.corrections++;

    // Remember where we were rendering, so the correction can be absorbed
    // visually instead of teleporting the camera.
    const beforeX = this.state.x;
    const beforeY = this.state.y;
    const beforeZ = this.state.z;

    // The loadout rewinds with the position. `idx` has already been retired
    // from the history above, so the snapshot of it is taken before the splice.
    this.adoptServerState(block, sx, sy, sz);
    this.adoptLoadout(block, loadoutAtAck);

    // Replay every command the server has not consumed yet. The weapon replays
    // with it: a burst that spanned the correction must come out with the same
    // ammo count and the same spray index, or the next shot goes somewhere the
    // server did not put it.
    for (let i = 0; i < this.history.length; i++) {
      const h = this.history[i]!;
      const command = wireToCommand(h.tick, h.cmd, scratchCmd);
      stepCharacter(this.state, command, this.world);
      this.stepWeaponFor(command, h.tick, false);
      copyCharacterState(this.state, h.state);
      copyLoadoutState(this.loadout, h.loadout);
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
    // The heal channel and the pack count come back with the position, at the
    // acked tick, and the replay below re-runs any commands newer than it. The
    // client can predict the channel — every input to it is in the command
    // stream — but it cannot predict a PICKUP, so this is the only way a pack
    // it just walked over ever reaches it.
    this.state.healthPacks = block.healthPacks;
    this.state.healTicks = block.healTicks;
    copyCharacterState(this.state, this.prevState);
  }

  /**
   * Take the server's word on the loadout, at the acked tick.
   *
   * Ammo is the one part of weapon state that CAN legitimately diverge: the
   * server refuses a shot the client predicted, because a command never
   * arrived or because it had us dead at the time. Everything else — fire
   * credit, spray index, bloom — is a pure function of the command stream and
   * needs no correction.
   *
   * Crucially this rewinds the whole loadout to the acked tick and lets the
   * replay below carry it forward again, exactly as it does for position.
   * Assigning the server's magazine to the CURRENT state instead would credit
   * the player with every round fired in the intervening latency.
   *
   * The ACTIVE SLOT is adopted for the same reason death is (`SERVER_OWNED_
   * STATE`): a swap the server refused — because the command was lost, or
   * because it had us mid-beam and unable to stow — leaves the two holding
   * different guns, and nothing in the command stream would ever say so again.
   */
  private adoptLoadout(block: LocalBlock, atTick: LoadoutState | null): void {
    if (atTick !== null) copyLoadoutState(atTick, this.loadout);
    this.loadout.activeSlot = block.activeSlot;
    this.loadout.raiseTicks = block.raiseTicks;
    for (let i = 0; i < SLOT_COUNT; i++) {
      const w = this.loadout.slots[i]!;
      w.ammoMag = block.slotAmmoMag[i]!;
      w.ammoReserve = block.slotAmmoReserve[i]!;
    }
    const active = activeWeapon(this.loadout);
    // The fire-rate accumulator and the spray index come across too. Adopting
    // the magazine without them is what made this oscillate: the client would
    // agree on the round count and then fire the NEXT one on a different tick,
    // diverge again, and correct again, forever.
    active.fireCreditQ8 = block.fireCreditQ8;
    active.shotIndex = block.shotIndex;
    // And the monotonic counter, which keys the random cone: a client replaying
    // from a different `shotSeq` draws its tracer down a different line from
    // the one the server resolved the hit along.
    active.shotSeq = block.shotSeq;
    // The burst's unspent rounds and the beam's charge. Same argument as the
    // fire credit, one level up: agreeing about the magazine and disagreeing
    // about whether the amp is about to discharge is not agreement.
    active.burstRemaining = block.weaponPhase & WEAPON_PHASE.BurstMask;
    active.beamActive = (block.weaponPhase & WEAPON_PHASE.BeamActive) !== 0;
    active.charge = block.charge;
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
