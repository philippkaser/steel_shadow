/**
 * Combat through the real `Room.tick`.
 *
 * The unit tests cover the pieces; this covers the ORDER, which is the part
 * that has no compile error when it is wrong. Specifically: everything moves,
 * then history is recorded, then shots resolve. Resolve inside the movement
 * loop and whoever `Map` iteration reaches first gets a free tick of rewind.
 *
 * The room runs without Rapier here (`physics = null`), because none of this
 * touches props and wasm init is 200 ms this test does not need to spend.
 */

import { describe, expect, test } from "bun:test";
import {
  BUTTON,
  DevCmd,
  EventId,
  HIT_FLAG,
  HITZONE,
  HUMANOID_STD,
  Health,
  M1_DRONE,
  DEFAULT_LOADOUT,
  weaponByKey,
  PLAYER_HEALTH,
  Position,
  RESPAWN_TICKS,
  Rotation,
  WeaponSlot,
  BinaryReader,
  MsgId,
  createDecodedEventBatch,
  eyeHeight,
  quantizeMoveAxis,
  quantizePitch,
  quantizeYaw,
  readEventBatch,
  readHitConfirm,
  type WireCommand,
} from "@steel/shared";
import { ClientConn } from "../src/net/client.ts";
import { Room } from "../src/room.ts";

/**
 * The weapon a player actually spawns holding.
 *
 * Read from `DEFAULT_LOADOUT` rather than named, so these tests follow the
 * game's own default rather than asserting against a gun nobody is issued.
 */
const EQUIPPED = weaponByKey(DEFAULT_LOADOUT[0]);

/** Collect the events a client was actually sent, decoded. */
class Recorder {
  readonly conn: ClientConn;
  readonly hitConfirms: { victim: number; damage: number; zone: number; flags: number }[] = [];
  readonly types: number[] = [];

  constructor(id: number) {
    this.conn = new ClientConn(id, (bytes) => this.receive(bytes));
  }

  private receive(bytes: Uint8Array): void {
    const r = new BinaryReader(bytes);
    if (r.u8() !== MsgId.S_EVENT_BATCH) return; // snapshots are not our business
    const batch = createDecodedEventBatch();
    readEventBatch(r, batch);
    for (const e of batch.events) {
      this.types.push(e.type);
      if (e.type !== EventId.HIT_CONFIRM) continue;
      const rr = new BinaryReader(bytes);
      rr.skip(e.offset);
      const hc = { victim: 0, damage: 0, zone: 0, flags: 0 };
      readHitConfirm(rr, hc);
      this.hitConfirms.push(hc);
    }
    // Ack everything, so the queue behaves as it would with a live client.
    if (batch.events.length > 0) this.conn.events.ack(batch.events[batch.events.length - 1]!.seq);
  }
}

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

/** Yaw/pitch from `from` to `to`, in the sim's convention. */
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

/** A room with one client, no physics, and no drones unless asked for. */
function makeRoom(drones = 0): { room: Room; rec: Recorder } {
  const room = new Room(1234, null);
  const rec = new Recorder(1);
  room.addClient(rec.conn, "shooter");
  if (drones > 0) room.spawnDrones(drones);
  return { room, rec };
}

