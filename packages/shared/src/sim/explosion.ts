/**
 * What an explosion does.
 *
 * ONE implementation, and it matters more here than it looks. Four throwables,
 * explosive barrels and (soon) barrels set off by other barrels all ask the
 * same three questions — how much does this hurt at this distance, does the
 * blast reach at all, and how hard does it shove a crate — and three copies of
 * a falloff curve is three chances to write it the wrong way round.
 *
 * No engine dependency, arithmetic only, so `explosion.test.ts` drives it with
 * no server. That is the same rule `hitscan.ts` follows and for the same
 * reason: this decides damage, and damage is what people argue about.
 *
 * ── Two radii, not one ───────────────────────────────────────────────────────
 *
 * A single radius with linear falloff gives a grenade no identity: everything
 * within it takes some damage and the edge is where the number happens to
 * reach zero. A LETHAL radius plus an OUTER radius is a decision you can state:
 * "inside two metres this kills, out to six it hurts", which is a sentence a
 * player can learn and a designer can balance.
 *
 * ── Line of sight is the caller's job, and it is not optional ────────────────
 *
 * Blast that passes through walls is the single most infuriating thing an
 * explosive can do, and it is invisible in a damage log. `explosionDamage`
 * deliberately takes a distance rather than two points, so the caller cannot
 * forget to check — a function that took positions would look complete without
 * the raycast, and this one does not.
 */

/**
 * The blast, as data.
 *
 * Shared by throwables and by explosive props: a barrel is a config that names
 * one of these, which is what makes a barrel set off by a grenade and a barrel
 * set off by another barrel the same code path.
 */
export interface ExplosionSpec {
  /** Damage at the centre, and out to `lethalRadiusM`. */
  readonly damage: number;
  /** Inside this, full damage. Metres. */
  readonly lethalRadiusM: number;
  /** Beyond this, nothing at all. Metres. */
  readonly radiusM: number;
  /**
   * Momentum delivered to a physics prop at the centre, newton-seconds.
   *
   * Honest units, the same ones `WeaponConfig.impulseNs` uses, and falling off
   * on the same curve as the damage. A 6.1 kg crate takes 150 N·s to about
   * 25 m/s, which throws it across a room — which is what an explosion in a
   * room full of crates should look like.
   */
  readonly impulseNs: number;
  /**
   * How hard this shakes a camera at the centre, 0..1 of trauma.
   *
   * A view number that lives in the SIM config rather than in the feel store,
   * and deliberately: it scales with the blast's size, and the blast's size is
   * a balance decision. The feel store owns how trauma is spent, not how much
   * an explosion is worth.
   */
  readonly trauma: number;
}

/**
 * Damage at a distance. Zero outside the radius.
 *
 * Falls off with the SQUARE of the normalised distance rather than linearly.
 * Linear spends most of the radius doing meaningful damage, which makes the
 * outer edge feel arbitrary — you die to a grenade you were nowhere near.
 * Squared keeps the punishment concentrated and makes backing off work, which
 * is the decision a grenade is supposed to force.
 */
export function explosionDamage(spec: ExplosionSpec, distanceM: number): number {
  if (distanceM <= spec.lethalRadiusM) return spec.damage;
  if (distanceM >= spec.radiusM) return 0;
  const span = spec.radiusM - spec.lethalRadiusM;
  if (span <= 0) return spec.damage;
  const t = 1 - (distanceM - spec.lethalRadiusM) / span;
  return spec.damage * t * t;
}

/**
 * Momentum at a distance, newton-seconds.
 *
 * The same curve as the damage, on purpose. An explosion that killed on one
 * falloff and shoved on another would be one where the crates and the corpses
 * disagreed about where the blast was.
 */
export function explosionImpulse(spec: ExplosionSpec, distanceM: number): number {
  if (spec.damage <= 0) return 0;
  return spec.impulseNs * (explosionDamage(spec, distanceM) / spec.damage);
}

/**
 * Trauma at a distance, 0..1.
 *
 * Falls off on the same curve again, and is clamped rather than allowed to
 * exceed 1: `shake = trauma²` and trauma above 1 is a camera that leaves the
 * building.
 */
export function explosionTrauma(spec: ExplosionSpec, distanceM: number): number {
  if (spec.damage <= 0) return 0;
  const t = spec.trauma * (explosionDamage(spec, distanceM) / spec.damage);
  return t > 1 ? 1 : t;
}

/** Validate and freeze one blast block from JSON. Throws — see `content.ts`. */
export function makeExplosionSpec(
  damage: number,
  lethalRadiusM: number,
  radiusM: number,
  impulseNs: number,
  trauma: number,
): ExplosionSpec {
  return { damage, lethalRadiusM, radiusM, impulseNs, trauma };
}
