/**
 * Applying damage, and the events that fall out of it.
 *
 * Split out of the room because it is the one place two security rules live,
 * and they are easier to keep right when they are three lines apart:
 *
 *   `HIT_CONFIRM` goes only to the shooter.
 *   `DAMAGE_TAKEN` goes only to the victim.
 *
 * Broadcasting either is a free ESP feed — every client would learn that
 * someone, somewhere, just took damage, and from which direction. `KILL` is
 * broadcast because a kill feed is a deliberate design feature; the others are
 * not.
 */

import { EventId, HIT_FLAG, HITZONE, Health, writeHitConfirm, writeDamageTaken } from "@steel/shared";
import type { ClientConn } from "../net/client.ts";
import type { ShotResolution } from "./resolve.ts";

export interface DamageOutcome {
  /** Damage actually applied, after clamping to remaining health. */
  applied: number;
  killed: boolean;
}

/**
 * Subtract health and report what happened. Does not emit anything — the caller
 * knows who the shooter and the victim are, and routing is the sensitive part.
 */
export function applyDamage(victimEid: number, damage: number, tick: number): DamageOutcome {
  const current = Health.current[victimEid]!;
  if (current === 0) return { applied: 0, killed: false };
  const applied = damage > current ? current : damage;
  Health.current[victimEid] = current - applied;
  Health.lastDamageTick[victimEid] = tick;
  return { applied, killed: Health.current[victimEid] === 0 };
}

/** To the shooter, and only the shooter. */
export function sendHitConfirm(
  shooter: ClientConn,
  res: ShotResolution,
  outcome: DamageOutcome,
  isAi: boolean,
): void {
  let flags = 0;
  if (res.zone === HITZONE.Head) flags |= HIT_FLAG.Headshot;
  if (outcome.killed) flags |= HIT_FLAG.Killed;
  if (isAi) flags |= HIT_FLAG.Ai;
  const w = shooter.events.begin();
  writeHitConfirm(w, {
    victim: res.hitEid,
    damage: outcome.applied,
    zone: res.zone,
    flags,
  });
  shooter.events.commit(EventId.HIT_CONFIRM);
}

/** To the victim, and only the victim. */
export function sendDamageTaken(
  victim: ClientConn,
  attackerEid: number,
  damage: number,
  fromX: number,
  fromZ: number,
  atX: number,
  atZ: number,
): void {
  // Yaw of the direction the damage came FROM, in the sim's convention
  // (forward is −sin yaw, −cos yaw), so the HUD indicator can be rotated
  // straight from it without a second opinion about which way is north.
  const dirYaw = Math.atan2(-(fromX - atX), -(fromZ - atZ));
  const w = victim.events.begin();
  writeDamageTaken(w, { attacker: attackerEid, damage, dirYaw });
  victim.events.commit(EventId.DAMAGE_TAKEN);
}
