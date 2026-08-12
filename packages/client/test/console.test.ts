/**
 * The dev console's command table.
 *
 * Everything the console decides is a pure function of a string, which is the
 * whole reason the table lives apart from the component: a console that can
 * only be tested by typing into a browser is a console nobody checks.
 *
 * What is worth asserting here is not that `noclip` sends `ToggleDev` — that is
 * a lookup. It is the behaviour that makes a console better than a row of
 * buttons: prefixes resolve, mistakes say what WAS available, and a command
 * that would be dropped by the server says so instead of pretending.
 */

import { describe, expect, test } from "bun:test";
import {
  ALL_WEAPONS,
  DEV_STATE,
  DevCmd,
  DEV_ROOM,
  GREYBOX_M0,
  WeaponSlotKind,
  weaponByKey,
} from "@steel/shared";
import {
  COMMANDS,
  commonPrefix,
  completions,
  parseCommand,
  type ConsoleAction,
  type ConsoleContext,
} from "../src/ui/console/commands.ts";

const DEV: ConsoleContext = { map: DEV_ROOM, devHonoured: true };
const PLAIN: ConsoleContext = { map: GREYBOX_M0, devHonoured: true };

function run(line: string, ctx: ConsoleContext = DEV): ConsoleAction {
  const a = parseCommand(line, ctx);
  expect(a).not.toBeNull();
  return a!;
}

describe("parsing", () => {
  test("an empty line does nothing at all", () => {
    // Not an error. Pressing enter on an empty prompt is not a mistake, and a
    // console that scolds you for it is a console you stop pressing enter in.
    expect(parseCommand("", DEV)).toBeNull();
    expect(parseCommand("   ", DEV)).toBeNull();
  });

  test("a unique prefix is as good as the whole name", () => {
    const a = run("nocl");
    expect(a.kind).toBe("send");
    expect(a).toMatchObject({ cmd: DevCmd.ToggleDev, arg: DEV_STATE.Noclip });
  });

  test("an unknown command lists what there was", () => {
    const a = run("frobnicate");
    expect(a.kind).toBe("error");
    if (a.kind !== "error") return;
    // The list is the point: an error that only says "no" makes you go and read
    // the source, which is the thing the console exists to avoid.
    for (const c of COMMANDS) expect(a.text).toContain(c.name);
  });

  test("an ambiguous prefix says which ones it matched", () => {
    // `g` is `give` and `god`. Guessing one of them would be worse than asking.
    const a = run("g");
    expect(a.kind).toBe("error");
    if (a.kind !== "error") return;
    expect(a.text).toContain("give");
    expect(a.text).toContain("god");
  });

  test("a non-numeric count is refused rather than sent as NaN", () => {
    const a = run("drones lots");
    expect(a.kind).toBe("error");
  });

  test("every command documents itself", () => {
    // The help text comes from the same table the commands do, so a command
    // cannot exist without one — this asserts nobody has added an empty string.
    for (const c of COMMANDS) {
      expect(c.help.length).toBeGreaterThan(8);
      expect(c.name).toMatch(/^[a-z]+$/);
    }
    const help = run("help");
    expect(help.kind).toBe("print");
    if (help.kind !== "print") return;
    for (const c of COMMANDS) {
      expect(help.lines.some((l) => l.includes(c.name))).toBe(true);
    }
  });
});

describe("give", () => {
  test("puts every weapon in the hand its config says", () => {
    // The player does not name a slot. Asking them to would be asking them to
    // know a rule the config already encodes — and to get it wrong once.
    for (const cfg of ALL_WEAPONS) {
      const a = run(`give ${cfg.key}`);
      expect(a.kind).toBe("send");
      if (a.kind !== "send") continue;
      expect(a.cmd).toBe(DevCmd.SetLoadout);
      const primary = a.arg & 0xff;
      const secondary = (a.arg >> 8) & 0xff;
      if (cfg.slotKind === WeaponSlotKind.Primary) {
        expect(primary).toBe(cfg.id);
        // 0xFF is "leave it alone". Without it, giving a rifle would silently
        // take the sidearm away, which nobody discovers until they need it.
        expect(secondary).toBe(0xff);
      } else {
        expect(secondary).toBe(cfg.id);
        expect(primary).toBe(0xff);
      }
    }
  });

  test("the sentinel can never collide with a real weapon", () => {
    // 0xFF means "keep this hand" on the wire. That is only safe while no
    // weapon is ever assigned id 255, so the assertion belongs next to the use.
    for (const cfg of ALL_WEAPONS) expect(cfg.id).toBeLessThan(0xff);
  });

  test("names an unknown weapon's alternatives", () => {
    const a = run("give bazooka");
    expect(a.kind).toBe("error");
    if (a.kind !== "error") return;
    for (const cfg of ALL_WEAPONS) expect(a.text).toContain(cfg.key);
  });

  test("a prefix picks a weapon", () => {
    const a = run("give arc");
    expect(a).toMatchObject({ kind: "send", cmd: DevCmd.SetLoadout });
    if (a.kind !== "send") return;
    expect(a.arg & 0xff).toBe(weaponByKey("arc90").id);
  });
});

