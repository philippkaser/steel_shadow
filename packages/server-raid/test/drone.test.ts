/**
 * The drone flies like a machine, not like a cursor.
 *
 * The first version steered by assignment: its facing snapped to the target, it
 * held its height with a stiff proportional controller, and being shot did
 * nothing to it whatsoever. Every one of those is invisible in a screenshot and
 * obvious in a fight, so each gets a test that would fail if it came back.
 *
 * These run the real `Room.tick` rather than `stepDrone` directly, because the
 * ORDER is half the behaviour — the stagger is applied by the shot resolver,
 * which runs after the flight step, and a stagger applied inside the flight
 * step would be felt a tick early and by whoever `Map` iteration reached first.
 */

import { describe, expect, test } from "bun:test";
import {
  BUTTON,
  DEV_ROOM,
  DRONE_STATE,
  GREYBOX_M0,
  Health,
  INTERP_BUFFER_TICKS,
  M1_DRONE,
  Position,
  Rotation,
  TICK_HZ,
  Velocity,
  eyeHeight,
  mapWorldById,
  raycastWorld,
  quantizeMoveAxis,
  quantizePitch,
  quantizeYaw,
  type WireCommand,
} from "@steel/shared";
import {
  droneInstability,
  droneStateFlags,
  staggerDrone,
  strafeSignFor,
} from "../src/ai/drone.ts";
import { ClientConn } from "../src/net/client.ts";
import { Room } from "../src/room.ts";

function cmd(buttons: number, yaw: number, pitch: number): WireCommand {
  return {
    buttons,
    qMoveX: quantizeMoveAxis(0),
    qMoveY: quantizeMoveAxis(0),
    qYaw: quantizeYaw(yaw),
    qPitch: quantizePitch(pitch),
    subtick: 0,
  };
}

/**
 * Yaw carried across a forced reposition.
 *
 * The tests above put the drone back in place every tick, and `Rotation.yaw` is
 * the drone's own state — writing the parked bearing back would hand it a free
 * turn and defeat the thing being measured.
 */
const carried = new Map<number, number>();
function remember(eid: number): void {
  carried.set(eid, Rotation.yaw[eid]!);
}
function last(eid: number): number {
  return carried.get(eid) ?? Rotation.yaw[eid]!;
}

function look(
  from: { x: number; y: number; z: number },
  to: { x: number; y: number; z: number },
): { yaw: number; pitch: number } {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dz = to.z - from.z;
  return {
    yaw: Math.atan2(-dx, -dz),
    pitch: Math.atan2(dy, Math.sqrt(dx * dx + dz * dz)),
  };
}

/**
 * One player, one drone, no physics.
 *
 * `park` puts the drone a fixed distance in front of the player and points it
 * at them, and both halves matter. A drone's patrol waypoints are seeded from
 * its ENTITY ID, and bitECS recycles ids across the `Room`s a test file
 * creates — so a drone left to its own devices faces a different way depending
 * on which tests ran before it, and its 150° field of view then decides
 * whether it ever notices the player at all. That is not flakiness worth
 * tolerating in a test about reaction time.
 */
function setUp(): { room: Room; conn: ClientConn; drone: number } {
  const room = new Room(99, null, GREYBOX_M0.id);
  const conn = new ClientConn(1, () => {});
  room.addClient(conn, "target");
  room.spawnDrones(1);
  return { room, conn, drone: room.droneEids[0]! };
}

/** Put the drone `dist` along +X from the player, facing them, plus `turn`. */
function park(conn: ClientConn, drone: number, dist: number, turn = 0): void {
  const px = Position.x[conn.eid]!;
  const pz = Position.z[conn.eid]!;
  Position.x[drone] = px + dist;
  Position.y[drone] = 1.35;
  Position.z[drone] = pz;
  Rotation.yaw[drone] = Math.atan2(-(px - (px + dist)), -(pz - pz)) + turn;
}

