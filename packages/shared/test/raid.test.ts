/**
 * The raid's rules: the clock, the doors, the zone test, the interact resolver.
 *
 * All four are pure functions of a tick, a seed and a position, which is why
 * they are in `shared/` at all — and it is what makes minute eleven of a raid
 * testable without a socket, a physics world or a twelve-minute wait.
 */

import { describe, expect, test } from "bun:test";
import {
  ARCHETYPE,
  CHANNEL,
  INTERACT,
  INTERACT_KIND,
  MAP_MODE,
  RAID,
  RAID_PHASE,
  SPIRE,
  DEV_ROOM,
  GREYBOX_M0,
  TICK_HZ,
  channelForInteract,
  channelTicksFor,
  createInteractTarget,
  interactionAt,
  openZoneMask,
  pickLateZone,
  raidPhaseAt,
  ticksRemaining,
  zoneAt,
  zoneById,
  zoneIsOpen,
  zonesOf,
  type ContainerRef,
} from "@steel/shared";

const SEED = 0x51de;
/** Every zone open, for the tests that are not about the mask. */
const ALL_OPEN = 0xff;

function container(over: Partial<ContainerRef> = {}): ContainerRef {
  return {
    eid: 100,
    archetype: ARCHETYPE.Container,
    x: 0,
    y: 0,
    z: 0,
    available: true,
    name: "VAULT",
    ...over,
  };
}

describe("the raid clock", () => {
  test("runs for the brief's twelve minutes", () => {
    expect(RAID.durationTicks).toBe(12 * 60 * TICK_HZ);
    expect(ticksRemaining(0, 0)).toBe(RAID.durationTicks);
    expect(ticksRemaining(RAID.durationTicks, 0)).toBe(0);
  });

  test("never goes negative, however far past the end it is asked", () => {
    expect(ticksRemaining(RAID.durationTicks * 3, 0)).toBe(0);
  });

  test("is measured from the START tick, so a room can run a second raid", () => {
    // A room outlives a raid — M3 re-inserts everybody twenty seconds after the
    // clock runs out. An absolute end tick computed once at construction would
    // have the second raid end on the tick it began.
    const secondRaidStart = RAID.durationTicks + RAID.resultTicks;
    expect(ticksRemaining(secondRaidStart, secondRaidStart)).toBe(RAID.durationTicks);
    expect(raidPhaseAt(secondRaidStart + 10, secondRaidStart)).toBe(RAID_PHASE.Live);
  });

  test("ends exactly on zero, not one tick either side", () => {
    expect(raidPhaseAt(RAID.durationTicks - 1, 0)).toBe(RAID_PHASE.Live);
    expect(raidPhaseAt(RAID.durationTicks, 0)).toBe(RAID_PHASE.Ended);
  });
});

describe("the doors", () => {
  test("three are open at insert and the fourth is not", () => {
    const mask = openZoneMask(SPIRE, SEED, 0, 0);
    const known = zonesOf(SPIRE).filter((z) => z.late !== true);
    const late = zonesOf(SPIRE).filter((z) => z.late === true);
    expect(known.length).toBe(3);
    for (const z of known) expect(zoneIsOpen(mask, z.id)).toBe(true);
    for (const z of late) expect(zoneIsOpen(mask, z.id)).toBe(false);
  });

  test("the fourth opens at T-4:00, and not a tick early", () => {
    const openAt = RAID.durationTicks - RAID.lateZoneRemainingTicks;
    expect(RAID.lateZoneRemainingTicks).toBe(4 * 60 * TICK_HZ);

    const before = openZoneMask(SPIRE, SEED, openAt - 1, 0);
    const after = openZoneMask(SPIRE, SEED, openAt, 0);
    expect(countBits(before)).toBe(3);
    expect(countBits(after)).toBe(4);
  });

  test("exactly ONE of the candidates opens — never both", () => {
    // Two doors opening at T-4:00 would halve the pressure the fourth zone
    // exists to create, and the bug would look like generosity.
    for (let seed = 0; seed < 64; seed++) {
      const mask = openZoneMask(SPIRE, seed, RAID.durationTicks - 1, 0);
      const lateOpen = zonesOf(SPIRE).filter((z) => z.late === true && zoneIsOpen(mask, z.id));
      expect(lateOpen.length).toBe(1);
    }
  });

  test("which one is a function of the seed alone, and it is stable", () => {
    for (let seed = 0; seed < 32; seed++) {
      expect(pickLateZone(SPIRE, seed)).toBe(pickLateZone(SPIRE, seed));
    }
    // And it is not a constant dressed up as a draw: over many seeds both
    // candidates must come up.
    const seen = new Set<number>();
    for (let seed = 0; seed < 200; seed++) seen.add(pickLateZone(SPIRE, seed));
    expect(seen.size).toBe(2);
  });

  test("every door shuts when the clock runs out", () => {
    // A door you can still walk into after the clock has stopped is a raid with
    // no deadline.
    expect(openZoneMask(SPIRE, SEED, RAID.durationTicks, 0)).toBe(0);
  });

  test("a map with no zones has no doors and does not throw", () => {
    expect(openZoneMask(GREYBOX_M0, SEED, 0, 0)).toBe(0);
    expect(pickLateZone(GREYBOX_M0, SEED)).toBe(-1);
    expect(zonesOf(DEV_ROOM).length).toBe(0);
  });

  test("zone ids ARE their array index, because the mask says so", () => {
    // The mask is on the wire and bit N is zone N. An id that is "whatever
    // position it happens to sit at" repoints itself the first time somebody
    // tidies the list — which for a bitmask means the wrong door lights up.
    zonesOf(SPIRE).forEach((zone, i) => expect(zone.id).toBe(i));
  });
});