describe("hit zones, against a stationary player", () => {
  /**
   * Zone tests use a PLAYER, not a drone, and that is deliberate.
   *
   * A drone steers every tick: `stepDrone` runs before the history is recorded,
   * so it has already moved up to 11 cm from wherever a test put it by the time
   * a shot resolves. Against a 13 cm core that is the difference between a
   * reliable test and a coin toss, and what it would actually be measuring is
   * AI drift. A player with no queued commands HOLDS — `ClientConn.advance`
   * does not advance them at all — so they are exactly where they were put.
   */
  function twoPlayers(): { room: Room; shooter: Recorder; victim: Recorder } {
    const room = new Room(1234, null);
    const shooter = new Recorder(1);
    const victim = new Recorder(2);
    room.addClient(shooter.conn, "shooter");
    room.addClient(victim.conn, "victim");
    return { room, shooter, victim };
  }

  /** Fire `n` aimed single shots at a point on the victim and return the hits. */
  function shootAt(
    room: Room,
    shooter: Recorder,
    victimEid: number,
    zoneY: number,
    ticks = 16,
  ): void {
    const eid = shooter.conn.eid;
    const eye = {
      x: Position.x[eid]!,
      y: Position.y[eid]! + eyeHeight(0),
      z: Position.z[eid]!,
    };
    // Along +X: the greybox spawns sit on the room's −Z edge, 3 m from the
    // wall, so firing "forward" from spawn hits concrete. That is what the
    // first version of this test did, and it looked exactly like broken hit
    // registration rather than like bad test geometry.
    //
    // Placed at the spawn height, not at y=0. Dropping someone exactly on the
    // floor plane leaves the ground probe with nothing to catch and they sink
    // through it — which also looks like broken hit registration, from three
    // metres lower each second.
    const stand = { x: eye.x + 8, y: 0.05, z: eye.z };

    for (let tick = 1; tick <= ticks; tick++) {
      // Placed for the first few ticks, then left alone: the victim has no
      // queued commands, so the server simulates them with gravity and they
      // settle. Aiming at their SETTLED position rather than at the placement
      // is what makes the rewind sample a stack of identical rows.
      if (tick <= 3) {
        Position.x[victimEid] = stand.x;
        Position.y[victimEid] = stand.y;
        Position.z[victimEid] = stand.z;
      }
      const at = {
        x: Position.x[victimEid]!,
        y: Position.y[victimEid]! + zoneY,
        z: Position.z[victimEid]!,
      };
      const { yaw, pitch } = look(eye, at);
      // ADS and trigger discipline. Both matter: the ADS cone is 0.15° — 2 cm
      // at this range — and a gap shorter than `sprayResetTicks` would let the
      // pattern climb 4°, which is 56 cm and would make this a spray test.
      const firing = tick % 15 === 1;
      const buttons = (1 << BUTTON.Ads) | (firing ? 1 << BUTTON.Fire : 0);
      shooter.conn.enqueueInput([cmd(buttons, yaw, pitch)], tick);
      room.tick();
    }
  }

  test("a shot at the head is a headshot, and does more than the base damage", () => {
    const { room, shooter, victim } = twoPlayers();
    const before = Health.current[victim.conn.eid]!;
    shootAt(room, shooter, victim.conn.eid, HUMANOID_STD.zones[HITZONE.Head]!.y0);

    expect(room.shotsResolved).toBeGreaterThan(0);
    expect(shooter.hitConfirms.length).toBeGreaterThan(0);
    const hit = shooter.hitConfirms[0]!;
    expect(hit.zone).toBe(HITZONE.Head);
    expect(hit.victim).toBe(victim.conn.eid);
    expect(hit.damage).toBeGreaterThan(EQUIPPED.damage);
    expect(hit.flags & HIT_FLAG.Headshot).toBeTruthy();
    // A player, not AI.
    expect(hit.flags & HIT_FLAG.Ai).toBeFalsy();
    expect(Health.current[victim.conn.eid]!).toBeLessThan(before);
  });

  test("chest is a torso shot at base damage, knees are legs at less", () => {
    const a = twoPlayers();
    shootAt(a.room, a.shooter, a.victim.conn.eid, 1.1);
    const torso = a.shooter.hitConfirms[0]!;
    expect(torso.zone).toBe(HITZONE.Torso);
    expect(torso.damage).toBe(EQUIPPED.damage);

    const b = twoPlayers();
    shootAt(b.room, b.shooter, b.victim.conn.eid, 0.45);
    const legs = b.shooter.hitConfirms[0]!;
    expect(legs.zone).toBe(HITZONE.Legs);
    expect(legs.damage).toBeLessThan(torso.damage);
  });

  test("DAMAGE_TAKEN goes to the victim and HIT_CONFIRM to the shooter — never both", () => {
    // Broadcasting either is a free ESP feed. This is the test that keeps that
    // true when someone refactors the event routing.
    const { room, shooter, victim } = twoPlayers();
    shootAt(room, shooter, victim.conn.eid, 1.1);

    expect(shooter.hitConfirms.length).toBeGreaterThan(0);
    expect(shooter.types).not.toContain(EventId.DAMAGE_TAKEN);
    expect(victim.hitConfirms.length).toBe(0);
    expect(victim.types).toContain(EventId.DAMAGE_TAKEN);
  });

  test("the shooter never receives its own SHOT_FIRED", () => {
    // It already played the muzzle event locally the moment the trigger went
    // down. Sending it back is a second flash, one round trip late.
    const { room, shooter, victim } = twoPlayers();
    shootAt(room, shooter, victim.conn.eid, 1.1);
    expect(shooter.types).not.toContain(EventId.SHOT_FIRED);
    expect(victim.types).toContain(EventId.SHOT_FIRED);
  });

  test("enough shots kill, and the kill is broadcast to everyone", () => {
    const { room, shooter, victim } = twoPlayers();
    shootAt(room, shooter, victim.conn.eid, HUMANOID_STD.zones[HITZONE.Head]!.y0, 60);
    expect(Health.current[victim.conn.eid]!).toBe(0);
    expect(shooter.hitConfirms.some((h) => (h.flags & HIT_FLAG.Killed) !== 0)).toBe(true);
    // A kill feed is a design feature; unlike the two above, KILL is broadcast.
    expect(shooter.types).toContain(EventId.KILL);
    expect(victim.types).toContain(EventId.KILL);
  });

  test("a dead player respawns with a full magazine", () => {
    const { room, shooter, victim } = twoPlayers();
    shootAt(room, shooter, victim.conn.eid, HUMANOID_STD.zones[HITZONE.Head]!.y0, 60);
    expect(Health.current[victim.conn.eid]!).toBe(0);
    for (let i = 0; i < RESPAWN_TICKS + 5; i++) room.tick();
    expect(Health.current[victim.conn.eid]!).toBe(PLAYER_HEALTH);
    expect(WeaponSlot.ammoMag[victim.conn.eid]!).toBe(EQUIPPED.magazine);
  });

  test("firing at the floor registers nothing", () => {
    const room = new Room(1234, null);
    const rec = new Recorder(1);
    room.addClient(rec.conn, "shooter");
    for (let tick = 1; tick <= 12; tick++) {
      rec.conn.enqueueInput([cmd(1 << BUTTON.Fire, 0, -1.5)], tick);
      room.tick();
    }
    expect(room.shotsResolved).toBeGreaterThan(0);
    expect(room.hitsRegistered).toBe(0);
    expect(rec.hitConfirms.length).toBe(0);
  });

  test("a shot never registers against the shooter", () => {
    const room = new Room(1234, null);
    const rec = new Recorder(1);
    room.addClient(rec.conn, "shooter");
    for (let tick = 1; tick <= 12; tick++) {
      rec.conn.enqueueInput([cmd(1 << BUTTON.Fire, 0, 0)], tick);
      room.tick();
    }
    expect(room.hitsRegistered).toBe(0);
  });
});

