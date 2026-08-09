/**
 * The lag-compensation hitbox history.
 *
 * `docs/architecture.md` §4 is emphatic about what this is NOT: it is not a
 * rewound Rapier world. Re-inserting colliders and re-broadphasing per shot at
 * 8 players × 30 Hz is a cost we cannot pay and cannot make deterministic. It
 * is a flat ring of volumes and an analytic intersection, and that is all.
 *
 *   16 ticks × 64 entities × 3 volumes × 8 floats = 98 304 B  (~96 KB)
 *
 * 16 ticks is 533 ms of history against a 250 ms clamp — comfortable headroom
 * for jitter. 96 KB is nothing. Nothing here allocates after construction.
 *
 * Entities get a SLOT rather than being indexed by entity id: ids climb for the
 * life of a raid and a 4096-wide ring would be 6 MB of mostly-zero. A slot is
 * released when the entity dies, and the ring rows for it are invalidated so a
 * rewind cannot hit a corpse's stale volumes.
 */

import {
  ENTITY_FLOATS,
  HITBOX_VOLUMES,
  LAG_COMP_HISTORY_TICKS,
  LAG_COMP_MAX_TRACKED,
  VOLUME_ACTIVE,
  VOLUME_FLOATS,
  writeHitboxVolumes,
  type HitboxConfig,
} from "@steel/shared";

const ROW_FLOATS = LAG_COMP_MAX_TRACKED * ENTITY_FLOATS;

/** A rewound volume: a capsule segment plus a radius. */
export interface Volume {
  ax: number;
  ay: number;
  az: number;
  bx: number;
  by: number;
  bz: number;
  radius: number;
  active: boolean;
}

export function createVolume(): Volume {
  return { ax: 0, ay: 0, az: 0, bx: 0, by: 0, bz: 0, radius: 0, active: false };
}

export class HitboxHistory {
  private readonly volumes = new Float32Array(LAG_COMP_HISTORY_TICKS * ROW_FLOATS);
  /** Server tick each ring row currently holds, or -1 for never written. */
  private readonly rowTick = new Int32Array(LAG_COMP_HISTORY_TICKS).fill(-1);
  /** Entity in each slot, or 0. */
  private readonly slotEid = new Int32Array(LAG_COMP_MAX_TRACKED);
  private readonly slotOf = new Map<number, number>();

  private currentRow = -1;
  private currentTick = -1;

  /**
   * Give an entity a slot, or return the one it has.
   * -1 means the raid has more shootable entities than the history can hold —
   * the caller must treat that as "not lag-compensated" rather than as an error,
   * because dropping the entity would be worse than dropping its rewind.
   */
  track(eid: number): number {
    const existing = this.slotOf.get(eid);
    if (existing !== undefined) return existing;
    for (let slot = 0; slot < LAG_COMP_MAX_TRACKED; slot++) {
      if (this.slotEid[slot] === 0) {
        this.slotEid[slot] = eid;
        this.slotOf.set(eid, slot);
        // Wipe the slot's history: whatever the previous occupant left behind
        // is at the wrong place, and a rewind would happily shoot it.
        for (let row = 0; row < LAG_COMP_HISTORY_TICKS; row++) {
          const base = row * ROW_FLOATS + slot * ENTITY_FLOATS;
          for (let v = 0; v < HITBOX_VOLUMES; v++) {
            this.volumes[base + v * VOLUME_FLOATS + 7] = 0;
          }
        }
        return slot;
      }
    }
    return -1;
  }

  release(eid: number): void {
    const slot = this.slotOf.get(eid);
    if (slot === undefined) return;
    this.slotOf.delete(eid);
    this.slotEid[slot] = 0;
    for (let row = 0; row < LAG_COMP_HISTORY_TICKS; row++) {
      const base = row * ROW_FLOATS + slot * ENTITY_FLOATS;
      for (let v = 0; v < HITBOX_VOLUMES; v++) {
        this.volumes[base + v * VOLUME_FLOATS + 7] = 0;
      }
    }
  }