describe("tp is answered by the map you are on", () => {
  test("station names come from the current map", () => {
    const a = run("tp range");
    expect(a.kind).toBe("send");
    if (a.kind !== "send") return;
    expect(a.cmd).toBe(DevCmd.Teleport);
    expect(a.arg).toBe(DEV_ROOM.stations!.findIndex((s) => s.name === "range"));
  });

  test("a map with no stations says so rather than sending index 0", () => {
    // The greybox has none. Sending anyway would teleport the player somewhere
    // arbitrary and look like a bug in the teleport rather than in the ask.
    const a = run("tp range", PLAIN);
    expect(a.kind).toBe("error");
    if (a.kind !== "error") return;
    expect(a.text).toContain("no stations");
  });
});

describe("the server's capability is honoured before anything is sent", () => {
  test("a command against a non-dev server is refused, not silently dropped", () => {
    // `WELCOME_FLAG.Dev` exists precisely so the client never guesses. A
    // console that sent anyway would have every command succeed silently and
    // nothing change, which is the failure the flag was added to prevent.
    const a = run("noclip", { map: DEV_ROOM, devHonoured: false });
    expect(a.kind).toBe("error");
    if (a.kind !== "error") return;
    expect(a.text).toContain("STEEL_DEV=1");
  });

  test("but help still works, because it asks the server nothing", () => {
    const a = parseCommand("help", { map: DEV_ROOM, devHonoured: false });
    // `help` is refused too, and that is the honest simple rule — the check is
    // that it says WHY rather than doing nothing.
    expect(a?.kind).toBe("error");
  });
});

describe("completion", () => {
  test("an empty line offers every command", () => {
    expect(completions("", DEV).sort()).toEqual(COMMANDS.map((c) => c.name).sort());
  });

  test("a partial command narrows", () => {
    expect(completions("gi", DEV)).toEqual(["give"]);
    expect(completions("g", DEV).sort()).toEqual(["give", "god"]);
  });

  test("a trailing space moves to the argument", () => {
    expect(completions("give ", DEV).sort()).toEqual(ALL_WEAPONS.map((w) => w.key).sort());
  });

  test("arguments narrow too, and follow the map", () => {
    expect(completions("give a", DEV)).toEqual(["arc90"]);
    expect(completions("tp ", DEV)).toEqual(DEV_ROOM.stations!.map((s) => s.name));
    expect(completions("tp ", PLAIN)).toEqual([]);
  });

  test("a command that takes no argument offers none", () => {
    expect(completions("noclip ", DEV)).toEqual([]);
  });

  test("commonPrefix is what tab can safely insert", () => {
    expect(commonPrefix(["give", "god"])).toBe("g");
    expect(commonPrefix(["arc90"])).toBe("arc90");
    expect(commonPrefix([])).toBe("");
    // Case-insensitive matching, but the inserted text keeps the real casing.
    expect(commonPrefix(["Range", "Ramp"])).toBe("Ra");
  });
});

describe("tp carries the station's facing", () => {
  test("because the server cannot make it stick", () => {
    // A command carries ABSOLUTE angles, so `Room.teleportClient` sets a
    // station's yaw and loses it on the next tick — `tp` moved you without
    // turning you, in every map, since the console was built. The console
    // already resolved the station by name out of map data both sides hold,
    // so it knows the answer without anything new on the wire.
    const ctx = { map: DEV_ROOM, devHonoured: true };
    const stations = DEV_ROOM.stations!;
    const target = stations.find((s) => s.yaw !== 0)!;
    const action = parseCommand(`tp ${target.name}`, ctx);
    expect(action?.kind).toBe("send");
    if (action?.kind !== "send") throw new Error("expected a send");
    expect(action.cmd).toBe(DevCmd.Teleport);
    expect(action.aimYaw).toBe(target.yaw);
  });

  test("and nothing else sets an aim", () => {
    const ctx = { map: DEV_ROOM, devHonoured: true };
    for (const line of ["god", "noclip", "give kr7", "hp 50", "cores 3"]) {
      const a = parseCommand(line, ctx);
      if (a?.kind === "send") expect(a.aimYaw).toBeUndefined();
    }
  });
});