/**
 * The beam, through the real `Room`.
 *
 * The thing worth asserting is PENETRATION, because it is the only part of the
 * weapon a unit test on `sim/weapons.ts` cannot see: the sim produces one
 * `FiredShot` per tick and knows nothing about how many bodies it goes through.
 * That decision lives in `Room.resolvePendingShots`, and getting it wrong would
 * not have crashed anything — it would have quietly shipped a death ray that
 * did single-target damage while its config said `pierce: 6`.
 */
describe("the discharge beam goes through people", () => {
  const BEAM = weaponByKey("arc90");

  /**
   * A shooter and `n` victims stood in a line along +X, one metre apart.
   *
   * Along +X for the same reason `shootAt` is: the greybox spawns sit 3 m from
   * the −Z wall, so firing "forward" from spawn hits concrete. At the spawn
   * height rather than y=0, or the ground probe has nothing to catch and they
   * sink through the floor.
   */
  function lineUp(n: number): { room: Room; shooter: Recorder; victims: Recorder[] } {
    const room = new Room(1234, null);
    // Through the real dev command rather than by assigning `loadoutKeys`, so
    // this exercises the path a player would actually take to hold the thing —
    // and so a broken `SetLoadout` fails here rather than only in a browser.
    // Secondary id 0 empties that slot: nothing here should be able to swap.
    room.devEnabled = true;
    const shooter = new Recorder(1);
    room.addClient(shooter.conn, "shooter");
    expect(room.runDevCommand(shooter.conn, DevCmd.SetLoadout, BEAM.id)).not.toBeNull();
    expect(room.weaponConfigOf(shooter.conn.eid)?.key).toBe(BEAM.key);
    const victims: Recorder[] = [];
    for (let i = 0; i < n; i++) {
      const v = new Recorder(2 + i);
      room.addClient(v.conn, `victim${i}`);
      victims.push(v);
    }
    return { room, shooter, victims };
  }

  /** Hold the trigger through the wind-up and `beamTicks` of discharge. */
  function beam(
    room: Room,
    shooter: Recorder,
    victims: Recorder[],
    beamTicks: number,
  ): void {
    const eid = shooter.conn.eid;
    const eye = {
      x: Position.x[eid]!,
      y: Position.y[eid]! + eyeHeight(0),
      z: Position.z[eid]!,
    };
    // `chargeTicks + beamTicks - 1`, because the tick the charge COMPLETES is
    // also the tick the first sample leaves: the beam catches and fires in the
    // same step. So `beamTicks: 1` is one sample and `beamTicks: 0` stops one
    // tick short of the discharge.
    const total = BEAM.beam.chargeTicks + beamTicks - 1;
    for (let tick = 1; tick <= total; tick++) {
      victims.forEach((v, i) => {
        // Held in place for the whole run. A victim with no queued commands is
        // simulated with gravity only, so re-placing them each tick keeps the
        // rewind sampling a stack of identical rows rather than a fall.
        Position.x[v.conn.eid] = eye.x + 6 + i * 1.5;
        Position.y[v.conn.eid] = 0.05;
        Position.z[v.conn.eid] = eye.z;
      });
      const first = victims[0]!.conn.eid;
      const at = {
        x: Position.x[first]!,
        y: Position.y[first]! + HUMANOID_STD.zones[HITZONE.Torso]!.y0 + 0.2,
        z: Position.z[first]!,
      };
      const { yaw, pitch } = look(eye, at);
      shooter.conn.enqueueInput([cmd(1 << BUTTON.Fire, yaw, pitch)], tick);
      room.tick();
    }
  }

  test("one sample damages everyone standing in the line", () => {
    const { room, shooter, victims } = lineUp(3);
    // Exactly one tick of discharge, so this cannot pass by accident through a
    // long beam eventually clipping each of them separately.
    beam(room, shooter, victims, 1);

    for (const v of victims) {
      expect(Health.current[v.conn.eid]!).toBeLessThan(PLAYER_HEALTH);
    }
    // And the shooter was told about all three, which is what makes it read as
    // one shot that went through people rather than three unrelated hits.
    expect(shooter.hitConfirms.length).toBe(3);
  });

  test("it stops at the pierce limit rather than going through everything", () => {
    // One more body than the config allows through. The last one must survive.
    const { room, shooter, victims } = lineUp(BEAM.beam.pierce + 1);
    beam(room, shooter, victims, 1);

    const hurt = victims.filter((v) => Health.current[v.conn.eid]! < PLAYER_HEALTH);
    expect(hurt.length).toBe(BEAM.beam.pierce);
    expect(Health.current[victims[victims.length - 1]!.conn.eid]!).toBe(PLAYER_HEALTH);
  });

  test("nothing comes out during the wind-up", () => {
    const { room, shooter, victims } = lineUp(1);
    beam(room, shooter, victims, 0);
    expect(room.hitsRegistered).toBe(0);
    expect(Health.current[victims[0]!.conn.eid]!).toBe(PLAYER_HEALTH);
  });
});

