/**
 * Map geometry, checked by construction.
 *
 * Hand-authored boxes are exactly the kind of data where a typo produces a spawn
 * point inside a wall, a target floating two metres off the floor, or a room
 * with a seam you fall through — and none of that is visible by reading the
 * numbers. It is all trivially checkable, so it is checked.
 *
 * These run against EVERY registered map, so a third one inherits the same
 * guarantees without anyone remembering to add tests for it.
 */

import { describe, expect, test } from "bun:test";
import {
  ALL_MAPS,
  DEV_ROOM,
  GREYBOX_M0,
  JUMP_APEX_M,
  JUMP_REACH_M,
  M1_WEAPON,
  MOVE,
  RANGE_MARKS,
  SPRAY_DISTANCE_M,
  StaticAabbWorld,
  TICK_DT,
  moveAndSlide,
  probeGround,
  createDir3,
  aimDirection,
  idOf,
  mapById,
  mapByName,
  mapWorldById,
  raycastWorld,
  tryMapByName,
  type Aabb,
  type GameMap,
} from "@steel/shared";

/**
 * Boxes that would BLOCK a standing hull at `x,z`.
 *
 * The hull is placed on whatever surface is actually under the point rather
 * than at the authored `y`, and anything at or below that surface is excluded —
 * standing on a 12 cm kerb legitimately puts geometry inside the hull's lower
 * slice, and flagging that would make every marked distance in the range lane a
 * failure. What is being tested is "can a player stand here", not "is this
 * point in empty space".
 */
function overlapping(map: GameMap, x: number, y: number, z: number): Aabb[] {
  const r = MOVE.hullRadius;
  const drop = groundBelow(map, x, y, z);
  const feet = drop < 0 ? y : y + 0.1 - drop;
  const clear = feet + 1e-3;
  const out: Aabb[] = [];
  for (const b of map.boxes) {
    if (b.maxY <= clear) continue; // the floor, a kerb, a step being stood on
    if (
      b.maxX > x - r &&
      b.minX < x + r &&
      b.minY < feet + MOVE.hullHeight &&
      b.maxZ > z - r &&
      b.minZ < z + r
    ) {
      out.push(b);
    }
  }
  return out;
}

/** Distance to the floor below a point, or -1 if there is nothing under it. */
function groundBelow(map: GameMap, x: number, y: number, z: number): number {
  return raycastWorld(new StaticAabbWorld(map.boxes), x, y + 0.1, z, 0, -1, 0, 500);
}