  /**
   * Open the row for `tick` and mark every volume in it absent.
   *
   * The clear is what makes a missing `record` mean "was not there", rather
   * than silently reusing whatever this row held 16 ticks ago — which is a
   * position half a second stale and would be shootable.
   */
  beginTick(tick: number): void {
    const row = ((tick % LAG_COMP_HISTORY_TICKS) + LAG_COMP_HISTORY_TICKS) % LAG_COMP_HISTORY_TICKS;
    this.currentRow = row;
    this.currentTick = tick;
    this.rowTick[row] = tick;
    const base = row * ROW_FLOATS;
    for (let slot = 0; slot < LAG_COMP_MAX_TRACKED; slot++) {
      const o = base + slot * ENTITY_FLOATS;
      for (let v = 0; v < HITBOX_VOLUMES; v++) this.volumes[o + v * VOLUME_FLOATS + 7] = 0;
    }
  }

  /** Write one entity's volumes into the open row. */
  record(
    eid: number,
    cfg: HitboxConfig,
    x: number,
    y: number,
    z: number,
    heightScale: number,
  ): void {
    if (this.currentRow < 0) return;
    const slot = this.slotOf.get(eid);
    if (slot === undefined) return;
    writeHitboxVolumes(
      cfg,
      x,
      y,
      z,
      heightScale,
      this.volumes,
      this.currentRow * ROW_FLOATS + slot * ENTITY_FLOATS,
    );
  }

  get tick(): number {
    return this.currentTick;
  }

  /** Slots currently in use, for iteration without touching the Map. */
  eidInSlot(slot: number): number {
    return this.slotEid[slot]!;
  }

  /**
   * Interpolate one entity's volume to a fractional tick.
   *
   * Returns false when the requested time is outside the ring or the entity was
   * not present at that time. "Outside the ring" is not an error case to
   * paper over: a client whose latency exceeds the history window must get its
   * shots resolved against the present, not against the oldest row we happen to
   * still hold, which would be an arbitrary half-second of advantage.
   */
  sample(slot: number, zone: number, tickFloat: number, out: Volume): boolean {
    const t0 = Math.floor(tickFloat);
    const t1 = t0 + 1;
    const alpha = tickFloat - t0;

    const a = this.rowFor(t0);
    const b = this.rowFor(t1);
    // Past the newest row (a shot from the future, or zero rewind) — clamp to
    // the present rather than refusing, since the present is a real sample.
    if (a < 0 && b < 0) return false;

    const oa = a >= 0 ? a * ROW_FLOATS + slot * ENTITY_FLOATS + zone * VOLUME_FLOATS : -1;
    const ob = b >= 0 ? b * ROW_FLOATS + slot * ENTITY_FLOATS + zone * VOLUME_FLOATS : -1;
    const aActive = oa >= 0 && this.volumes[oa + 7]! === VOLUME_ACTIVE;
    const bActive = ob >= 0 && this.volumes[ob + 7]! === VOLUME_ACTIVE;

    if (!aActive && !bActive) return false;
    if (!bActive) return this.copyRow(oa, out);
    if (!aActive) return this.copyRow(ob, out);

    const v = this.volumes;
    out.ax = v[oa]! + (v[ob]! - v[oa]!) * alpha;
    out.ay = v[oa + 1]! + (v[ob + 1]! - v[oa + 1]!) * alpha;
    out.az = v[oa + 2]! + (v[ob + 2]! - v[oa + 2]!) * alpha;
    out.bx = v[oa + 3]! + (v[ob + 3]! - v[oa + 3]!) * alpha;
    out.by = v[oa + 4]! + (v[ob + 4]! - v[oa + 4]!) * alpha;
    out.bz = v[oa + 5]! + (v[ob + 5]! - v[oa + 5]!) * alpha;
    out.radius = v[oa + 6]! + (v[ob + 6]! - v[oa + 6]!) * alpha;
    out.active = true;
    return true;
  }

  private copyRow(o: number, out: Volume): boolean {
    const v = this.volumes;
    out.ax = v[o]!;
    out.ay = v[o + 1]!;
    out.az = v[o + 2]!;
    out.bx = v[o + 3]!;
    out.by = v[o + 4]!;
    out.bz = v[o + 5]!;
    out.radius = v[o + 6]!;
    out.active = true;
    return true;
  }

  /** Ring row holding `tick`, or -1 if the ring has moved past it. */
  private rowFor(tick: number): number {
    if (tick < 0) return -1;
    const row = ((tick % LAG_COMP_HISTORY_TICKS) + LAG_COMP_HISTORY_TICKS) % LAG_COMP_HISTORY_TICKS;
    return this.rowTick[row] === tick ? row : -1;
  }

  /** Bytes held, so the 96 KB claim in the architecture doc stays checkable. */
  get byteLength(): number {
    return this.volumes.byteLength;
  }
}