describe("drones are shootable", () => {
  test("a drone takes damage and eventually dies", () => {
    // Looser than the player tests on purpose: a drone steers every tick, so
    // per-shot accuracy against one measures AI drift, not registration. What
    // matters here is that a drone is a valid target at all — it is tracked in
    // the hitbox history, it resolves through the same code, and it dies.
    const { room, rec } = makeRoom(1);
    const drone = room.droneEids[0]!;
    const shooter = rec.conn.eid;
    const eye = {
      x: Position.x[shooter]!,
      y: Position.y[shooter]! + eyeHeight(0),
      z: Position.z[shooter]!,
    };
    const stand = { x: eye.x + 8, y: 1.2, z: eye.z };

    for (let tick = 1; tick <= 200 && Health.current[drone]! > 0; tick++) {
      Position.x[drone] = stand.x;
      Position.y[drone] = stand.y;
      Position.z[drone] = stand.z;
      const chassis = {
        x: stand.x,
        y: stand.y + M1_DRONE.hitbox.zones[HITZONE.Torso]!.y0 + 0.08,
        z: stand.z,
      };
      const { yaw, pitch } = look(eye, chassis);
      const firing = tick % 15 === 1;
      const buttons = (1 << BUTTON.Ads) | (firing ? 1 << BUTTON.Fire : 0);
      rec.conn.enqueueInput([cmd(buttons, yaw, pitch)], tick);
      room.tick();
    }

    expect(rec.hitConfirms.length).toBeGreaterThan(0);
    expect(rec.hitConfirms[0]!.victim).toBe(drone);
    expect(rec.hitConfirms[0]!.flags & HIT_FLAG.Ai).toBeTruthy();
    expect(Health.current[drone]!).toBe(0);
  });

  test("a drone's core is worth more than its chassis", () => {
    // Read off the config rather than shot at, for the reason above. The
    // geometry that makes the core reachable is asserted in hitbox.test.ts.
    const core = M1_DRONE.hitbox.zones[HITZONE.Head]!;
    const chassis = M1_DRONE.hitbox.zones[HITZONE.Torso]!;
    expect(core.damageMult).toBeGreaterThan(chassis.damageMult * 2);
    expect(core.radius).toBeLessThan(chassis.radius);
  });
});

