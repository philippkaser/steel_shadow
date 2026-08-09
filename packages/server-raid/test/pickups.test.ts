/**
 * Pickups: what gets taken, what gets left, and what comes back.
 *
 * `takePickups` is pure, so this tests it directly rather than through a Room.
 * The rule that matters most is the one about not consuming a pickup that would
 * do nothing — it is the difference between walking over ammunition with a full
 * reserve and destroying it.
 */

import { describe, expect, test } from "bun:test";
import {
  BUTTON,
  Health,
  PICKUP,
  Position,
  type WireCommand,
  createCharacterState,
  quantizeMoveAxis,
  quantizePitch,
  quantizeYaw,
} from "@steel/shared";
import { ClientConn } from "../src/net/client.ts";
import { Room } from "../src/room.ts";
import {
  type PickupGrant,
  type PickupRuntime,
  stepPickups,
  takePickups,
} from "../src/pickups.ts";

const grant = (): PickupGrant => ({ ammoRounds: 0, packs: 0 });

function ammoAt(x: number, eid = 1): PickupRuntime {
  return { eid, def: { x, y: 0.5, z: 0, kind: "ammo" }, respawnAt: 0 };
}
function healthAt(x: number, eid = 2): PickupRuntime {
  return { eid, def: { x, y: 0.5, z: 0, kind: "health" }, respawnAt: 0 };
}

describe("taking pickups", () => {
  test("standing on ammo fills the reserve and marks it for respawn", () => {
    const p = [ammoAt(0)];
    const s = createCharacterState(0, 0, 0);
    const out = takePickups(p, s, 0, 120, 100, grant());
    expect(out.ammoRounds).toBe(PICKUP.ammoRounds);
    expect(p[0]!.respawnAt).toBe(100 + PICKUP.respawnTicks);
  });

  test("standing nowhere near it takes nothing", () => {
    const p = [ammoAt(20)];
    const s = createCharacterState(0, 0, 0);
    expect(takePickups(p, s, 0, 120, 100, grant()).ammoRounds).toBe(0);
    expect(p[0]!.respawnAt).toBe(0);
  });

  /**
   * The rule worth stating out loud.
   *
   * A pickup that cannot help you is left where it is, for a teammate or for
   * later. Consuming it silently destroys a resource, and the first time that
   * happens in a fight it reads as a bug — because it is one.
   */
  test("a full reserve leaves the ammunition on the floor", () => {
    const p = [ammoAt(0)];
    const s = createCharacterState(0, 0, 0);
    expect(takePickups(p, s, 120, 120, 100, grant()).ammoRounds).toBe(0);
    expect(p[0]!.respawnAt).toBe(0);
  });

  test("a partial reserve takes only what fits, and never overfills", () => {
    const p = [ammoAt(0)];
    const s = createCharacterState(0, 0, 0);
    // 10 rounds of room against a 60-round pickup.
    const out = takePickups(p, s, 110, 120, 100, grant());
    expect(out.ammoRounds).toBe(10);
    expect(p[0]!.respawnAt).not.toBe(0);
  });

  test("a full pack inventory leaves the health pack on the floor", () => {
    const p = [healthAt(0)];
    const s = createCharacterState(0, 0, 0);
    s.healthPacks = PICKUP.maxPacks;
    expect(takePickups(p, s, 0, 120, 100, grant()).packs).toBe(0);
    expect(p[0]!.respawnAt).toBe(0);
  });

  test("two pickups on the same tick are both taken, and neither double-counts", () => {
    const p = [ammoAt(0, 1), healthAt(0.2, 2)];
    const s = createCharacterState(0, 0, 0);
    const out = takePickups(p, s, 0, 120, 100, grant());
    expect(out.ammoRounds).toBe(PICKUP.ammoRounds);
    expect(out.packs).toBe(PICKUP.packsPerPickup);
  });

  /**
   * Two ammo pickups in one step must not exceed the reserve between them.
   * The running total is what makes that true; checking each against the
   * reserve it started the tick with would grant twice the room available.
   */
  test("two ammo pickups together respect one reserve cap", () => {
    const p = [ammoAt(0, 1), ammoAt(0.2, 3)];
    const s = createCharacterState(0, 0, 0);
    const out = takePickups(p, s, 90, 120, 100, grant());
    expect(out.ammoRounds).toBe(30);
    // The second one was not consumed, because the first filled the reserve.
    expect(p[1]!.respawnAt).toBe(0);
  });

  test("an already-taken pickup is not taken again", () => {
    const p = [ammoAt(0)];
    p[0]!.respawnAt = 500;
    const s = createCharacterState(0, 0, 0);
    expect(takePickups(p, s, 0, 120, 100, grant()).ammoRounds).toBe(0);
  });
});

