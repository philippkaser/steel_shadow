/**
 * What a player is carrying: one primary, one secondary, and which is up.
 *
 * THE ONE IMPLEMENTATION, for the same reason `weapons.ts` and `movement.ts`
 * are. A swap changes what the next trigger pull does, so both sides have to
 * agree on the tick it lands — and it is the single easiest thing in the game
 * to get one tick apart, because it is driven by an edge rather than by a level.
 *
 * ── Why the swap is a raise and not a holster-then-draw ──────────────────────
 *
 * The obvious model is two timers: put the old weapon away over `holsterTicks`,
 * then bring the new one up over `drawTicks`, with the switch at the boundary.
 * It is also two integers on the wire, two things reconciliation has to rewind,
 * and one extra state ("neither weapon is up") that every consumer — HUD,
 * viewmodel, audio, the flags — has to learn about.
 *
 * What it buys is a beat where the screen shows a gun going down. That beat is
 * worth having, so it is kept, but as part of the RAISE: the active slot flips
 * on the tick of the input and the new weapon is unusable for its own
 * `raiseTicks`, during which the viewmodel animates up from below frame. One
 * integer, one state, and the player cannot tell the difference — what they can
 * tell is that the railgun takes 0.6 s to come up and the sidearm takes 0.2 s,
 * which is the thing the mechanic is actually for.
 *
 * ── The one rule that is not about timing ────────────────────────────────────
 *
 * A live beam cannot be stowed (`canStow`). Committing to the ARC-90's discharge
 * means committing to it, and being able to duck out of the commitment by
 * tapping `2` would delete the only cost the weapon has.
 */

import {
  SLOT_COUNT,
  weaponById,
  type WeaponConfig,
} from "../config/content.ts";
import { BUTTON, STATE } from "./constants.ts";
import type { CharacterState, Command } from "./movement.ts";
import {
  applyWeaponFlags,
  canStow,
  copyWeaponState,
  createWeaponState,
  equipWeapon,
  stepWeapon,
  stowWeapon,
  type FiredShot,
  type WeaponState,
  type WeaponStepResult,
} from "./weapons.ts";

export interface LoadoutState {
  /** 0 primary, 1 secondary. Indexes `slots`. */
  activeSlot: number;
  readonly slots: WeaponState[];
  /** Ticks before the active weapon may be used. Counts down. */
  raiseTicks: number;
  /**
   * Previous tick's buttons, for the swap edge.
   *
   * The loadout keeps its own copy rather than reading the active weapon's,
   * because `stowWeapon` deliberately clears that one — so a swap would see a
   * held key as a fresh press and the player would ping-pong between slots for
   * as long as they held it.
   */
  lastButtons: number;
}

/** What one loadout step produced. The weapon's result, plus the swap. */
export interface LoadoutStepResult extends WeaponStepResult {
  /** Slot swapped TO this tick, or -1. */
  swappedTo: number;
}

export function createLoadoutState(): LoadoutState {
  return {
    activeSlot: 0,
    slots: Array.from({ length: SLOT_COUNT }, () => createWeaponState()),
    raiseTicks: 0,
    lastButtons: 0,
  };
}

export function createLoadoutStepResult(): LoadoutStepResult {
  return {
    shotCount: 0,
    reloadPhase: -1,
    dryFire: false,
    beamStarted: false,
    beamEnded: false,
    burstStarted: false,
    swappedTo: -1,
  };
}

export function copyLoadoutState(src: LoadoutState, dst: LoadoutState): LoadoutState {
  dst.activeSlot = src.activeSlot;
  dst.raiseTicks = src.raiseTicks;
  dst.lastButtons = src.lastButtons;
  for (let i = 0; i < SLOT_COUNT; i++) copyWeaponState(src.slots[i]!, dst.slots[i]!);
  return dst;
}

/**
 * Issue a loadout. Shared by the server's spawn path and the client's equip,
 * for exactly the reason `equipWeapon` is — see its comment. Two sides building
 * this separately once cost a permanent correction loop over a single integer.
 *
 * An empty slot is legal and is represented by a weapon with config id 0: a
 * player who only has a sidearm should be able to carry only a sidearm rather
 * than being issued a rifle they did not ask for.
 */
export function equipLoadout(
  l: LoadoutState,
  configs: readonly (WeaponConfig | null)[],
  seed: number,
  activeSlot = 0,
): LoadoutState {
  for (let i = 0; i < SLOT_COUNT; i++) {
    const cfg = configs[i] ?? null;
    const s = l.slots[i]!;
    if (cfg === null) {
      // Zeroed rather than left alone: a respawn re-equips, and a stale weapon
      // in a slot the new loadout does not fill is a gun the player can swap to
      // and fire.
      equipWeaponEmpty(s, seed);
      continue;
    }
    equipWeapon(s, cfg, seed);
  }
  l.activeSlot = hasWeapon(l, activeSlot) ? activeSlot : firstFilledSlot(l);
  // Issued READY, not raising: spawning already costs the player everything
  // else, and a rifle that cannot be fired for the first half-second of a life
  // is a punishment for having been killed.
  l.raiseTicks = 0;
  l.lastButtons = 0;
  return l;
}