describe("it has to turn before it can shoot", () => {
  test("a drone facing away cannot fire on the tick it acquires you", () => {
    // The old version assigned `Rotation.yaw` directly from the bearing to the
    // target, so acquiring somebody behind it and shooting them were the same
    // tick. That is what "reacts too fast" is, mechanically.
    const { room, conn, drone } = setUp();
    const player = conn.eid;
    const before = Health.current[player]!;
    park(conn, drone, 6, Math.PI); // 180° the wrong way

    // Half a second. Long enough that an instant-turn drone would have fired.
    for (let tick = 1; tick <= 15; tick++) {
      park(conn, drone, 6, 0);
      Rotation.yaw[drone] = last(drone); // keep only the drone's own slew
      conn.enqueueInput([cmd(0, 0, 0)], tick);
      room.tick();
      remember(drone);
    }
    expect(Health.current[player]!).toBe(before);

    // And it is not simply blind: given long enough it does come round and
    // shoot, which is what stops this passing for the wrong reason.
    for (let tick = 16; tick <= 200; tick++) {
      park(conn, drone, 6, 0);
      Rotation.yaw[drone] = last(drone);
      conn.enqueueInput([cmd(0, 0, 0)], tick);
      room.tick();
      remember(drone);
    }
    expect(Health.current[player]!).toBeLessThan(before);
  });

  test("the yaw slew never exceeds the configured turn rate", () => {
    const { room, conn, drone } = setUp();
    const perTick = M1_DRONE.flight.turnRateRad / TICK_HZ;
    let last = Rotation.yaw[drone]!;
    for (let tick = 1; tick <= 90; tick++) {
      conn.enqueueInput([cmd(0, 0, 0)], tick);
      room.tick();
      const now = Rotation.yaw[drone]!;
      let d = (now - last) % (Math.PI * 2);
      if (d > Math.PI) d -= Math.PI * 2;
      if (d < -Math.PI) d += Math.PI * 2;
      // Plus the wobble, which is folded into the same angle on purpose.
      expect(Math.abs(d)).toBeLessThanOrEqual(perTick + M1_DRONE.stability.wobbleRad + 1e-6);
      last = now;
    }
  });

  test("given time to line up, it does still shoot", () => {
    // The complement of the first test, and the one that stops "it has to turn"
    // from being satisfied by a drone that never fires at all.
    const { room, conn, drone } = setUp();
    const player = conn.eid;
    const before = Health.current[player]!;
    park(conn, drone, 6);
    for (let tick = 1; tick <= 150; tick++) {
      Position.x[drone] = Position.x[player]! + 6;
      Position.y[drone] = 1.35;
      Position.z[drone] = Position.z[player]!;
      conn.enqueueInput([cmd(0, 0, 0)], tick);
      room.tick();
    }
    expect(Health.current[player]!).toBeLessThan(before);
  });
});