describe("respawning", () => {
  test("comes back exactly when its timer is due, and not before", () => {
    const p = [ammoAt(0)];
    const s = createCharacterState(0, 0, 0);
    takePickups(p, s, 0, 120, 100, grant());
    const due = p[0]!.respawnAt;

    stepPickups(p, due - 1);
    expect(p[0]!.respawnAt).not.toBe(0);
    stepPickups(p, due);
    expect(p[0]!.respawnAt).toBe(0);

    // ...and is takeable again.
    expect(takePickups(p, s, 0, 120, due, grant()).ammoRounds).toBe(PICKUP.ammoRounds);
  });
});


/**
 * The half that only the server does: turning a completed channel into health.
 *
 * The client predicts the channel and never the health, so this path has no
 * client-side mirror and would go unexercised by every prediction test in the
 * suite. It is also the only part a player can actually feel.
 */
describe("the heal channel, through a real room", () => {
  /** A room with one client. Events are not this file's business. */
  function roomWithPlayer(): { room: Room; conn: ClientConn } {
    const room = new Room(1234, null);
    const conn = new ClientConn(1, () => {});
    room.addClient(conn, "medic");
    room.spawnPickups();
    return { room, conn };
  }

  function useCmd(): WireCommand {
    return {
      buttons: 1 << BUTTON.Use,
      qMoveX: quantizeMoveAxis(0),
      qMoveY: quantizeMoveAxis(0),
      qYaw: quantizeYaw(0),
      qPitch: quantizePitch(0),
      subtick: 0,
    };
  }

  function idleCmd(): WireCommand {
    return { ...useCmd(), buttons: 0 };
  }

  /** Run `n` ticks feeding one command each, so every tick is a real step. */
  function run(room: Room, conn: ClientConn, n: number, make: () => WireCommand): void {
    for (let i = 0; i < n; i++) {
      conn.enqueueInput([make()], tickCounter++);
      room.tick();
    }
  }
  let tickCounter = 1;

  test("a completed channel restores health, and only on completion", () => {
    const { room, conn } = roomWithPlayer();
    const eid = conn.eid;
    Health.current[eid] = 20;
    conn.healthPacks = 1;

    // Press and hold. `Use` is edge-triggered, so holding is safe.
    //
    // The channel is `healTicks` + 1 ticks long: the tick that STARTS it sets
    // the counter and does not decrement it, so a 30-tick channel completes on
    // the 31st. That is 1.03 s rather than 1.00 s, and it is written down here
    // rather than trimmed because the alternative — decrementing on the
    // starting tick — makes a 1-tick channel complete before it visibly began.
    const before = Health.current[eid]!;
    run(room, conn, PICKUP.healTicks, useCmd);
    // Still nothing — the channel has not finished.
    expect(Health.current[eid]).toBe(before);

    run(room, conn, 1, useCmd);
    expect(Health.current[eid]).toBe(before + PICKUP.healAmount);
    expect(conn.healthPacks).toBe(0);
  });

  test("healing cannot take you past your maximum", () => {
    const { room, conn } = roomWithPlayer();
    const eid = conn.eid;
    const max = Health.max[eid]!;
    Health.current[eid] = max - 5;
    conn.healthPacks = 1;

    run(room, conn, PICKUP.healTicks + 2, useCmd);
    expect(Health.current[eid]).toBe(max);
  });

  /**
   * A dead player's channel produces nothing. `stepHeal` cancels it on
   * `STATE.Downed`, and this asserts the server does not resurrect anyone by
   * completing one that was already cancelled.
   */
  test("a completed channel does not revive a dead player", () => {
    const { room, conn } = roomWithPlayer();
    const eid = conn.eid;
    Health.current[eid] = 40;
    conn.healthPacks = 1;

    run(room, conn, 1, useCmd);
    Health.current[eid] = 0;
    run(room, conn, PICKUP.healTicks + 4, useCmd);
    expect(Health.current[eid]).toBe(0);
  });

  test("walking onto a pickup grants it, and the pickup goes away", () => {
    const { room, conn } = roomWithPlayer();
    const eid = conn.eid;
    const pack = room.pickups_.find((p) => p.def.kind === "health");
    expect(pack).toBeDefined();

    Position.x[eid] = pack!.def.x;
    Position.y[eid] = pack!.def.y - 0.4;
    Position.z[eid] = pack!.def.z;

    run(room, conn, 1, idleCmd);

    expect(conn.healthPacks).toBeGreaterThan(0);
    expect(pack!.respawnAt).not.toBe(0);
    expect(Health.current[pack!.eid]).toBe(0);
  });
});
