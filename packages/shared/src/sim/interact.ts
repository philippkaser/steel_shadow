/**
 * What the interact key does where you are standing.
 *
 * ── One resolver, three answers, and why they are one function ───────────────
 *
 * By M3 there are three things `F` can be pressed at: a weapon rack, a vault,
 * and somebody's kit on the floor. The obvious implementation is three range
 * checks in the client (to draw a prompt) and three more in the server (to
 * honour the key), which is six definitions of "close enough" for three things
 * — and `sim/racks.ts` already wrote down what happens when a prompt and a key
 * disagree: it reads as an input bug and it is not one.
 *
 * Worse, three separate checks cannot answer the question that actually
 * matters, which is not "am I near a vault" but "what would pressing F do
 * RIGHT NOW". Standing between a body and a vault, exactly one thing has to
 * happen, and both sides have to agree which. So there is one resolver, it
 * returns at most one answer, and nearest wins.
 *
 * ── Channels ────────────────────────────────────────────────────────────────
 *
 * Cracking and looting are CHANNELS: hold the key, and it completes or it does
 * not. That is not uniformity for its own sake — it is what makes them cost the
 * thing they are supposed to cost, which is standing still somewhere you can be
 * shot. A weapon rack is not a channel, because a rack is dev-room furniture
 * and the dev room is not a raid.
 *
 * The channel is SERVER-OWNED, like the heal channel's result and unlike its
 * animation: what a container holds and whether it is still there is
 * authority's to state. The client draws the bar from the local block.
 */

import { ARCHETYPE } from "./constants.ts";
import type { GameMap } from "../map/types.ts";
import { RACK, rackAt } from "./racks.ts";
import { RAID } from "./raid.ts";

/**
 * What a held channel is doing. Wire-visible (the local block) — append only.
 *
 * `Extract` is here with the other two despite not being an F press: it is the
 * same machinery — a tick count that completes or resets — and giving it its
 * own byte on the wire would be two implementations of one bar.
 */
export const CHANNEL = {
  None: 0,
  /** Standing in an open extraction zone. See `sim/extraction.ts`. */
  Extract: 1,
  /** Cracking a vault. */
  Crack: 2,
  /** Stripping a body. */
  Loot: 3,
} as const;
export type Channel = (typeof CHANNEL)[keyof typeof CHANNEL];

/** How long a channel of this kind takes, in ticks. */
export function channelTicksFor(kind: number): number {
  switch (kind) {
    case CHANNEL.Extract:
      return RAID.extractTicks;
    case CHANNEL.Crack:
      return RAID.crackTicks;
    case CHANNEL.Loot:
      return RAID.lootTicks;
    default:
      return 0;
  }
}

/** What the interact key is pointed at. Client-side only — never on the wire. */
export const INTERACT_KIND = {
  None: 0,
  /** A weapon rack. Instant, dev-room only. */
  Rack: 1,
  /** A vault. Cracking it is a `CHANNEL.Crack`. */
  Vault: 2,
  /** Somebody's kit. Stripping it is a `CHANNEL.Loot`. */
  Body: 3,
} as const;

/**
 * A container in reach: a vault, or the kit somebody dropped when they died.
 *
 * Both are replicated entities, for the pickup's reason rather than the rack's:
 * they can be EMPTIED, and two clients disagreeing about whether a vault still
 * holds anything is two clients disagreeing about whether the last four seconds
 * were worth spending. The client builds these from its snapshot and the server
 * from its own entities — different sources, same shape, so the resolver below
 * cannot tell them apart and cannot therefore answer differently.
 */
export interface ContainerRef {
  eid: number;
  /** `ARCHETYPE.Container` for a vault, `ARCHETYPE.Loot` for a body. */
  archetype: number;
  x: number;
  y: number;
  z: number;
  /** Still holds something. An emptied container is scenery. */
  available: boolean;
  /** Shown on the prompt: the vault's name, or whose kit this was. */
  name: string;
}

/**
 * How close you have to stand to a container, metres.
 *
 * The same shape as `RACK` — horizontal distance plus a vertical bound, not a
 * sphere — and for the same reason plus one: a body on the atrium floor must
 * not be lootable from the bridge nine metres above it.
 */
export const INTERACT = {
  radiusMetres: 2.0,
  heightMetres: 2.2,
} as const;

/** What pressing interact here would do. */
export interface InteractTarget {
  kind: number;
  /** Entity id for a container; 0 for a rack. */
  eid: number;
  /** What to write on the prompt: a vault name, a victim's name, a weapon key. */
  label: string;
  /** Ticks the channel takes, or 0 for an instant action. */
  ticks: number;
}

export function createInteractTarget(): InteractTarget {
  return { kind: INTERACT_KIND.None, eid: 0, label: "", ticks: 0 };
}

/** The channel a given interact target starts, if any. */
export function channelForInteract(kind: number): number {
  if (kind === INTERACT_KIND.Vault) return CHANNEL.Crack;
  if (kind === INTERACT_KIND.Body) return CHANNEL.Loot;
  return CHANNEL.None;
}

/**
 * The single thing pressing interact would do at this position.
 *
 * Nearest wins across every category, so a body dropped at the foot of a vault
 * is looted before the vault is cracked — which is both what the player means
 * and, usefully, the faster of the two.
 *
 * `out` is written and returned, so the client can call this every frame
 * without allocating.
 */
export function interactionAt(
  map: GameMap,
  x: number,
  y: number,
  z: number,
  containers: readonly ContainerRef[],
  out: InteractTarget,
): InteractTarget {
  out.kind = INTERACT_KIND.None;
  out.eid = 0;
  out.label = "";
  out.ticks = 0;

  let bestSq = INTERACT.radiusMetres * INTERACT.radiusMetres;
  for (let i = 0; i < containers.length; i++) {
    const c = containers[i]!;
    if (!c.available) continue;
    const dy = y - c.y;
    if (dy > INTERACT.heightMetres || dy < -INTERACT.heightMetres) continue;
    const dx = x - c.x;
    const dz = z - c.z;
    const sq = dx * dx + dz * dz;
    if (sq >= bestSq) continue;
    bestSq = sq;
    out.kind = c.archetype === ARCHETYPE.Container ? INTERACT_KIND.Vault : INTERACT_KIND.Body;
    out.eid = c.eid;
    out.label = c.name;
    out.ticks = channelTicksFor(channelForInteract(out.kind));
  }
  if (out.kind !== INTERACT_KIND.None) return out;

  // Racks last, and only when nothing else is in reach: a rack is dev-room
  // furniture, a vault is the game.
  const rack = rackAt(map, x, y, z);
  if (rack !== null) {
    out.kind = INTERACT_KIND.Rack;
    out.label = rack.weapon;
  }
  return out;
}