describe("standing in a zone", () => {
  const dock = zoneById(SPIRE, 0)!;

  test("the centre of an open pad is inside it", () => {
    expect(zoneAt(SPIRE, ALL_OPEN, dock.x, dock.y, dock.z)?.id).toBe(dock.id);
  });

  test("a closed pad extracts nobody", () => {
    expect(zoneAt(SPIRE, 0, dock.x, dock.y, dock.z)).toBeNull();
  });

  test("the edge is inside and just past it is not", () => {
    const inside = zoneAt(SPIRE, ALL_OPEN, dock.x + dock.halfX - 0.01, dock.y, dock.z);
    const outside = zoneAt(SPIRE, ALL_OPEN, dock.x + dock.halfX + 0.01, dock.y, dock.z);
    expect(inside?.id).toBe(dock.id);
    expect(outside).toBeNull();
  });

  test("standing ABOVE a pad is not standing on it", () => {
    // The DOCK pad sits under a mezzanine. A sphere test would extract the
    // player on the mezzanine above it, who is not in the zone, is not
    // exposed, and has not earned it.
    expect(zoneAt(SPIRE, ALL_OPEN, dock.x, dock.y + dock.height + 0.5, dock.z)).toBeNull();
  });

  test("a hair below the pad still counts", () => {
    // The solver parks a standing player within its skin width of the floor,
    // and a rule that failed there would be a channel that resets at random.
    expect(zoneAt(SPIRE, ALL_OPEN, dock.x, dock.y - 0.2, dock.z)?.id).toBe(dock.id);
  });

  test("no two zones overlap", () => {
    // Two overlapping pads would make "which zone am I in" depend on array
    // order, and the channel's identity includes the zone id.
    const zones = zonesOf(SPIRE);
    for (let i = 0; i < zones.length; i++) {
      for (let j = i + 1; j < zones.length; j++) {
        const a = zones[i]!;
        const b = zones[j]!;
        const overlapX = Math.abs(a.x - b.x) < a.halfX + b.halfX;
        const overlapZ = Math.abs(a.z - b.z) < a.halfZ + b.halfZ;
        const overlapY = a.y < b.y + b.height && b.y < a.y + a.height;
        expect(overlapX && overlapZ && overlapY).toBe(false);
      }
    }
  });
});