function equipWeaponEmpty(s: WeaponState, seed: number): void {
  s.configId = 0;
  s.seed = seed;
  s.ammoMag = 0;
  s.ammoReserve = 0;
  s.fireCreditQ8 = 0;
  s.shotIndex = 0;
  s.shotSeq = 0;
  s.lastFireTick = -1000;
  s.reloadEndTick = 0;
  s.ventEndTick = 0;
  s.bloom = 0;
  s.lastButtons = 0;
  s.burstRemaining = 0;
  s.charge = 0;
  s.beamActive = false;
}

export function hasWeapon(l: LoadoutState, slot: number): boolean {
  const s = l.slots[slot];
  return s !== undefined && s.configId !== 0;
}

function firstFilledSlot(l: LoadoutState): number {
  for (let i = 0; i < SLOT_COUNT; i++) if (hasWeapon(l, i)) return i;
  return 0;
}

export function activeWeapon(l: LoadoutState): WeaponState {
  return l.slots[l.activeSlot]!;
}

/** Config of the weapon currently up, or undefined if the slot is empty. */
export function activeConfig(l: LoadoutState): WeaponConfig | undefined {
  return weaponById(activeWeapon(l).configId);
}

export function configForSlot(l: LoadoutState, slot: number): WeaponConfig | undefined {
  const s = l.slots[slot];
  return s === undefined ? undefined : weaponById(s.configId);
}

/**
 * Which slot the command is asking for, or -1 for "no request".
 *
 * Three inputs, one answer: `Slot1`/`Slot2` name a slot outright, `Swap` means
 * "the other one". All three are edges — holding a key must not re-request the
 * swap every tick, or a player who leans on `Q` never finishes raising anything.
 */
function requestedSlot(l: LoadoutState, buttons: number, prevButtons: number): number {
  const edge = (bit: number): boolean =>
    (buttons & (1 << bit)) !== 0 && (prevButtons & (1 << bit)) === 0;
  if (edge(BUTTON.Slot1)) return 0;
  if (edge(BUTTON.Slot2)) return 1;
  if (edge(BUTTON.Swap)) return l.activeSlot === 0 ? 1 : 0;
  return -1;
}

const stepScratch = createLoadoutStepResult();

/**
 * Advance a whole loadout by one tick.
 *
 * `char` is not mutated here, exactly as in `stepWeapon` — the caller decides
 * when the flags are folded in, by calling `applyLoadoutFlags`.
 */
export function stepLoadout(
  l: LoadoutState,
  cmd: Command,
  char: CharacterState,
  eyeY: number,
  tick: number,
  out: FiredShot[],
  result: LoadoutStepResult,
): LoadoutStepResult {
  result.swappedTo = -1;

  // A dead player swaps nothing, for the same reason their trigger does
  // nothing: the client predicts death from a replicated flag, and a swap the
  // server refuses is a magazine disagreement that never resolves.
  const buttons = (char.flags & STATE.Downed) !== 0 ? 0 : cmd.buttons;
  const prevButtons = l.lastButtons;
  l.lastButtons = buttons;

  if (l.raiseTicks > 0) l.raiseTicks--;

  const want = requestedSlot(l, buttons, prevButtons);
  if (
    want >= 0 &&
    want !== l.activeSlot &&
    hasWeapon(l, want) &&
    canStow(activeWeapon(l))
  ) {
    stowWeapon(activeWeapon(l));
    l.activeSlot = want;
    l.raiseTicks = weaponById(l.slots[want]!.configId)?.raiseTicks ?? 0;
    result.swappedTo = want;
  }

  const cfg = activeConfig(l);
  if (cfg === undefined) {
    // An empty hand. Everything a step would produce is nothing, but the
    // result still has to be cleared or the caller replays last tick's shots.
    result.shotCount = 0;
    result.reloadPhase = -1;
    result.dryFire = false;
    result.beamStarted = false;
    result.beamEnded = false;
    result.burstStarted = false;
    return result;
  }

  stepWeapon(
    activeWeapon(l),
    cmd,
    cfg,
    char,
    eyeY,
    tick,
    out,
    stepScratch,
    l.raiseTicks,
  );
  result.shotCount = stepScratch.shotCount;
  result.reloadPhase = stepScratch.reloadPhase;
  result.dryFire = stepScratch.dryFire;
  result.beamStarted = stepScratch.beamStarted;
  result.beamEnded = stepScratch.beamEnded;
  result.burstStarted = stepScratch.burstStarted;
  return result;
}

/** Fold the active weapon's contribution into the replicated state flags. */
export function applyLoadoutFlags(char: CharacterState, l: LoadoutState, tick: number): void {
  applyWeaponFlags(char, activeWeapon(l), tick, l.raiseTicks);
}
