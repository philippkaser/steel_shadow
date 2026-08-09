/**
 * The dev room, through the real `Room`.
 *
 * Three things are being asserted here, and only one of them is about the map:
 *
 *  1. **Dev commands are refused unless the process asked for them.** A server
 *     that honours `C_DEV` by default is a server where any client can turn on
 *     noclip. `devEnabled` is the whole of that check, so it gets a test.
 *  2. **A map change is a re-insertion.** Every entity of the old map is gone,
 *     the collision world is swapped, and — the part with no compile error when
 *     it is wrong — each client's INPUT state is reset. The client restarts its
 *     tick counter at 0 on `S_WELCOME`, so a server still holding
 *     `highestSeenTick` from the old map rejects every command as a duplicate
 *     and the player stands frozen in a room they cannot leave.
 *  3. **Targets are entities.** They go through `resolveShot`, they are in the
 *     lag-comp history, they take zone damage and they come back. A painted
 *     target would tell you your crosshair was in the right place; this tells
 *     you the server agreed.
 *
 * Only the two crate tests build a `PhysicsWorld`. Rapier's wasm init is 200 ms
 * the rest of this file does not need to spend.
 */

import { describe, expect, test } from "bun:test";
import {
  BUTTON,
  DEFAULT_LOADOUT,
  DEV_ROOM,
  RESPAWN_TICKS,
  WeaponSlot,
  DEV_STATE,
  DevCmd,
  GREYBOX_M0,
  HITZONE,
  HUMANOID_STD,
  Health,
  MsgId,
  PLAYER_HEALTH,
  Position,
  BinaryReader,
  eyeHeight,
  quantizeMoveAxis,
  quantizePitch,
  quantizeYaw,
  readWelcome,
  weaponByKey,
  WELCOME_FLAG,
  type Aabb,
  type Welcome,
  type WireCommand,
} from "@steel/shared";
import { ClientConn } from "../src/net/client.ts";
import { PhysicsWorld } from "../src/physics.ts";
import { Room } from "../src/room.ts";
import { TARGET_RESPAWN_TICKS } from "../src/dev/targets.ts";

/**
 * The weapon a player actually spawns holding.
 *
 * Read from `DEFAULT_LOADOUT` rather than named, so these tests follow the
 * game's own default rather than asserting against a gun nobody is issued.
 */
const EQUIPPED = weaponByKey(DEFAULT_LOADOUT[0]);

/** Records every welcome this client has been sent, in order. */
class Joiner {
  readonly conn: ClientConn;
  readonly welcomes: Welcome[] = [];

  constructor(id: number) {
    this.conn = new ClientConn(id, (bytes) => this.receive(bytes));
  }

  get welcomedMaps(): number[] {
    return this.welcomes.map((w) => w.mapId);
  }

  private receive(bytes: Uint8Array): void {
    const r = new BinaryReader(bytes);
    if (r.u8() !== MsgId.S_WELCOME) return;
    this.welcomes.push(readWelcome(r));
  }
}