describe("being shot destabilises it", () => {
  test("a hit knocks it bodily off its line and lifts it", () => {
    const { room, conn, drone } = setUp();
    for (let i = 0; i < 5; i++) {
      conn.enqueueInput([cmd(0, 0, 0)], i + 1);
      room.tick();
    }
    Velocity.x[drone] = 0;
    Velocity.y[drone] = 0;
    Velocity.z[drone] = 0;
    staggerDrone(drone, 1, 0, 0, 34);
    expect(Velocity.x[drone]!).toBeGreaterThan(0.5);
    expect(Velocity.y[drone]!).toBeGreaterThan(0);
  });

  test("the knock survives the next flight step — the hover is a spring, not a clamp", () => {
    // The old hover recomputed the whole vertical velocity from scratch every
    // tick, so a knock was erased before anyone could see it. This is that
    // regression: the drone must still be moving upward one tick later.
    const { room, conn, drone } = setUp();
    for (let i = 0; i < 5; i++) {
      conn.enqueueInput([cmd(0, 0, 0)], i + 1);
      room.tick();
    }
    const y0 = Position.y[drone]!;
    staggerDrone(drone, 0, 1, 0, 60);
    conn.enqueueInput([cmd(0, 0, 0)], 6);
    room.tick();
    expect(Position.y[drone]!).toBeGreaterThan(y0);
  });

  test("instability blocks the trigger and then decays", () => {
    const { room, conn, drone } = setUp();
    staggerDrone(drone, 1, 0, 0, 34);
    expect(droneInstability(drone)).toBeGreaterThan(M1_DRONE.stability.fireThreshold);

    // It recovers on its own, at the configured rate and no faster.
    const ticks = Math.ceil((droneInstability(drone) / M1_DRONE.stability.recoverPerSec) * TICK_HZ);
    for (let i = 0; i < ticks + 2; i++) {
      conn.enqueueInput([cmd(0, 0, 0)], i + 1);
      room.tick();
    }
    expect(droneInstability(drone)).toBe(0);
  });

  test("a drone under sustained fire deals less damage than one left alone", () => {
    // The claim the whole change rests on: shooting first is worth something.
    // Measured, not asserted — two identical rooms, one where the player keeps
    // their crosshair on the drone and one where they stand there.
    //
    // The drone is NOT held in place here. An earlier version parked it every
    // tick and had the player aim at the parking spot, which measured the
    // player missing a strafing target rather than the drone being suppressed,
    // and reported a 16% effect for a mechanic that is worth far more than
    // that. It is kept alive instead, so this measures its ability to shoot
    // rather than how fast a VK-9 kills it.
    function run(shootBack: boolean): number {
      const room = new Room(99, null, GREYBOX_M0.id);
      const conn = new ClientConn(1, () => {});
      room.addClient(conn, "target");
      room.spawnDrones(1);
      const drone = room.droneEids[0]!;
      const player = conn.eid;
      park(conn, drone, 6);

      // Summed per tick, not measured end-to-end: the player dies partway
      // through the undisturbed run and respawns at full health, so the
      // difference between the first and last reading is zero and the test
      // would silently pass by measuring nothing.
      let taken = 0;
      let last = Health.current[player]!;

      // The player aims at where the drone WAS, one interpolation buffer ago —
      // which is what a real client renders and what the server rewinds to.
      // Aiming at its live position is aiming 100 ms ahead of everything the
      // hit resolver believes, and against a strafing 26 cm chassis that is a
      // clean miss. An earlier version of this test did exactly that and
      // reported a 9% effect for a mechanic that turned out to be worth far
      // more; it was measuring lag compensation, not suppression.
      const seen: { x: number; y: number; z: number }[] = [];

      for (let tick = 1; tick <= 240; tick++) {
        Health.current[drone] = M1_DRONE.health;
        seen.push({ x: Position.x[drone]!, y: Position.y[drone]!, z: Position.z[drone]! });
        const past = seen[Math.max(0, seen.length - 1 - INTERP_BUFFER_TICKS)]!;
        const eye = {
          x: Position.x[player]!,
          y: Position.y[player]! + eyeHeight(0),
          z: Position.z[player]!,
        };
        const chassis = { x: past.x, y: past.y + 0.34, z: past.z };
        const { yaw, pitch } = look(eye, chassis);
        // Aimed, disciplined single shots — the way a competent player fights
        // a drone, and the only way that measures suppression rather than the
        // spray pattern. Held automatic fire climbs 2.5° over a magazine, which
        // at these ranges walks the burst clean over a 26 cm chassis: that
        // tests an uncompensating bot against the recoil, not the drone.
        const firing = shootBack && tick % 12 === 1;
        const buttons = (1 << BUTTON.Ads) | (firing ? 1 << BUTTON.Fire : 0);
        conn.enqueueInput([cmd(buttons, yaw, pitch)], tick);
        room.tick();

        const now = Health.current[player]!;
        if (now < last) taken += last - now;
        last = now;
      }
      return taken;
    }

    const undisturbed = run(false);
    const suppressed = run(true);
    expect(undisturbed).toBeGreaterThan(0);
    expect(suppressed).toBeLessThan(undisturbed * 0.6);
  });
});