describe.each(ALL_MAPS.map((m) => [m.name, m] as const))("%s", (_name, map) => {
  test("has a locked id that matches its name", () => {
    // Ids go on the wire in S_WELCOME. Deriving one from an array index would
    // silently repoint every client the moment a map is added or reordered.
    expect(map.id).toBe(idOf("map", map.name));
    expect(mapById(map.id)).toBe(map);
    expect(mapByName(map.name)).toBe(map);
  });

  test("every spawn is clear of geometry and standing on something", () => {
    expect(map.spawns.length).toBeGreaterThan(0);
    for (const s of map.spawns) {
      const hits = overlapping(map, s.x, s.y, s.z);
      expect(hits).toEqual([]);
      const drop = groundBelow(map, s.x, s.y, s.z);
      expect(drop).toBeGreaterThanOrEqual(0);
      // Spawning more than a jump's height in the air means the raid starts
      // with everybody falling, which also means everybody is airborne and
      // inaccurate for the first second.
      expect(drop).toBeLessThan(JUMP_APEX_M + 0.5);
    }
  });

  /**
   * The same failure the spawns had, in a place nobody would check by hand.
   *
   * A pickup inside a wall is not merely invisible — `withinPickupRange` is a
   * sphere test with no line of sight in it, so it would still be TAKEN by
   * anyone walking past the other side of that wall. A pickup floating out of
   * reach is the quieter version: it never gets taken and nobody can say why.
   */
  test("every pickup is clear of geometry and within reach of the floor", () => {
    for (const pickup of map.pickups ?? []) {
      expect(overlapping(map, pickup.x, pickup.y, pickup.z)).toEqual([]);
      const drop = groundBelow(map, pickup.x, pickup.y, pickup.z);
      expect(drop).toBeGreaterThanOrEqual(0);
      // Reachable from standing on whatever is underneath it.
      expect(drop).toBeLessThan(2);
    }
  });

  test("every dev station is clear of geometry and standing on something", () => {
    for (const s of map.stations ?? []) {
      expect({ station: s.name, hits: overlapping(map, s.x, s.y, s.z) }).toEqual({
        station: s.name,
        hits: [],
      });
      const drop = groundBelow(map, s.x, s.y, s.z);
      expect({ station: s.name, grounded: drop >= 0 && drop < 2 }).toEqual({
        station: s.name,
        grounded: true,
      });
    }
  });

  test("every target is clear of geometry and standing on something", () => {
    for (const t of map.targets ?? []) {
      const label = t.label ?? `${t.x},${t.z}`;
      expect({ label, hits: overlapping(map, t.x, t.y, t.z) }).toEqual({ label, hits: [] });
      const drop = groundBelow(map, t.x, t.y, t.z);
      expect({ label, grounded: drop >= 0 && drop < 2 }).toEqual({ label, grounded: true });
    }
  });

  test("a railed target stays clear of geometry across its whole travel", () => {
    // A target that slides into a wall is a target that cannot be shot for half
    // its cycle, which reads as broken hit registration.
    for (const t of map.targets ?? []) {
      if (t.rail === undefined) continue;
      const label = t.label ?? `${t.x},${t.z}`;
      for (let i = -10; i <= 10; i++) {
        const d = (i / 10) * t.rail.span;
        const x = t.rail.axis === "x" ? t.x + d : t.x;
        const z = t.rail.axis === "z" ? t.z + d : t.z;
        expect({ label, at: d, hits: overlapping(map, x, t.y, z) }).toEqual({
          label,
          at: d,
          hits: [],
        });
      }
    }
  });

  test("is sealed — a ray straight up from every spawn hits a ceiling", () => {
    // Cheap proxy for "the shell has no seam". A map open to the sky lets a
    // jump leave the world, and `clampToWorld` then teleports the player.
    const world = new StaticAabbWorld(map.boxes);
    for (const s of map.spawns) {
      const up = raycastWorld(world, s.x, s.y + 1, s.z, 0, 1, 0, 500);
      expect({ spawn: `${s.x},${s.z}`, hasCeiling: up >= 0 }).toEqual({
        spawn: `${s.x},${s.z}`,
        hasCeiling: true,
      });
    }
  });
});

describe("the dev room measures what it claims to", () => {
  test("range markers sit at the weapon's falloff breakpoints", () => {
    // The room exists to make the damage curve feel-able. If the weapon's
    // falloff table moves and the markers do not, the room is lying.
    const breakpoints = M1_WEAPON.falloff.map(([d]) => d).filter((d) => d > 0);
    for (const d of breakpoints) expect(RANGE_MARKS).toContain(d as never);
  });

  test("the lane is long enough for the weapon's maximum range", () => {
    const longest = Math.max(...RANGE_MARKS);
    expect(longest).toBe(M1_WEAPON.rangeM);
    // And there is actually a target that far away.
    const far = DEV_ROOM.targets!.filter((t) => t.label === `${longest}m`);
    expect(far.length).toBe(1);
    // With floor under it and a back stop behind it.
    const back = raycastWorld(
      mapWorldById(DEV_ROOM.id),
      0,
      1.5,
      far[0]!.z,
      0,
      0,
      -1,
      500,
    );
    expect(back).toBeGreaterThan(0);
  });

  test("a shot from the firing line reaches the 90 m target unobstructed", () => {
    // The single most important property of a shooting range, and the one most
    // easily broken by a stray box: the lane is actually clear.
    const range = DEV_ROOM.stations!.find((s) => s.name === "range")!;
    const target = DEV_ROOM.targets!.find((t) => t.label === "90m")!;
    const world = mapWorldById(DEV_ROOM.id);
    const eyeY = range.y + MOVE.hullHeight * MOVE.eyeHeightFrac;
    const dx = target.x - range.x;
    const dy = target.y + 1.1 - eyeY;
    const dz = target.z - range.z;
    const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
    const wall = raycastWorld(world, range.x, eyeY, range.z, dx / len, dy / len, dz / len, len);
    // The only thing in the way should be the low distance kerbs, which are
    // 12 cm high and well below the line — so nothing at all.
    expect(wall).toBe(-1);
  });

  test("the spray wall is exactly where the station says it is", () => {
    const spray = DEV_ROOM.stations!.find((s) => s.name === "spray")!;
    const world = mapWorldById(DEV_ROOM.id);
    const eyeY = spray.y + MOVE.hullHeight * MOVE.eyeHeightFrac;
    const d = aimDirection(spray.yaw, 0, createDir3());
    const hit = raycastWorld(world, spray.x, eyeY, spray.z, d.x, d.y, d.z, 200);
    expect(hit).toBeGreaterThan(0);
    expect(hit).toBeCloseTo(SPRAY_DISTANCE_M, 1);
  });

  test("the jump gaps bracket the computed reach", () => {
    // Derived from MOVE, so if someone retunes movement the room retunes with
    // it — and this asserts the derivation itself has not drifted.
    expect(JUMP_APEX_M).toBeCloseTo((MOVE.jumpSpeed * MOVE.jumpSpeed) / (2 * MOVE.gravity), 9);
    expect(JUMP_REACH_M).toBeCloseTo(
      MOVE.maxGroundSpeed * ((2 * MOVE.jumpSpeed) / MOVE.gravity),
      9,
    );
    // The crouch tunnel has to be passable crouched and impassable standing.
    expect(1.3).toBeGreaterThan(MOVE.hullCrouchHeight);
    expect(1.3).toBeLessThan(MOVE.hullHeight);
  });
});