describe("the tick order", () => {
  test("history is recorded AFTER movement, so the newest row is the present", () => {
    // If history were written before movement, the newest row would be one tick
    // stale and a shot with no rewind would resolve against where everyone was
    // last tick. Invisible in a static scene; obvious to anyone strafing.
    //
    // Note the rewind is 100 ms even here: `rewindMsFor(0)` is 0 + the 100 ms
    // interpolation buffer, because a client renders remotes in the past
    // whatever its ping. So the target is parked, and what is being checked is
    // that the ROWS exist and line up — a missing present-tick row shifts every
    // sample by one and shows up as a miss.
    const room = new Room(1234, null);
    const shooter = new Recorder(1);
    const victim = new Recorder(2);
    room.addClient(shooter.conn, "shooter");
    room.addClient(victim.conn, "victim");
    const eid = shooter.conn.eid;
    const eye = {
      x: Position.x[eid]!,
      y: Position.y[eid]! + eyeHeight(0),
      z: Position.z[eid]!,
    };
    const stand = { x: eye.x + 6, y: 0.05, z: eye.z };

    for (let tick = 1; tick <= 20; tick++) {
      if (tick <= 3) {
        Position.x[victim.conn.eid] = stand.x;
        Position.y[victim.conn.eid] = stand.y;
        Position.z[victim.conn.eid] = stand.z;
      }
      const at = {
        x: Position.x[victim.conn.eid]!,
        y: Position.y[victim.conn.eid]! + 1.1,
        z: Position.z[victim.conn.eid]!,
      };
      const { yaw, pitch } = look(eye, at);
      const firing = tick % 15 === 1;
      const buttons = (1 << BUTTON.Ads) | (firing ? 1 << BUTTON.Fire : 0);
      shooter.conn.enqueueInput([cmd(buttons, yaw, pitch)], tick);
      room.tick();
    }
    expect(shooter.hitConfirms.length).toBeGreaterThan(0);
    expect(room.history.tick).toBe(room.world.tick);
  });

  test("the room reports its tick cost against the ≤5ms budget", () => {
    const { room, rec } = makeRoom(3);
    for (let tick = 1; tick <= 30; tick++) {
      rec.conn.enqueueInput([cmd(1 << BUTTON.Fire, 0, 0)], tick);
      room.tick();
    }
    // Not a performance assertion — one client on a CI box proves nothing about
    // eight. It asserts the measurement exists and is plausible, so the /health
    // number is trustworthy when it does matter.
    expect(room.lastTickMs).toBeGreaterThanOrEqual(0);
    expect(room.lastTickMs).toBeLessThan(5);
  });
});