describe("what the interact key does", () => {
  const out = createInteractTarget();

  test("nothing, standing in an empty room", () => {
    expect(interactionAt(SPIRE, 0, 0, 0, [], out).kind).toBe(INTERACT_KIND.None);
  });

  test("a vault in reach is a crack", () => {
    const r = interactionAt(SPIRE, 0, 0, 1.0, [container({ name: "REGISTRY" })], out);
    expect(r.kind).toBe(INTERACT_KIND.Vault);
    expect(r.label).toBe("REGISTRY");
    expect(r.ticks).toBe(RAID.crackTicks);
    expect(channelForInteract(r.kind)).toBe(CHANNEL.Crack);
  });

  test("a body in reach is a strip, and it is faster", () => {
    const r = interactionAt(
      SPIRE,
      0,
      0,
      1.0,
      [container({ archetype: ARCHETYPE.Loot, name: "op-4" })],
      out,
    );
    expect(r.kind).toBe(INTERACT_KIND.Body);
    expect(r.ticks).toBe(RAID.lootTicks);
    expect(RAID.lootTicks).toBeLessThan(RAID.crackTicks);
  });

  test("an emptied container is scenery", () => {
    expect(interactionAt(SPIRE, 0, 0, 1.0, [container({ available: false })], out).kind).toBe(
      INTERACT_KIND.None,
    );
  });

  test("out of reach horizontally is out of reach", () => {
    const far = INTERACT.radiusMetres + 0.1;
    expect(interactionAt(SPIRE, 0, 0, far, [container()], out).kind).toBe(INTERACT_KIND.None);
  });

  test("a body on the floor is not lootable from the bridge above it", () => {
    const above = INTERACT.heightMetres + 0.1;
    expect(interactionAt(SPIRE, 0, above, 0.5, [container()], out).kind).toBe(INTERACT_KIND.None);
  });

  test("nearest wins, so the body at the foot of a vault is stripped first", () => {
    const r = interactionAt(
      SPIRE,
      0,
      0,
      0,
      [
        container({ eid: 1, x: 0, z: 1.5, name: "VAULT" }),
        container({ eid: 2, archetype: ARCHETYPE.Loot, x: 0, z: 0.4, name: "BODY" }),
      ],
      out,
    );
    expect(r.eid).toBe(2);
    expect(r.kind).toBe(INTERACT_KIND.Body);
  });

  test("the resolver returns exactly one answer", () => {
    // Not "is there a vault near me" but "what would F do RIGHT NOW". Both
    // sides have to agree, and one of them is drawing a prompt.
    const r = interactionAt(
      SPIRE,
      0,
      0,
      0,
      [container({ eid: 7, x: 0.5 }), container({ eid: 8, x: 0.6 })],
      out,
    );
    expect(r.eid).toBe(7);
  });

  test("a rack answers only when nothing else is in reach", () => {
    const rack = DEV_ROOM.weaponRacks![0]!;
    const bare = interactionAt(DEV_ROOM, rack.x, rack.y, rack.z, [], out);
    expect(bare.kind).toBe(INTERACT_KIND.Rack);
    expect(bare.label).toBe(rack.weapon);

    const withBody = interactionAt(
      DEV_ROOM,
      rack.x,
      rack.y,
      rack.z,
      [container({ archetype: ARCHETYPE.Loot, x: rack.x, y: rack.y, z: rack.z + 0.5 })],
      out,
    );
    expect(withBody.kind).toBe(INTERACT_KIND.Body);
  });
});

describe("channel durations", () => {
  test("extraction is the brief's eight seconds", () => {
    expect(channelTicksFor(CHANNEL.Extract)).toBe(8 * TICK_HZ);
  });

  test("every kind has one, and `None` has none", () => {
    expect(channelTicksFor(CHANNEL.None)).toBe(0);
    for (const kind of [CHANNEL.Extract, CHANNEL.Crack, CHANNEL.Loot]) {
      expect(channelTicksFor(kind)).toBeGreaterThan(0);
    }
  });

  test("a channel fits in the u16 the local block carries it in", () => {
    for (const kind of [CHANNEL.Extract, CHANNEL.Crack, CHANNEL.Loot]) {
      expect(channelTicksFor(kind)).toBeLessThan(65536);
    }
  });
});

describe("map mode", () => {
  test("the raid rules are opt-in, like dev mode", () => {
    expect(SPIRE.mode).toBe(MAP_MODE.Raid);
    expect(GREYBOX_M0.mode ?? MAP_MODE.Sandbox).toBe(MAP_MODE.Sandbox);
    expect(DEV_ROOM.mode ?? MAP_MODE.Sandbox).toBe(MAP_MODE.Sandbox);
  });

  test("a raid map declares everything a raid needs", () => {
    // The rules read these directly; a raid map missing any of them would be a
    // raid with no doors, no loot, or nothing to be afraid of.
    expect(zonesOf(SPIRE).length).toBeGreaterThanOrEqual(4);
    expect(zonesOf(SPIRE).some((z) => z.late === true)).toBe(true);
    expect(SPIRE.vaults!.length).toBeGreaterThan(0);
    expect(SPIRE.routes!.length).toBeGreaterThan(0);
    expect(SPIRE.spawns.length).toBe(8);
  });

  test("every vault is guarded", () => {
    // A vault nobody is watching is a vault you walk to. The leash is what
    // makes a guard a guard — see `DroneRuntime.leashSq`.
    for (const vault of SPIRE.vaults!) {
      const guard = SPIRE.routes!.find(
        (r) =>
          (r.leashMetres ?? 0) > 0 &&
          Math.hypot(r.nodes[0]!.x - vault.x, r.nodes[0]!.z - vault.z) <= (r.leashMetres ?? 0),
      );
      expect(guard).toBeDefined();
    }
  });
});

function countBits(n: number): number {
  let c = 0;
  for (let i = 0; i < 32; i++) if ((n & (1 << i)) !== 0) c++;
  return c;
}