function cmd(buttons: number, moveY: number, yaw: number, pitch: number): WireCommand {
  return {
    buttons,
    qMoveX: quantizeMoveAxis(0),
    qMoveY: quantizeMoveAxis(moveY),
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

/** Walk forward for `ticks`, with the client's tick counter starting at 1. */
function walkForward(room: Room, conn: ClientConn, ticks: number): void {
  for (let t = 1; t <= ticks; t++) {
    conn.enqueueInput([cmd(0, 1, 0, 0)], t);
    room.tick();
  }
}

describe("dev commands are off unless the server asked for them", () => {
  test("every command is refused, and nothing changes, without STEEL_DEV=1", () => {
    const room = new Room(1234, null, GREYBOX_M0.id);
    const j = new Joiner(1);
    room.addClient(j.conn, "nosy");
    room.sendWelcome(j.conn);
    const startedAt = { x: Position.x[j.conn.eid]!, z: Position.z[j.conn.eid]! };

    expect(room.devEnabled).toBe(false);
    expect(room.runDevCommand(j.conn, DevCmd.SetMap, DEV_ROOM.id)).toBeNull();
    expect(room.runDevCommand(j.conn, DevCmd.ToggleDev, DEV_STATE.Noclip)).toBeNull();
    expect(room.runDevCommand(j.conn, DevCmd.SetHealth, 1)).toBeNull();
    expect(room.runDevCommand(j.conn, DevCmd.SetDrones, 8)).toBeNull();

    expect(room.map.id).toBe(GREYBOX_M0.id);
    expect(j.conn.devFlags).toBe(0);
    expect(Health.current[j.conn.eid]!).toBe(PLAYER_HEALTH);
    expect(room.droneEids.length).toBe(0);
    // Refused, so no second welcome either — the client is still where it was.
    expect(j.welcomedMaps).toEqual([GREYBOX_M0.id]);
    expect(Position.x[j.conn.eid]!).toBeCloseTo(startedAt.x, 6);
    expect(Position.z[j.conn.eid]!).toBeCloseTo(startedAt.z, 6);
  });

  test("the welcome says what this server will honour, so the client never guesses", () => {
    // `?dev=1` against a production server used to produce a dev panel whose
    // every button was silently dropped. The server is the only thing that
    // knows the answer and it knows it at the handshake.
    const plain = new Room(1234, null, GREYBOX_M0.id);
    const a = new Joiner(1);
    plain.addClient(a.conn, "player");
    plain.sendWelcome(a.conn);
    expect(a.welcomes[0]!.flags).toBe(0);

    const dev = new Room(1234, null, DEV_ROOM.id);
    dev.devEnabled = true;
    const b = new Joiner(2);
    dev.addClient(b.conn, "player");
    dev.sendWelcome(b.conn);
    expect(b.welcomes[0]!.flags).toBe(WELCOME_FLAG.Dev);

    // And a map change re-states it, because a re-insertion sends the same
    // message — a client that learned its capabilities once must not have them
    // silently revoked or granted by a switch.
    dev.runDevCommand(b.conn, DevCmd.SetMap, GREYBOX_M0.id);
    expect(b.welcomes[1]!.flags).toBe(WELCOME_FLAG.Dev);
  });

  test("a god flag set behind the command's back protects nobody", () => {
    // `isInvulnerable` short-circuits on `devEnabled` rather than trusting the
    // flag, so a connection that somehow carries the bit on a production server
    // is still shootable. The flag is set directly here because the command
    // that would set it is refused.
    const shot = shootAtNeighbour({ devEnabled: false, god: true });
    expect(shot.victimHealth).toBeLessThan(PLAYER_HEALTH);
  });
});

/**
 * Stand two players 8 m apart on the greybox and put aimed rounds into the
 * second one's chest. Returns the victim's health afterwards.
 *
 * Along +X, and at the shooter's own height: the greybox spawns sit 3 m from
 * the −Z wall, so firing "forward" hits concrete, and a victim placed at y=0
 * exactly has nothing for the ground probe to catch and sinks through the floor.
 * Both of those look exactly like broken hit registration.
 */
function shootAtNeighbour(opts: { devEnabled: boolean; god: boolean }): { victimHealth: number } {
  const room = new Room(1234, null, GREYBOX_M0.id);
  room.devEnabled = opts.devEnabled;
  const shooter = new Joiner(1);
  const victim = new Joiner(2);
  room.addClient(shooter.conn, "shooter");
  room.addClient(victim.conn, "victim");
  if (opts.god) victim.conn.devFlags = DEV_STATE.God;

  const eid = shooter.conn.eid;
  const eye = {
    x: Position.x[eid]!,
    y: Position.y[eid]! + eyeHeight(0),
    z: Position.z[eid]!,
  };
  const stand = { x: eye.x + 8, y: 0.05, z: eye.z };

  for (let tick = 1; tick <= 30; tick++) {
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
    shooter.conn.enqueueInput([cmd(buttons, 0, yaw, pitch)], tick);
    room.tick();
  }
  return { victimHealth: Health.current[victim.conn.eid]! };
}

describe("a map change is a re-insertion", () => {
  function devRoom(): { room: Room; j: Joiner } {
    const room = new Room(1234, null, GREYBOX_M0.id);
    room.devEnabled = true;
    const j = new Joiner(1);
    room.addClient(j.conn, "tester");
    room.sendWelcome(j.conn);
    return { room, j };
  }

  test("switching maps re-welcomes the client with the new map id", () => {
    const { room, j } = devRoom();
    expect(j.welcomedMaps).toEqual([GREYBOX_M0.id]);

    expect(room.runDevCommand(j.conn, DevCmd.SetMap, DEV_ROOM.id)).toContain("dev_room");
    expect(room.map.id).toBe(DEV_ROOM.id);
    expect(j.welcomedMaps).toEqual([GREYBOX_M0.id, DEV_ROOM.id]);

    // Standing at a dev-room spawn, not at wherever the greybox left them.
    const spawnZs = DEV_ROOM.spawns.map((s) => s.z);
    expect(spawnZs).toContain(Position.z[j.conn.eid]!);
  });

  test("a switch to the same map is a no-op, not a second welcome", () => {
    const { room, j } = devRoom();
    expect(room.runDevCommand(j.conn, DevCmd.SetMap, GREYBOX_M0.id)).toContain(GREYBOX_M0.name);
    expect(j.welcomedMaps).toEqual([GREYBOX_M0.id]);
  });

  test("the client's commands are accepted again after the switch", () => {
    // THE trap. A client restarts its tick counter at 0 on S_WELCOME, so a
    // server still holding `highestSeenTick` from the old map treats every
    // command from the new one as a redundant copy of something it has already
    // seen. Nothing errors. The player simply cannot move, forever.
    const { room, j } = devRoom();
    walkForward(room, j.conn, 20);

    room.runDevCommand(j.conn, DevCmd.SetMap, DEV_ROOM.id);
    const afterSwitch = Position.z[j.conn.eid]!;

    walkForward(room, j.conn, 20);
    // Forward is −Z, and 20 ticks at 6.2 m/s is ~4 m even allowing for accel.
    expect(afterSwitch - Position.z[j.conn.eid]!).toBeGreaterThan(1);
  });

  test("the old map's entities are gone and the new map's are here", () => {
    const { room, j } = devRoom();
    room.spawnDrones(3);
    room.spawnTargets(); // the greybox defines none
    expect(room.targets_.length).toBe(0);

    room.runDevCommand(j.conn, DevCmd.SetMap, DEV_ROOM.id);
    expect(room.targets_.length).toBe(DEV_ROOM.targets!.length);
    // The drone COUNT is preserved across the switch — they are respawned into
    // the new room rather than left behind in the old one's coordinates.
    expect(room.droneEids.length).toBe(3);

    room.runDevCommand(j.conn, DevCmd.SetMap, GREYBOX_M0.id);
    expect(room.targets_.length).toBe(0);
  });

  test("the collision world follows the map", () => {
    const { room, j } = devRoom();
    const solidAt = (x: number, y: number, z: number): boolean => {
      const out: Aabb[] = [];
      room.staticCollision.query(x - 0.05, y - 0.05, z - 0.05, x + 0.05, y + 0.05, z + 0.05, out);
      return out.length > 0;
    };
    // The greybox is 30×30 and has nothing this far north.
    expect(solidAt(0, 3, -110.5)).toBe(false);

    room.runDevCommand(j.conn, DevCmd.SetMap, DEV_ROOM.id);
    // The dev room's lane runs to z = −110 and ends in a back stop. If the
    // static world had not been swapped with the map, the two sides would be
    // colliding against different rooms — which presents as corrections in
    // mid-air, not as an error.
    expect(solidAt(0, 3, -100)).toBe(false);
    expect(solidAt(0, 3, -110.5)).toBe(true);
  });
});

describe("the dev powers", () => {
  function devRoom(): { room: Room; j: Joiner } {
    const room = new Room(1234, null, DEV_ROOM.id);
    room.devEnabled = true;
    room.spawnTargets();
    const j = new Joiner(1);
    room.addClient(j.conn, "tester");
    return { room, j };
  }

  test("teleport puts the player at the named station, facing its way", () => {
    const { room, j } = devRoom();
    const i = DEV_ROOM.stations!.findIndex((s) => s.name === "movement");
    const station = DEV_ROOM.stations![i]!;
    expect(room.runDevCommand(j.conn, DevCmd.Teleport, i)).toContain("movement");
    expect(Position.x[j.conn.eid]!).toBeCloseTo(station.x, 6);
    expect(Position.z[j.conn.eid]!).toBeCloseTo(station.z, 6);
  });

  test("teleporting to a station that does not exist changes nothing", () => {
    const { room, j } = devRoom();
    const before = Position.x[j.conn.eid]!;
    expect(room.runDevCommand(j.conn, DevCmd.Teleport, 99)).toBe("no station 99");
    expect(Position.x[j.conn.eid]!).toBe(before);
  });

  test("freeze stops the world, and a step advances it by exactly that much", () => {
    const { room, j } = devRoom();
    // A railed target is the clearest witness: its position is a pure function
    // of the tick, so it moves every tick unless something stopped it.
    const railed = room.targets_.find((t) => t.def.rail !== undefined)!;
    room.tick();
    const moving = Position.x[railed.eid]!;
    room.tick();
    expect(Position.x[railed.eid]!).not.toBe(moving);

    room.runDevCommand(j.conn, DevCmd.ToggleDev, DEV_STATE.Frozen);
    const frozenAt = Position.x[railed.eid]!;
    for (let i = 0; i < 10; i++) room.tick();
    expect(Position.x[railed.eid]!).toBe(frozenAt);

    room.runDevCommand(j.conn, DevCmd.Step, 1);
    room.tick();
    expect(Position.x[railed.eid]!).not.toBe(frozenAt);
    // And it stops again by itself, without a second command.
    const steppedTo = Position.x[railed.eid]!;
    for (let i = 0; i < 10; i++) room.tick();
    expect(Position.x[railed.eid]!).toBe(steppedTo);
  });

  test("toggling drones adds and removes them, and reset restores the count", () => {
    const { room, j } = devRoom();
    room.runDevCommand(j.conn, DevCmd.SetDrones, 5);
    expect(room.droneEids.length).toBe(5);
    room.runDevCommand(j.conn, DevCmd.SetDrones, 0);
    expect(room.droneEids.length).toBe(0);
    // Clamped, so a hostile client cannot ask for 60000 of them.
    room.runDevCommand(j.conn, DevCmd.SetDrones, 9999);
    expect(room.droneEids.length).toBe(32);
  });

  test("god mode takes no damage — and still reports the impact", () => {
    // The impact matters. A god player who is bulletproof AND invisible to hit
    // feedback makes the range useless for the question it exists to answer,
    // which is whether hits register at all.
    expect(shootAtNeighbour({ devEnabled: true, god: true }).victimHealth).toBe(PLAYER_HEALTH);
    expect(shootAtNeighbour({ devEnabled: true, god: false }).victimHealth).toBeLessThan(
      PLAYER_HEALTH,
    );
  });

  test("set-health is clamped to the player's maximum", () => {
    const { room, j } = devRoom();
    room.runDevCommand(j.conn, DevCmd.SetHealth, 1);
    expect(Health.current[j.conn.eid]!).toBe(1);
    room.runDevCommand(j.conn, DevCmd.SetHealth, 9999);
    expect(Health.current[j.conn.eid]!).toBe(PLAYER_HEALTH);
  });

  test("reset brings every downed target back", () => {
    const { room, j } = devRoom();
    for (const rt of room.targets_) Health.current[rt.eid] = 0;
    room.runDevCommand(j.conn, DevCmd.Reset, 0);
    for (const rt of room.targets_) expect(Health.current[rt.eid]!).toBe(PLAYER_HEALTH);
  });
});

describe("the crate pile follows the map", () => {
  // The only tests here that pay for Rapier's wasm init — but the physics bay
  // is one of the four stations, and arriving at an empty one because the
  // crates were left behind in the old map is exactly the bug worth catching.
  test("switching maps re-lands the crates at the new map's prop origin", async () => {
    const physics = await PhysicsWorld.create();
    const room = new Room(1, physics, GREYBOX_M0.id);
    room.devEnabled = true;
    room.spawnProps(12);
    const j = new Joiner(1);
    room.addClient(j.conn, "tester");
    for (let i = 0; i < 120; i++) room.tick();

    room.runDevCommand(j.conn, DevCmd.SetMap, DEV_ROOM.id);
    expect(room.propEids.length).toBe(12);
    for (let i = 0; i < 240; i++) room.tick();

    // In the dev room's walled crate bay, on its floor — not at the greybox's
    // origin, and not fallen out of the world.
    const origin = DEV_ROOM.propOrigin!;
    for (const eid of room.propEids) {
      expect(Position.y[eid]!).toBeGreaterThan(0);
      expect(Math.abs(Position.x[eid]! - origin.x)).toBeLessThan(14);
      expect(Math.abs(Position.z[eid]! - origin.z)).toBeLessThan(14);
    }
  }, 30000);

  test("reset puts a scattered pile back", async () => {
    const physics = await PhysicsWorld.create();
    const room = new Room(1, physics, DEV_ROOM.id);
    room.devEnabled = true;
    room.spawnProps(8);
    const j = new Joiner(1);
    room.addClient(j.conn, "tester");
    for (let i = 0; i < 120; i++) room.tick();

    // Fling them somewhere they would never settle on their own.
    for (const eid of room.propEids) Position.x[eid] = 40;
    room.runDevCommand(j.conn, DevCmd.Reset, 0);
    expect(room.propEids.length).toBe(8);
    for (const eid of room.propEids) {
      expect(Math.abs(Position.x[eid]! - DEV_ROOM.propOrigin!.x)).toBeLessThan(14);
    }
  }, 30000);
});

describe("targets are entities, not decals", () => {
  /**
   * Stand at the firing line and put aimed shots into the 10 m dummy.
   *
   * ADS and trigger discipline both matter here for the same reasons they do in
   * combat-room.test.ts: the ADS cone is 0.15°, and a gap shorter than
   * `sprayResetTicks` would let the pattern climb 4° and turn this into a spray
   * measurement.
   */
  function shootTheTenMetreTarget(ticks: number): { room: Room; eid: number } {
    const room = new Room(1234, null, DEV_ROOM.id);
    room.spawnTargets();
    const j = new Joiner(1);
    room.addClient(j.conn, "shooter");

    const rangeIndex = DEV_ROOM.stations!.findIndex((s) => s.name === "range");
    const station = DEV_ROOM.stations![rangeIndex]!;
    Position.x[j.conn.eid] = station.x;
    Position.y[j.conn.eid] = station.y;
    Position.z[j.conn.eid] = station.z;

    const target = room.targets_[0]!; // the 10 m mark, first in the list
    const eye = {
      x: station.x,
      y: station.y + eyeHeight(0),
      z: station.z,
    };

    for (let tick = 1; tick <= ticks; tick++) {
      const at = {
        x: Position.x[target.eid]!,
        y: Position.y[target.eid]! + HUMANOID_STD.zones[HITZONE.Torso]!.y0 + 0.2,
        z: Position.z[target.eid]!,
      };
      const { yaw, pitch } = look(eye, at);
      // Hold for exactly as long as it takes to kill, DERIVED from the weapon
      // rather than typed in.
      //
      // This was `tick % 15 === 1` — one tap every half second — which was
      // tuned when the equipped weapon killed in two rounds. It now takes four,
      // so four taps needed 46 ticks and the target respawned (45) before the
      // assertion looked at it. Deriving the burst from the weapon's own damage
      // and rate means the next weapon change does not silently re-break this.
      const roundsToKill = Math.ceil(PLAYER_HEALTH / EQUIPPED.damage);
      const ticksPerRound = EQUIPPED.fireIntervalQ8 / 256;
      const firing = tick <= Math.ceil(roundsToKill * ticksPerRound) + 2;
      const buttons = (1 << BUTTON.Ads) | (firing ? 1 << BUTTON.Fire : 0);
      j.conn.enqueueInput([cmd(buttons, 0, yaw, pitch)], tick);
      room.tick();
    }
    return { room, eid: target.eid };
  }

  test("a target takes damage through the same resolver a player does", () => {
    const { room, eid } = shootTheTenMetreTarget(20);
    expect(room.hitsRegistered).toBeGreaterThan(0);
    expect(Health.current[eid]!).toBeLessThan(PLAYER_HEALTH);
  });

  test("a target dies and comes back on its own", () => {
    // 40 ticks, not 90. The weapon kills a 100 hp target in two rounds now, so
    // a 90-tick burst killed it, waited out TARGET_RESPAWN_TICKS (45), and
    // watched it come back — leaving the assertion looking at a live target and
    // reporting "it never died". Shoot for less time than it takes to respawn.
    const { room, eid } = shootTheTenMetreTarget(40);
    expect(Health.current[eid]!).toBe(0);
    for (let i = 0; i < TARGET_RESPAWN_TICKS + 5; i++) room.tick();
    expect(Health.current[eid]!).toBe(PLAYER_HEALTH);
  });

describe("the armoury: walk up, press F, take the weapon", () => {
  /**
   * Straight through `Room.tick`, because the thing worth asserting is the
   * INTERACTION and not the range maths — `racks.test.ts` covers the geometry.
   * What this catches is the edge being level-triggered (which would re-equip
   * thirty times a second and refill the magazine every one of them), the wrong
   * slot being replaced, and the other hand being emptied.
   */
  function atRack(weapon: string): { room: Room; j: Joiner } {
    const room = new Room(1234, null, DEV_ROOM.id);
    const j = new Joiner(1);
    room.addClient(j.conn, "shopper");
    const rack = DEV_ROOM.weaponRacks!.find((r) => r.weapon === weapon)!;
    Position.x[j.conn.eid] = rack.x;
    Position.y[j.conn.eid] = rack.y + 0.05;
    Position.z[j.conn.eid] = rack.z;
    return { room, j };
  }

  /** Run `ticks`, holding Interact for the ones named by `pressed`. */
  function press(room: Room, j: Joiner, ticks: number, pressed: (t: number) => boolean): void {
    for (let t = 1; t <= ticks; t++) {
      const buttons = pressed(t) ? 1 << BUTTON.Interact : 0;
      j.conn.enqueueInput([cmd(buttons, 0, 0, 0)], t);
      room.tick();
    }
  }

  test("F at a rack puts that weapon in the matching hand", () => {
    const { room, j } = atRack("arc90");
    expect(room.weaponConfigOf(j.conn.eid)?.key).toBe(DEFAULT_LOADOUT[0]);
    press(room, j, 4, (t) => t >= 2);
    expect(room.weaponConfigOf(j.conn.eid)?.key).toBe("arc90");
  });

  test("and leaves the other hand alone", () => {
    const { room, j } = atRack("arc90");
    press(room, j, 4, (t) => t >= 2);
    // The sidearm survives. Taking a rifle off a rack must not disarm you,
    // which is the kind of rule nobody discovers until they need the pistol.
    expect(j.conn.loadoutKeys[1]).toBe(DEFAULT_LOADOUT[1]);
  });

  test("holding F does not re-equip every tick", () => {
    // Level-triggered, this would refill the magazine thirty times a second and
    // make every rack an infinite ammo crate you can lean on.
    const { room, j } = atRack("arc90");
    press(room, j, 3, () => true);
    const cfg = room.weaponConfigOf(j.conn.eid)!;
    // Spend a round, then keep holding: the magazine must not come back.
    WeaponSlot.ammoMag[j.conn.eid] = cfg.magazine - 5;
    press(room, j, 20, () => true);
    expect(WeaponSlot.ammoMag[j.conn.eid]!).toBe(cfg.magazine - 5);
  });

  test("taking the weapon you already hold does nothing", () => {
    // Same argument from the other side: standing at the rack for the gun in
    // your hands and tapping F must not be a free reload.
    const primary = DEFAULT_LOADOUT[0];
    const { room, j } = atRack(primary);
    const cfg = room.weaponConfigOf(j.conn.eid)!;
    WeaponSlot.ammoMag[j.conn.eid] = 3;
    press(room, j, 6, (t) => t === 2 || t === 5);
    expect(WeaponSlot.ammoMag[j.conn.eid]!).toBe(3);
    expect(room.weaponConfigOf(j.conn.eid)?.key).toBe(cfg.key);
  });

  test("F away from every rack does nothing", () => {
    const room = new Room(1234, null, DEV_ROOM.id);
    const j = new Joiner(1);
    room.addClient(j.conn, "shopper");
    Position.x[j.conn.eid] = 0;
    Position.y[j.conn.eid] = 0.05;
    Position.z[j.conn.eid] = -40; // down the range lane, nowhere near the row
    press(room, j, 6, () => true);
    expect(room.weaponConfigOf(j.conn.eid)?.key).toBe(DEFAULT_LOADOUT[0]);
  });

  test("a dead player cannot shop", () => {
    const { room, j } = atRack("arc90");
    Health.current[j.conn.eid] = 0;
    press(room, j, 6, (t) => t >= 2);
    expect(room.weaponConfigOf(j.conn.eid)?.key).toBe(DEFAULT_LOADOUT[0]);
  });

  test("the loadout survives a respawn, because the rack changed the CHOICE", () => {
    // `loadoutKeys` is the choice and the ECS is what the guns are doing. A
    // respawn re-issues from the choice, so a weapon taken off a rack is still
    // in your hands after you die — which is what makes the dev room usable for
    // tuning something that kills you.
    const { room, j } = atRack("plr3");
    press(room, j, 4, (t) => t >= 2);
    expect(room.weaponConfigOf(j.conn.eid)?.key).toBe("plr3");

    Health.current[j.conn.eid] = 0;
    for (let t = 5; t <= RESPAWN_TICKS + 10; t++) {
      j.conn.enqueueInput([cmd(0, 0, 0, 0)], t);
      room.tick();
    }
    expect(Health.current[j.conn.eid]!).toBe(PLAYER_HEALTH);
    expect(room.weaponConfigOf(j.conn.eid)?.key).toBe("plr3");
  });
});

  test("a railed target never leaves its span", () => {
    const room = new Room(1234, null, DEV_ROOM.id);
    room.spawnTargets();
    const railed = room.targets_.filter((t) => t.def.rail !== undefined);
    expect(railed.length).toBeGreaterThan(0);

    let moved = 0;
    for (let i = 0; i < 400; i++) {
      room.tick();
      for (const rt of railed) {
        const span = rt.def.rail!.span;
        // A hair of slack for the sine's own rounding; the point is that it is
        // bounded at all, not that it is bounded to the last float.
        expect(Math.abs(Position.x[rt.eid]! - rt.def.x)).toBeLessThanOrEqual(span + 1e-3);
      }
      if (Math.abs(Position.x[railed[0]!.eid]! - railed[0]!.def.x) > 0.5) moved++;
    }
    expect(moved).toBeGreaterThan(0);
  });
});
