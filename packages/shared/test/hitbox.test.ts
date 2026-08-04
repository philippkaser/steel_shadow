/**
 * Hitbox geometry, asserted by construction rather than by inspection.
 *
 * The test that matters here is `every zone is reachable`, and it exists
 * because the first version of `HUMANOID_STD` was not. A capsule extends
 * `radius` past each endpoint as a hemisphere, so a torso capsule ending at the
 * collarbone actually reaches 26 cm above it — over the head, and twice as
 * wide. Headshots resolved as body shots and nothing about the numbers looked
 * wrong. See the comment on HUMANOID_STD.
 *
 * A config is only correct if a ray can actually reach each zone, so that is
 * what gets tested, for every hitbox that exists.
 */

import { describe, expect, test } from "bun:test";
import {
  DRONE_STD,
  ENTITY_FLOATS,
  HITBOX_VOLUMES,
  HITZONE,
  HUMANOID_STD,
  MOVE,
  STATE,
  VOLUME_ACTIVE,
  VOLUME_FLOATS,
  hitboxByName,
  playerHeightScale,
  rayVsCapsule,
  writeHitboxVolumes,
  type HitboxConfig,
} from "@steel/shared";

const ALL: HitboxConfig[] = [HUMANOID_STD, DRONE_STD];

/** Volumes for one entity standing at the origin, at full height. */
function volumesFor(cfg: HitboxConfig, heightScale = 1): Float32Array {
  const out = new Float32Array(ENTITY_FLOATS);
  writeHitboxVolumes(cfg, 0, 0, 0, heightScale, out, 0);
  return out;
}

/**
 * Fire a horizontal ray at height `y` from 10 m away and report which zone it
 * hits first, or -1. This is exactly what `resolveShot` does, minus the rewind.
 */
function zoneHitAt(v: Float32Array, y: number): number {
  let bestT = Infinity;
  let bestZone = -1;
  for (let zone = 0; zone < HITBOX_VOLUMES; zone++) {
    const o = zone * VOLUME_FLOATS;
    if (v[o + 7] !== VOLUME_ACTIVE) continue;
    const t = rayVsCapsule(
      0,
      y,
      10,
      0,
      0,
      -1,
      v[o]!,
      v[o + 1]!,
      v[o + 2]!,
      v[o + 3]!,
      v[o + 4]!,
      v[o + 5]!,
      v[o + 6]!,
      100,
    );
    if (t >= 0 && t < bestT) {
      bestT = t;
      bestZone = zone;
    }
  }
  return bestZone;
}

describe.each(ALL.map((cfg) => [cfg.name, cfg] as const))("%s", (_name, cfg) => {
  const v = volumesFor(cfg);

  test("every present zone is reachable by some horizontal ray", () => {
    // THE regression test for the capsule-cap trap. A zone that exists in the
    // config but that no ray can reach is a damage multiplier that never
    // applies — silently, and identically on client and server, so nothing
    // else in the system can notice.
    const reached = new Set<number>();
    for (let i = 0; i <= 400; i++) {
      const y = (i / 400) * (cfg.referenceHeight + 0.3);
      const zone = zoneHitAt(v, y);
      if (zone >= 0) reached.add(zone);
    }
    for (let zone = 0; zone < HITBOX_VOLUMES; zone++) {
      if (!cfg.zones[zone]!.present) continue;
      expect(reached.has(zone)).toBe(true);
    }
  });

  test("the crit zone is on top and is the smallest", () => {
    const head = cfg.zones[HITZONE.Head]!;
    const torso = cfg.zones[HITZONE.Torso]!;
    expect(head.damageMult).toBeGreaterThan(torso.damageMult);
    expect(head.radius).toBeLessThan(torso.radius);
    // The crit zone's top must clear the torso's upper CAP, not its segment
    // end — otherwise there is no ray that reaches it. This one line is the
    // whole lesson from the original table.
    expect(head.y1 + head.radius).toBeGreaterThan(torso.y1 + torso.radius);
  });

  test("no volume is wider than the collision hull", () => {
    // A hitbox poking outside the hull means being shot through a corner you
    // are visibly flush against, which reads as a netcode fault and is not one.
    for (let zone = 0; zone < HITBOX_VOLUMES; zone++) {
      const z = cfg.zones[zone]!;
      if (!z.present) continue;
      expect(z.radius).toBeLessThanOrEqual(MOVE.hullRadius);
    }
  });

  test("absent zones are written inactive, not as degenerate capsules", () => {
    for (let zone = 0; zone < HITBOX_VOLUMES; zone++) {
      if (cfg.zones[zone]!.present) continue;
      expect(v[zone * VOLUME_FLOATS + 7]).toBe(0);
    }
  });

  test("volumes stay within the entity's stated height", () => {
    for (let zone = 0; zone < HITBOX_VOLUMES; zone++) {
      const z = cfg.zones[zone]!;
      if (!z.present) continue;
      expect(z.y0 - z.radius).toBeGreaterThanOrEqual(-0.05);
      expect(z.y1 + z.radius).toBeLessThanOrEqual(cfg.referenceHeight + 0.01);
    }
  });
});