describe("the registry", () => {
  test("refuses an unknown id rather than falling back to the greybox", () => {
    // A silent fallback means the client collides against different geometry
    // from the server and corrects forever, with nothing in the logs.
    expect(() => mapById(999)).toThrow();
    expect(() => mapWorldById(999)).toThrow();
  });

  test("takes user input softly and code input loudly", () => {
    expect(tryMapByName("nope")).toBeUndefined();
    expect(() => mapByName("nope")).toThrow();
    expect(tryMapByName("dev_room")).toBe(DEV_ROOM);
  });

  test("the greybox is still map 1, because ids are forever", () => {
    expect(GREYBOX_M0.id).toBe(1);
  });
});

/**
 * Can a player actually WALK there?
 *
 * ── Why this is a flood fill and not a set of assertions ────────────────────
 *
 * Every other test in this file checks a point: this spawn is clear, that
 * target is above the floor. None of them can catch the failure that actually
 * matters on a vertical map, which is a floor that is perfectly well formed and
 * that nobody can reach — a staircase forty centimetres short of the slab it
 * arrives on, a flight whose bottom step hangs over a ten-metre drop, a roof
 * hatch sized by the treads instead of by the climber's head. SPIRE had all
 * three, and every point assertion in this file passed on all of them.
 *
 * So this walks. It floods outward from the spawns using the REAL movement
 * solver — the same `moveAndSlide` with the same step height prediction runs —
 * and asks whether the set it reaches contains every door, every vault and
 * every pickup. It is slower than the rest of the file put together and it is
 * worth it: it is the only test here that would have failed on any of the six
 * floors that shipped unreachable in the first draft.
 */