describe("what it is doing is visible from outside", () => {
  /**
   * §19 built the wind-up, the aim gate and the stagger so a drone would be
   * READABLE, and then replicated `stateFlags = 0` — so from the outside a
   * drone either was not shooting you or was. These four bits are the fix, and
   * the thing to assert about them is not that they exist but that they agree
   * with the behaviour they describe: a lamp that lies on exactly the ticks it
   * matters is worse than no lamp.
   */
  test("a patrolling drone is dark, and one that has seen you is not", () => {
    const { room, conn, drone } = setUp();
    // Facing away, so it has not acquired anybody: every bit clear.
    park(conn, drone, 6, Math.PI);
    for (let tick = 1; tick <= 4; tick++) {
      park(conn, drone, 6, Math.PI);
      conn.enqueueInput([cmd(0, 0, 0)], tick);
      room.tick();
    }
    expect(droneStateFlags(drone, room.world.tick)).toBe(0);

    // Let it come round and settle on the player. Alert has to light up.
    let sawAlert = false;
    for (let tick = 5; tick <= 200; tick++) {
      park(conn, drone, 6, 0);
      Rotation.yaw[drone] = last(drone);
      conn.enqueueInput([cmd(0, 0, 0)], tick);
      room.tick();
      remember(drone);
      if ((droneStateFlags(drone, room.world.tick) & DRONE_STATE.Alert) !== 0) sawAlert = true;
    }
    expect(sawAlert).toBe(true);
  });

  test("the wind-up is on screen before the first round is", () => {
    // The telegraph, and the whole reason the byte is worth spending. If
    // `WindingUp` never appears before the player takes damage then the half
    // second `windUpTicks` buys is a delay rather than a tell.
    const { room, conn, drone } = setUp();
    const player = conn.eid;
    const before = Health.current[player]!;
    let windUpTick = -1;
    let hurtTick = -1;
    for (let tick = 1; tick <= 200; tick++) {
      park(conn, drone, 6, 0);
      Rotation.yaw[drone] = last(drone);
      conn.enqueueInput([cmd(0, 0, 0)], tick);
      room.tick();
      remember(drone);
      const f = droneStateFlags(drone, room.world.tick);
      if (windUpTick < 0 && (f & DRONE_STATE.WindingUp) !== 0) windUpTick = tick;
      if (hurtTick < 0 && Health.current[player]! < before) hurtTick = tick;
      if (hurtTick >= 0) break;
    }
    expect(windUpTick).toBeGreaterThanOrEqual(0);
    expect(hurtTick).toBeGreaterThan(windUpTick);
  });

  test("a stagger is visible, and it outranks firing", () => {
    // Ordering matters: a drone whose trigger is blocked must not read as one
    // that is shooting. `Staggered` is checked first in `droneStateFlags` for
    // exactly that reason, and this is what would catch it being reordered.
    const { room, conn, drone } = setUp();
    for (let tick = 1; tick <= 60; tick++) {
      park(conn, drone, 6, 0);
      Rotation.yaw[drone] = last(drone);
      conn.enqueueInput([cmd(0, 0, 0)], tick);
      room.tick();
      remember(drone);
    }
    staggerDrone(drone, 1, 0, 0, 60);
    const f = droneStateFlags(drone, room.world.tick);
    expect(f & DRONE_STATE.Staggered).not.toBe(0);
    expect(f & DRONE_STATE.Firing).toBe(0);
    expect(f & DRONE_STATE.WindingUp).toBe(0);
  });

  test("a dead drone says nothing at all", () => {
    const { room, conn, drone } = setUp();
    for (let tick = 1; tick <= 30; tick++) {
      park(conn, drone, 6, 0);
      Rotation.yaw[drone] = last(drone);
      conn.enqueueInput([cmd(0, 0, 0)], tick);
      room.tick();
      remember(drone);
    }
    Health.current[drone] = 0;
    expect(droneStateFlags(drone, room.world.tick)).toBe(0);
  });

  test("two drones do not orbit the same way", () => {
    // The strafe sign was a hardcoded `+1`, so every drone in the game circled
    // clockwise for its whole life and one lead solved all of them. Asserted
    // across a spread of entity ids rather than on one pair, because a hash
    // that happened to agree twice is not a bug.
    const signs = new Set<number>();
    for (let seed = 1; seed <= 24; seed++) {
      signs.add(strafeSignFor(seed * 7 + 3, seed));
    }
    expect(signs.size).toBe(2);
  });
});