describe("humanoid specifics", () => {
  test("a horizontal shot at head height is a HEADSHOT", () => {
    // The exact case the original table got wrong.
    const v = volumesFor(HUMANOID_STD);
    expect(zoneHitAt(v, HUMANOID_STD.zones[HITZONE.Head]!.y0)).toBe(HITZONE.Head);
  });

  test("chest height is a torso shot and knee height is a leg shot", () => {
    const v = volumesFor(HUMANOID_STD);
    expect(zoneHitAt(v, 1.1)).toBe(HITZONE.Torso);
    expect(zoneHitAt(v, 0.45)).toBe(HITZONE.Legs);
  });

  test("above the head is a miss", () => {
    const v = volumesFor(HUMANOID_STD);
    expect(zoneHitAt(v, MOVE.hullHeight + 0.2)).toBe(-1);
  });
});

describe("crouching", () => {
  const scale = playerHeightScale(STATE.Crouched);

  test("scales every axis, not just height", () => {
    expect(scale).toBeCloseTo(MOVE.hullCrouchHeight / MOVE.hullHeight, 10);
    const standing = volumesFor(HUMANOID_STD, 1);
    const crouched = volumesFor(HUMANOID_STD, scale);
    for (let zone = 0; zone < HITBOX_VOLUMES; zone++) {
      const o = zone * VOLUME_FLOATS;
      if (crouched[o + 7] !== VOLUME_ACTIVE) continue;
      expect(crouched[o + 6]!).toBeLessThan(standing[o + 6]!);
      expect(crouched[o + 4]!).toBeLessThan(standing[o + 4]!);
    }
  });

  test("crouching still leaves every zone reachable", () => {
    // A scale factor that made the head unhittable would be a free
    // invulnerability button.
    const v = volumesFor(HUMANOID_STD, scale);
    const reached = new Set<number>();
    for (let i = 0; i <= 400; i++) {
      const zone = zoneHitAt(v, (i / 400) * MOVE.hullHeight);
      if (zone >= 0) reached.add(zone);
    }
    expect(reached.has(HITZONE.Head)).toBe(true);
    expect(reached.has(HITZONE.Torso)).toBe(true);
    expect(reached.has(HITZONE.Legs)).toBe(true);
  });

  test("standing is not crouched", () => {
    expect(playerHeightScale(0)).toBe(1);
  });
});

describe("lookup", () => {
  test("resolves by name", () => {
    expect(hitboxByName("humanoid_std")).toBe(HUMANOID_STD);
    expect(hitboxByName("drone_std")).toBe(DRONE_STD);
  });

  test("throws on an unknown name — never a soft failure", () => {
    expect(() => hitboxByName("nope")).toThrow();
  });
});
