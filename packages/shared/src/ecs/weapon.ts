/**
 * The bridge between ECS storage and the sim's `LoadoutState` struct.
 *
 * Exactly the same shape and exactly the same reason as `ecs/character.ts`: the
 * component arrays are the storage of record, the struct is what prediction
 * snapshots and replays, and this file is the only place that copies between
 * them — so there is still one definition of what a weapon's state is.
 *
 * It is also the only place that knows a loadout is stored as two components
 * plus a header. Everything above it addresses a slot by index.
 */

import { SLOT_COUNT } from "../config/content.ts";
import type { LoadoutState } from "../sim/loadout.ts";
import type { WeaponState } from "../sim/weapons.ts";
import { Loadout, WeaponSlot, WeaponSlotB } from "./components.ts";

/** Slot index → component. Index, never a branch, so adding a third is one line. */
const WEAPON_SLOT_STORES = [WeaponSlot, WeaponSlotB] as const;

export function readWeaponSlot(eid: number, slot: number, out: WeaponState): WeaponState {
  const W = WEAPON_SLOT_STORES[slot]!;
  out.configId = W.configId[eid]!;
  out.ammoMag = W.ammoMag[eid]!;
  out.ammoReserve = W.ammoReserve[eid]!;
  out.fireCreditQ8 = W.fireCreditQ8[eid]!;
  out.shotIndex = W.shotIndex[eid]!;
  out.shotSeq = W.shotSeq[eid]!;
  out.lastFireTick = W.lastFireTick[eid]!;
  out.reloadEndTick = W.reloadEndTick[eid]!;
  out.ventEndTick = W.ventEndTick[eid]!;
  out.bloom = W.bloom[eid]!;
  out.lastButtons = W.lastButtons[eid]!;
  out.burstRemaining = W.burstRemaining[eid]!;
  out.charge = W.charge[eid]!;
  out.beamActive = W.beamActive[eid]! !== 0;
  out.seed = W.seed[eid]!;
  return out;
}

export function writeWeaponSlot(eid: number, slot: number, src: WeaponState): void {
  const W = WEAPON_SLOT_STORES[slot]!;
  W.configId[eid] = src.configId;
  W.ammoMag[eid] = src.ammoMag;
  W.ammoReserve[eid] = src.ammoReserve;
  W.fireCreditQ8[eid] = src.fireCreditQ8;
  W.shotIndex[eid] = src.shotIndex;
  W.shotSeq[eid] = src.shotSeq;
  W.lastFireTick[eid] = src.lastFireTick;
  W.reloadEndTick[eid] = src.reloadEndTick;
  W.ventEndTick[eid] = src.ventEndTick;
  W.bloom[eid] = src.bloom;
  W.lastButtons[eid] = src.lastButtons;
  W.burstRemaining[eid] = src.burstRemaining;
  W.charge[eid] = src.charge;
  W.beamActive[eid] = src.beamActive ? 1 : 0;
  W.seed[eid] = src.seed;
}

export function readLoadout(eid: number, out: LoadoutState): LoadoutState {
  out.activeSlot = Loadout.activeSlot[eid]!;
  out.raiseTicks = Loadout.raiseTicks[eid]!;
  out.lastButtons = Loadout.lastButtons[eid]!;
  for (let i = 0; i < SLOT_COUNT; i++) readWeaponSlot(eid, i, out.slots[i]!);
  return out;
}

export function writeLoadout(eid: number, src: LoadoutState): void {
  Loadout.activeSlot[eid] = src.activeSlot;
  Loadout.raiseTicks[eid] = src.raiseTicks;
  Loadout.lastButtons[eid] = src.lastButtons;
  for (let i = 0; i < SLOT_COUNT; i++) writeWeaponSlot(eid, i, src.slots[i]!);
}
