/**
 * The raid: the clock, the doors, and what state a match is in.
 *
 * Pure functions of a tick count and a seed, and nothing else. That is what
 * lets the server run the raid and the tests reason about minute eleven without
 * a room, a socket or a twelve-minute wait.
 *
 * ── What is derived and what is on the wire ──────────────────────────────────
 *
 * Everything here is derivable on both sides given the seed, and the seed is
 * deliberately NOT sent. "Predict the rule, not the result" is the right
 * instinct and it does not apply: the client gains nothing from predicting
 * which door opens at T-4:00, because the answer changes once, twelve minutes
 * apart, and arrives in a 1 Hz message that is already being sent. Deriving it
 * would mean shipping the raid seed to every client — which is also the seed
 * the loot is derived from in M4, and handing that out is how a client knows
 * what is in a vault before it opens one.
 *
 * So the RULES live here, shared, because both sides reason about zones; the
 * ANSWER travels in `S_RAID_STATE` as a byte.
 */

import { TICK_HZ } from "./constants.ts";
import type { GameMap, MapExtractZone } from "../map/types.ts";
import { hash32 } from "./rng.ts";

export const RAID = {
  /** The brief's twelve minutes. */
  durationTicks: 12 * 60 * TICK_HZ,
  /**
   * Ticks REMAINING when the fourth extraction opens. The brief's T-4:00.
   *
   * Expressed as time remaining rather than time elapsed on purpose: it is a
   * fact about the end of the raid, and a raid whose length is ever configured
   * differently (a test, a short match) should still open its fourth door four
   * minutes from the end rather than eight minutes in.
   */
  lateZoneRemainingTicks: 4 * 60 * TICK_HZ,
  /**
   * The extraction channel. The brief's eight seconds.
   *
   * "It is the loudest thing you will ever do" — so it is long enough that
   * everyone who can hear it can arrive, and `STATE.Extracting` is replicated
   * to every client rather than kept private, which is the whole point.
   */
  extractTicks: 8 * TICK_HZ,
  /** Cracking a vault. Long enough to be a decision, short enough to risk. */
  crackTicks: 4 * TICK_HZ,
  /** Stripping a body. Faster than a vault — the hard part was the killing. */
  lootTicks: Math.round(1.5 * TICK_HZ),
  /**
   * How long the result stays on screen before the room re-inserts everyone.
   *
   * M3 is session-local: there is no menu to return to and no stash to bank
   * into, so a raid that simply ended would leave a server nobody can play on
   * for the rest of its life. A fresh raid after twenty seconds is the humane
   * placeholder, and M4 replaces it with the meta service's lobby.
   */
  resultTicks: 20 * TICK_HZ,
} as const;

/** What a raid is doing right now. Wire-visible — append only. */
export const RAID_PHASE = {
  /** Twelve minutes on the clock. The game. */
  Live: 0,
  /** Time is up. Nobody can extract; the result is on screen. */
  Ended: 1,
} as const;
export type RaidPhase = (typeof RAID_PHASE)[keyof typeof RAID_PHASE];

/** Why a raid ended, and how it ended for you. Wire-visible — append only. */
export const RAID_END_REASON = {
  /** The clock ran out. Anyone still inside lost what they were carrying. */
  Timer: 0,
  /** Everybody who could leave has left or died. */
  Cleared: 1,
} as const;

/**
 * Ticks left on the clock, floored at zero.
 *
 * `startTick` rather than an absolute end tick because a room outlives a raid:
 * M3 runs a second one in the same process, and a constant computed once at
 * construction would have the second raid end the instant it started.
 */
export function ticksRemaining(tick: number, startTick: number): number {
  const left = startTick + RAID.durationTicks - tick;
  return left > 0 ? left : 0;
}

export function raidPhaseAt(tick: number, startTick: number): RaidPhase {
  return ticksRemaining(tick, startTick) > 0 ? RAID_PHASE.Live : RAID_PHASE.Ended;
}

/**
 * Which of a map's late candidates opens this raid.
 *
 * Seeded, never `Math.random`, and keyed on the raid seed so the same match
 * replayed from the same seed opens the same door — which is what makes a
 * desync in it a bug rather than a coin flip. Returns −1 on a map with no
 * candidates, which is every map except the raid one.
 */
export function pickLateZone(map: GameMap, seed: number): number {
  const zones = map.extractZones;
  if (zones === undefined) return -1;
  let count = 0;
  for (const z of zones) if (z.late === true) count++;
  if (count === 0) return -1;
  let pick = hash32(seed, 0x4e0e, 0) % count;
  for (const z of zones) {
    if (z.late !== true) continue;
    if (pick === 0) return z.id;
    pick--;
  }
  return -1;
}

/**
 * The open-zone bitmask for a given moment.
 *
 * Bit N is zone N, which is why `MapExtractZone.id` must be its array index —
 * `maps.test.ts` asserts that, because a mask is the one place an id being
 * "whatever position it happens to sit at" stops being harmless.
 */
export function openZoneMask(map: GameMap, seed: number, tick: number, startTick: number): number {
  const zones = map.extractZones;
  if (zones === undefined) return 0;
  const phase = raidPhaseAt(tick, startTick);
  // Nothing is open once time is up. A door you can still walk into after the
  // clock has run out is a raid with no deadline.
  if (phase !== RAID_PHASE.Live) return 0;

  let mask = 0;
  for (const z of zones) if (z.late !== true) mask |= 1 << z.id;

  if (ticksRemaining(tick, startTick) <= RAID.lateZoneRemainingTicks) {
    const late = pickLateZone(map, seed);
    if (late >= 0) mask |= 1 << late;
  }
  return mask;
}

export function zoneIsOpen(mask: number, zoneId: number): boolean {
  return (mask & (1 << zoneId)) !== 0;
}

/** The zones a map declares, or an empty list. */
export function zonesOf(map: GameMap): readonly MapExtractZone[] {
  return map.extractZones ?? [];
}