describe("aiming beats spraying, and that gap is the weapon's design", () => {
  /**
   * Fire at a drone parked `distance` away and report the hit rate.
   *
   * `spray` holds the trigger down; otherwise it places single shots with a gap
   * longer than `sprayResetTicks`, so the pattern never leaves index 0.
   *
   * The absolute numbers here are NOT stable enough to assert against: a drone
   * steers every tick, so it has moved up to 11 cm from where the test put it by
   * the time the shot resolves, and the server rewinds 100 ms on top of that.
   * The RATIO is stable, and the ratio is the thing the weapon is for.
   */
  function accuracy(spray: boolean, distance: number, ads: boolean): number {
    const { room, rec } = makeRoom(1);
    const drone = room.droneEids[0]!;
    const shooter = rec.conn.eid;

    // Stand the shooter in the doorway line, z=0.
    //
    // The greybox has a central divider at x∈[−1,1] running z −14..−4 and
    // 4..14, with a gap between. A 25 m shot along +X from the default spawn
    // (z=−11) goes straight through that divider — so an earlier version of
    // this test measured a wall and read it as "hip fire is inaccurate", which
    // it also is, but not for the reason being asserted.
    Position.z[shooter] = 0;
    const eye = {
      x: Position.x[shooter]!,
      y: Position.y[shooter]! + eyeHeight(0),
      z: 0,
    };
    const stand = { x: eye.x + distance, y: 1.2, z: 0 };

    // Rounds the PLAYER fired, counted from their magazine.
    //
    // `room.shotsResolved` cannot be the denominator: the drone shoots back and
    // its rounds resolve through the same function, so they land in that
    // counter too and drag the hit rate down by however aggressive the AI
    // happens to be. Summing magazine decrements is exact and survives reloads.
    let rounds = 0;
    let lastMag = WeaponSlot.ammoMag[shooter]!;
    for (let tick = 1; tick <= 150; tick++) {
      Position.x[drone] = stand.x;
      Position.y[drone] = stand.y;
      Position.z[drone] = stand.z;
      Health.current[drone] = M1_DRONE.health; // keep it alive to keep shooting
      const chassis = {
        x: stand.x,
        y: stand.y + M1_DRONE.hitbox.zones[HITZONE.Torso]!.y0 + 0.08,
        z: stand.z,
      };
      const { yaw, pitch } = look(eye, chassis);
      const firing = spray || tick % 15 === 1;
      const buttons = (ads ? 1 << BUTTON.Ads : 0) | (firing ? 1 << BUTTON.Fire : 0);
      rec.conn.enqueueInput([cmd(buttons, yaw, pitch)], tick);
      room.tick();

      const mag = WeaponSlot.ammoMag[shooter]!;
      if (mag < lastMag) rounds += lastMag - mag;
      lastMag = mag;
    }
    return rounds === 0 ? 0 : rec.hitConfirms.length / rounds;
  }

  test("a sustained hip-fire burst at 25 m mostly misses", () => {
    // Not a bug. A 2.4° hip cone at 25 m is a 1 m circle, the spray climbs 4°
    // after eight rounds, and a drone is half a metre wide. This is the number
    // that made the first end-to-end smoke run look broken.
    expect(accuracy(true, 25, false)).toBeLessThan(0.35);
  });

  test("aimed, disciplined shots are several times better at the same range", () => {
    // The other half of the claim, and the reason the first test is not simply
    // evidence that hit registration is broken.
    const sprayed = accuracy(true, 25, false);
    const placed = accuracy(false, 25, true);
    expect(placed).toBeGreaterThan(sprayed * 2);
    expect(placed).toBeGreaterThan(0.4);
  });

  test("closing the distance rescues HIP fire, but aimed fire never needed it", () => {
    // The honest version of "range matters". The ADS cone is 0.15° — 6.5 cm at
    // 25 m, against a 26 cm chassis — so aimed fire is limited by the drone's
    // own movement at both ranges, not by the range. Asserting that aiming
    // improves with proximity would be asserting something the weapon does not
    // do. The HIP cone is 2.4°, which is 33 cm at 8 m and 1.05 m at 25 m, and
    // that is a real and large difference.
    expect(accuracy(true, 8, false)).toBeGreaterThan(accuracy(true, 25, false) * 2);
    expect(accuracy(false, 25, true)).toBeGreaterThan(accuracy(true, 8, false));
  });
});

