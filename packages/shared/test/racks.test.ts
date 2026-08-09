/**
 * Weapon racks: where they are, and who is standing at one.
 *
 * The rack itself is map data and never changes, so what is worth testing is
 * the two things that could be wrong without anyone noticing: the row is
 * DERIVED from the weapon registry rather than typed out, and the range check
 * has exactly one implementation — the client draws its "F · TAKE" prompt from
 * `rackAt` and the server honours the key from the same function, so a prompt
 * that appears on a tick where the key does nothing is a state this cannot
 * reach.
 */

import { describe, expect, test } from "bun:test";
import {
  ALL_WEAPONS,
  DEV_ROOM,
  GREYBOX_M0,
  RACK,
  rackAt,
  weaponByKey,
} from "@steel/shared";

const RACKS = DEV_ROOM.weaponRacks ?? [];

describe("the dev room's armoury is derived, not typed out", () => {
  test("there is exactly one rack per weapon in the registry", () => {
    // The point of deriving it: a sixth weapon dropped into `config/weapons/`
    // grows a sixth rack without anyone editing a map file. If this ever fails
    // it means a weapon exists that cannot be picked up and tried.
    expect(RACKS.length).toBe(ALL_WEAPONS.length);
    const onRacks = RACKS.map((r) => r.weapon).sort();
    expect(onRacks).toEqual(ALL_WEAPONS.map((w) => w.key).sort());
  });

  test("every rack names a weapon that actually loads", () => {
    for (const r of RACKS) expect(() => weaponByKey(r.weapon)).not.toThrow();
  });

  test("racks are spaced wider than the reach, so standing at one is unambiguous", () => {
    // Two racks inside one radius means walking the row would sometimes offer
    // the wrong weapon, and which one would depend on floating-point ties.
    const xs = RACKS.map((r) => r.x).sort((a, b) => a - b);
    for (let i = 1; i < xs.length; i++) {
      expect(xs[i]! - xs[i - 1]!).toBeGreaterThan(RACK.radiusMetres);
    }
  });

  test("the row is centred, so it stays put as weapons are added", () => {
    const xs = RACKS.map((r) => r.x);
    const mid = (Math.min(...xs) + Math.max(...xs)) / 2;
    expect(mid).toBeCloseTo(0, 6);
  });

  test("a map with no racks simply has none", () => {
    // A raid map is not a dev room. This is the assertion that the feature
    // costs a real map nothing at all.
    expect(GREYBOX_M0.weaponRacks ?? []).toEqual([]);
  });
});

describe("rackAt is the one definition of 'close enough'", () => {
  const middle = RACKS[Math.floor(RACKS.length / 2)]!;

  test("standing on a rack finds it", () => {
    expect(rackAt(DEV_ROOM, middle.x, middle.y, middle.z)?.weapon).toBe(middle.weapon);
  });

  test("just inside the radius finds it, just outside does not", () => {
    const inside = RACK.radiusMetres - 0.02;
    const outside = RACK.radiusMetres + 0.02;
    expect(rackAt(DEV_ROOM, middle.x, middle.y, middle.z + inside)).not.toBeNull();
    expect(rackAt(DEV_ROOM, middle.x, middle.y, middle.z + outside)).toBeNull();
  });

  test("the NEAREST rack wins, which is what lets them stand in a row", () => {
    const xs = RACKS.map((r) => r.x).sort((a, b) => a - b);
    for (const r of RACKS) {
      // A nudge towards the neighbour, still well inside this rack's own reach.
      expect(rackAt(DEV_ROOM, r.x + 0.3, r.y, r.z)?.weapon).toBe(r.weapon);
      expect(rackAt(DEV_ROOM, r.x - 0.3, r.y, r.z)?.weapon).toBe(r.weapon);
    }
    void xs;
  });

  test("height is bounded, so standing on a crate above one is not standing at it", () => {
    // Horizontal distance and a separate vertical bound rather than a sphere:
    // a player two metres up a stack is not at the rack under them.
    expect(rackAt(DEV_ROOM, middle.x, middle.y + RACK.heightMetres + 0.1, middle.z)).toBeNull();
    expect(rackAt(DEV_ROOM, middle.x, middle.y + RACK.heightMetres - 0.1, middle.z)).not.toBeNull();
  });

  test("a map with no racks answers null rather than throwing", () => {
    expect(rackAt(GREYBOX_M0, 0, 0, 0)).toBeNull();
  });
});