describe("patrol", () => {
  /**
   * The bug: the room passed a hardcoded `{-17..17, -11..11}` patrol box — the
   * greybox's interior — to every map. On the dev room that put waypoints
   * inside the physics bay's wall, and a drone flew at one of them forever,
   * pinned at zero speed. Reported as "drones running in one direction".
   */
  test("no drone is ever stuck for long, on either map", () => {
    for (const map of [GREYBOX_M0, DEV_ROOM]) {
      const room = new Room(1, null, map.id);
      room.spawnDrones(4);
      const stalled = new Map<number, number>();
      for (const e of room.droneEids) stalled.set(e, 0);

      for (let tick = 1; tick <= 900; tick++) {
        room.tick();
        for (const e of room.droneEids) {
          const speed = Math.hypot(Velocity.x[e]!, Velocity.z[e]!);
          stalled.set(e, speed < 0.2 ? stalled.get(e)! + 1 : 0);
          // Two seconds of standing still on a patrol route is a drone that has
          // walked into something and cannot get out of it.
          expect(stalled.get(e)!).toBeLessThan(60);
        }
      }
    }
  });

  test("drones actually cover ground rather than orbiting their spawn", () => {
    const room = new Room(1, null, DEV_ROOM.id);
    room.spawnDrones(3);
    const start = room.droneEids.map((e) => ({ x: Position.x[e]!, z: Position.z[e]! }));
    let reach = 0;
    for (let tick = 1; tick <= 900; tick++) {
      room.tick();
      room.droneEids.forEach((e, i) => {
        reach = Math.max(
          reach,
          Math.hypot(Position.x[e]! - start[i]!.x, Position.z[e]! - start[i]!.z),
        );
      });
    }
    expect(reach).toBeGreaterThan(8);
  });

  test("a drone spawns and patrols inside its map's declared area", () => {
    // Not inside the last map's dimensions, which is what a hardcoded box is.
    const area = DEV_ROOM.patrol!;
    const room = new Room(7, null, DEV_ROOM.id);
    room.spawnDrones(4);
    for (const e of room.droneEids) {
      expect(Position.x[e]!).toBeGreaterThanOrEqual(area.minX - 1);
      expect(Position.x[e]!).toBeLessThanOrEqual(area.maxX + 1);
      expect(Position.z[e]!).toBeGreaterThanOrEqual(area.minZ - 1);
      expect(Position.z[e]!).toBeLessThanOrEqual(area.maxZ + 1);
    }
  });
});

describe("it hovers rather than holding a height", () => {
  /**
   * Height above whatever is under it, which is what the drone actually holds.
   * Absolute Y is the wrong measure: a patrolling drone flies over the
   * greybox's crates and cover, so its Y legitimately moves by more than a
   * metre while its clearance never changes.
   */
  function clearance(eid: number): number {
    const t = raycastWorld(
      mapWorldById(GREYBOX_M0.id),
      Position.x[eid]!,
      Position.y[eid]!,
      Position.z[eid]!,
      0,
      -1,
      0,
      12,
    );
    return t >= 0 ? t : Position.y[eid]!;
  }

  test("an idle drone bobs, and holds its clearance while doing it", () => {
    const { room, conn, drone } = setUp();
    // Held over one spot of open floor. A patrolling drone crosses the
    // greybox's cover, and its hover target is one downward raycast — so
    // clearance legitimately swings by a metre as it passes an edge, and
    // measuring that would be measuring the map, not the spring.
    const spot = { x: -12, z: 4 };
    const clearances: number[] = [];
    for (let tick = 1; tick <= 150; tick++) {
      Position.x[drone] = spot.x;
      Position.z[drone] = spot.z;
      conn.enqueueInput([cmd(0, 0, 0)], tick);
      room.tick();
      if (tick > 30) clearances.push(clearance(drone)); // let it settle first
    }
    const min = Math.min(...clearances);
    const max = Math.max(...clearances);
    expect(max - min).toBeGreaterThan(0.005); // it is never perfectly still
    expect(max - min).toBeLessThan(0.35); // and it is not wandering either
    expect(min).toBeGreaterThan(M1_DRONE.hoverHeight - 0.35);
  });

  test("knocked down, it comes back to its hover height on its own", () => {
    const { room, conn, drone } = setUp();
    const spot = { x: -12, z: 4 };
    const hold = (i: number): void => {
      Position.x[drone] = spot.x;
      Position.z[drone] = spot.z;
      conn.enqueueInput([cmd(0, 0, 0)], i);
      room.tick();
    };
    for (let i = 1; i <= 40; i++) hold(i);
    const settled = clearance(drone);
    staggerDrone(drone, 0, -1, 0, 60); // straight down
    let dipped = settled;
    for (let i = 41; i <= 130; i++) {
      hold(i);
      dipped = Math.min(dipped, clearance(drone));
    }
    expect(dipped).toBeLessThan(settled); // it was actually pushed down
    expect(clearance(drone)).toBeGreaterThan(settled - 0.2); // and it climbed back
  });
});