describe("drones shoot back", () => {
  test("a drone that sees a player damages them, and only they hear about it", () => {
    const room = new Room(99, null);
    const rec = new Recorder(1);
    room.addClient(rec.conn, "target");
    room.spawnDrones(1);
    const drone = room.droneEids[0]!;
    const player = rec.conn.eid;

    // Park the drone in front of the player, facing them.
    const px = Position.x[player]!;
    const pz = Position.z[player]!;

    const before = Health.current[player]!;
    for (let tick = 1; tick <= 120; tick++) {
      Position.x[drone] = px + 7;
      Position.y[drone] = 1.35;
      Position.z[drone] = pz;
      Rotation.yaw[drone] = Math.atan2(-(px - Position.x[drone]!), -(pz - Position.z[drone]!));
      rec.conn.enqueueInput([cmd(0, 0, 0)], tick);
      room.tick();
    }

    expect(Health.current[player]!).toBeLessThan(before);
    // DAMAGE_TAKEN goes only to the victim, and they are the only client.
    expect(rec.types).toContain(EventId.DAMAGE_TAKEN);
    // The victim is not the shooter, so they must NOT get a hit confirm.
    expect(rec.hitConfirms.length).toBe(0);
  });

  test("a drone needs line of sight — a wall stops it", () => {
    const room = new Room(99, null);
    const rec = new Recorder(1);
    room.addClient(rec.conn, "target");
    room.spawnDrones(1);
    const drone = room.droneEids[0]!;
    const player = rec.conn.eid;

    // The greybox room has a central divider from z=-14..-4 at x∈[-1,1].
    // Put the player one side of it and the drone the other.
    Position.x[player] = -4;
    Position.z[player] = -9;
    const before = Health.current[player]!;

    for (let tick = 1; tick <= 120; tick++) {
      Position.x[drone] = 4;
      Position.y[drone] = 1.35;
      Position.z[drone] = -9;
      rec.conn.enqueueInput([cmd(0, 0, 0)], tick);
      room.tick();
    }

    expect(Health.current[player]!).toBe(before);
  });
});