describe("everywhere a raid map asks you to go is walkable", () => {
  /** Metres of travel per probe. About a quarter of a second at walking pace. */
  const TICKS_PER_PROBE = 8;
  /** Quantisation of the visited set. Coarse enough to terminate, fine enough
   *  that a one-metre ledge is not smoothed away. */
  const CELL_M = 1;
  const CELL_Y = 0.5;

  const DIRS: [number, number][] = [];
  for (let i = 0; i < 8; i++) DIRS.push([Math.cos((i * Math.PI) / 4), Math.sin((i * Math.PI) / 4)]);

  function reachableFrom(map: GameMap): Map<string, { x: number; y: number; z: number }> {
    const world = mapWorldById(map.id);
    const hull = { radius: MOVE.hullRadius, height: MOVE.hullHeight };

    function walk(x: number, y: number, z: number, dx: number, dz: number) {
      let vy = 0;
      let grounded = true;
      for (let t = 0; t < TICKS_PER_PROBE; t++) {
        vy -= MOVE.gravity * TICK_DT;
        const r = moveAndSlide(
          x, y, z,
          dx * MOVE.maxGroundSpeed, vy, dz * MOVE.maxGroundSpeed,
          TICK_DT, hull, world, 0,
          grounded ? MOVE.stepHeight : 0,
        );
        x = r.x; y = r.y; z = r.z; vy = r.vy;
        grounded = r.grounded || probeGround(x, y, z, MOVE.groundProbe, hull, world, 0);
        if (grounded && vy < 0) vy = 0;
      }
      return { x, y, z, grounded };
    }

    const key = (x: number, y: number, z: number) =>
      `${Math.round(x / CELL_M)},${Math.round(y / CELL_Y)},${Math.round(z / CELL_M)}`;
    const seen = new Map<string, { x: number; y: number; z: number }>();
    const queue: { x: number; y: number; z: number }[] = [];
    const visit = (p: { x: number; y: number; z: number }) => {
      const k = key(p.x, p.y, p.z);
      if (seen.has(k)) return;
      seen.set(k, p);
      queue.push(p);
    };
    for (const s of map.spawns) visit({ x: s.x, y: s.y, z: s.z });

    while (queue.length > 0) {
      const p = queue.pop()!;
      for (const [dx, dz] of DIRS) {
        const r = walk(p.x, p.y, p.z, dx, dz);
        // Ending in mid-air is not a place you can stand, so it is not a place
        // to keep exploring from.
        if (!r.grounded) continue;
        visit({ x: r.x, y: r.y, z: r.z });
      }
    }
    return seen;
  }

  /** Is anything reachable within `tol` metres on the floor plane and a metre
   *  vertically? A player does not have to stand on the exact centimetre. */
  function near(
    seen: Map<string, { x: number; y: number; z: number }>,
    x: number,
    y: number,
    z: number,
    tol: number,
  ): boolean {
    for (const p of seen.values()) {
      if (Math.abs(p.y - y) > 1.0) continue;
      const dx = p.x - x;
      const dz = p.z - z;
      if (dx * dx + dz * dz <= tol * tol) return true;
    }
    return false;
  }

  for (const map of ALL_MAPS.filter((m) => (m.extractZones?.length ?? 0) > 0)) {
    describe(map.name, () => {
      const seen = reachableFrom(map);

      test("the spawns lead somewhere at all", () => {
        // A sanity floor: eight spawns that reach thirty cells between them
        // means the flood is broken, not that the map is small.
        expect(seen.size).toBeGreaterThan(1000);
      });

      test("every level of the map is reachable", () => {
        // The specific failure this catches: the first draft's upper three
        // floors were fully formed and completely cut off, and nothing else in
        // this file noticed.
        const levels = new Set<number>();
        for (const p of seen.values()) levels.add(Math.round(p.y / 4.8));
        expect(levels.size).toBeGreaterThanOrEqual(4);
      });

      test("every extraction zone can be walked to", () => {
        for (const zone of map.extractZones ?? []) {
          expect({ zone: zone.name, reachable: near(seen, zone.x, zone.y, zone.z, 2.5) }).toEqual({
            zone: zone.name,
            reachable: true,
          });
        }
      });

      test("every vault can be walked to", () => {
        for (const vault of map.vaults ?? []) {
          expect({ vault: vault.name, reachable: near(seen, vault.x, vault.y, vault.z, 3) }).toEqual(
            { vault: vault.name, reachable: true },
          );
        }
      });

      test("every pickup can be walked to", () => {
        for (const p of map.pickups ?? []) {
          expect({ at: `${p.x},${p.z}`, reachable: near(seen, p.x, p.y - 0.5, p.z, 2.5) }).toEqual({
            at: `${p.x},${p.z}`,
            reachable: true,
          });
        }
      });

      test("every dev station can be walked to", () => {
        // A station is a place somebody will want to stand and look at
        // something. One you can only reach by teleporting is one whose
        // surroundings nobody has ever had to make sense of.
        for (const s of map.stations ?? []) {
          expect({ station: s.name, reachable: near(seen, s.x, s.y, s.z, 2.5) }).toEqual({
            station: s.name,
            reachable: true,
          });
        }
      });
    });
  }
});
