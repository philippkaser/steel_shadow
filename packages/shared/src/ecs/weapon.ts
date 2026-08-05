/**
 * The bridge between ECS storage and the sim's `WeaponState` struct.
 *
 * Exactly the same shape and exactly the same reason as `ecs/character.ts`: the
 * component arrays are the storage of record, the struct is what prediction
 * snapshots and replays, and this file is the only place that copies between
 * them — so there is still one definition of what a weapon's state is.
 */

import type { WeaponState } from "../sim/weapons.ts";
import { WeaponSlot } from "./components.ts";

export function readWeapon(eid: number, out: WeaponState): WeaponState {
  out.configId = WeaponSlot.configId[eid]!;
  out.ammoMag = WeaponSlot.ammoMag[eid]!;
  out.ammoReserve = WeaponSlot.ammoReserve[eid]!;
  out.fireCreditQ8 = WeaponSlot.fireCreditQ8[eid]!;
  out.shotIndex = WeaponSlot.shotIndex[eid]!;
  out.shotSeq = WeaponSlot.shotSeq[eid]!;
  out.lastFireTick = WeaponSlot.lastFireTick[eid]!;
  out.reloadEndTick = WeaponSlot.reloadEndTick[eid]!;
  out.bloom = WeaponSlot.bloom[eid]!;
  out.lastButtons = WeaponSlot.lastButtons[eid]!;
  out.seed = WeaponSlot.seed[eid]!;
  return out;
}

export function writeWeapon(eid: number, src: WeaponState): void {
  WeaponSlot.configId[eid] = src.configId;
  WeaponSlot.ammoMag[eid] = src.ammoMag;
  WeaponSlot.ammoReserve[eid] = src.ammoReserve;
  WeaponSlot.fireCreditQ8[eid] = src.fireCreditQ8;
  WeaponSlot.shotIndex[eid] = src.shotIndex;
  WeaponSlot.shotSeq[eid] = src.shotSeq;
  WeaponSlot.lastFireTick[eid] = src.lastFireTick;
  WeaponSlot.reloadEndTick[eid] = src.reloadEndTick;
  WeaponSlot.bloom[eid] = src.bloom;
  WeaponSlot.lastButtons[eid] = src.lastButtons;
  WeaponSlot.seed[eid] = src.seed;
}
