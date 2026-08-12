/**
 * The dev console's command table.
 *
 * ── Why a console replaced the panel ────────────────────────────────────────
 *
 * The dev panel was a wall of buttons over the middle of the screen and a set
 * of global key bindings, and both halves were in the way:
 *
 *  - It **obscured the thing it was for**. Every capture of a weapon, a beam or
 *    a grade had a column of buttons across it, and `?hud=0` — the switch that
 *    takes the interface away so a frame can be judged — took the controls with
 *    it. The tool and the subject could not be on screen at once.
 *  - Its **key bindings owned keys the game wanted**. `1`–`9` teleported, which
 *    stopped being free the moment weapons had slots; `M`, `N`, `G`, `P`, `0`
 *    and `.` were each one collision away from the same problem. A dev binding
 *    that also does something in the game is a dev binding that makes whatever
 *    you were about to look at untrue.
 *
 * A console has neither problem. It is one key, it is only on screen while you
 * are typing into it, and it takes no bindings at all — while it is open the
 * game receives nothing, and while it is closed it receives nothing.
 *
 * ── Why the table is here and not in the component ──────────────────────────
 *
 * Everything in this file is a pure function of a string, which is what makes
 * the console testable without a DOM: `parseCommand` turns a line into an
 * action or an error, and the component's only job is to render the result and
 * put the action on the wire. Argument validation, name completion and the help
 * text all come from one table, so a command cannot exist without documenting
 * itself or drift out of sync with its own completion.
 */

import {
  ALL_MAPS,
  ALL_WEAPONS,
  DEV_STATE,
  DevCmd,
  WeaponSlotKind,
  mapById,
  weaponByKey,
  type GameMap,
} from "@steel/shared";

/** What running a line produced. */
export type ConsoleAction =
  | {
      kind: "send";
      cmd: number;
      arg: number;
      echo: string;
      /**
       * Where to point the player's aim, radians, once the command has gone.
       *
       * Only `tp` sets it, and it is here rather than on the server because a
       * command carries ABSOLUTE angles — the M1 deviation — so the client's
       * own aim arrives on the next tick and overwrites anything authority set.
       * `Room.teleportClient` had been setting a station's yaw for one tick and
       * losing it ever since the console was built, which meant `tp` moved you
       * and never turned you.
       *
       * The console is the right place for it: it already resolved the station
       * by name out of map data both sides hold, so it knows the answer without
       * anything new going on the wire.
       */
      aimYaw?: number;
    }
  | { kind: "print"; lines: string[] }
  | { kind: "error"; text: string }
  | { kind: "close" };

export interface CommandSpec {
  readonly name: string;
  /** Argument shape, for the help line. `[]` means no arguments. */
  readonly usage: string;
  readonly help: string;
  /** Candidate completions for the first argument, or null if it takes none. */
  readonly complete: (() => string[]) | null;
  readonly run: (args: string[], ctx: ConsoleContext) => ConsoleAction;
}

/**
 * What the console needs to know about the world to answer a command.
 *
 * Deliberately tiny and deliberately passed in: the table stays a pure function
 * of its inputs, so a test can ask "what does `tp range` do on the dev room"
 * without a server, a socket or a scene.
 */
export interface ConsoleContext {
  /** The map the player is currently on. Drives `tp`'s completion and errors. */
  readonly map: GameMap;
  /** `WELCOME_FLAG.Dev` — whether the server will honour any of this at all. */
  readonly devHonoured: boolean;
}

function err(text: string): ConsoleAction {
  return { kind: "error", text };
}

/** A `find` that reports what it looked for and what was available. */
function pick(what: string, name: string, options: readonly string[]): string | ConsoleAction {
  const lower = name.toLowerCase();
  const exact = options.find((o) => o.toLowerCase() === lower);
  if (exact !== undefined) return exact;
  // A unique prefix is as good as the whole name, and it is most of why anyone
  // uses a console rather than a menu.
  const partial = options.filter((o) => o.toLowerCase().startsWith(lower));
  if (partial.length === 1) return partial[0]!;
  if (partial.length > 1) return err(`ambiguous ${what} "${name}": ${partial.join(", ")}`);
  return err(`no ${what} "${name}". try: ${options.join(", ")}`);
}

/**
 * Every helper here returns "the value, or the reason it could not".
 *
 * A discriminated union rather than a throw, because a console must be able to
 * print the reason: `no station "rnge". try: hub, range, spray, …` is the whole
 * value of the tool over a row of buttons. `kind` is the discriminant, and no
 * legitimate value — a name, a number, a command spec — carries one.
 */
function isAction(v: unknown): v is ConsoleAction {
  return typeof v === "object" && v !== null && "kind" in v;
}

/** Parse an integer argument, defaulting when absent. */
function int(name: string, raw: string | undefined, fallback: number): number | ConsoleAction {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return err(`${name} must be a number, got "${raw}"`);
  return Math.trunc(n);
}

const mapNames = (): string[] => ALL_MAPS.map((m) => m.name);
const weaponKeys = (): string[] => ALL_WEAPONS.map((w) => w.key);
const stationNames = (ctx: ConsoleContext): string[] =>
  (ctx.map.stations ?? []).map((s) => s.name);

export const COMMANDS: readonly CommandSpec[] = [
  {
    name: "help",
    usage: "[command]",
    help: "list the commands, or explain one",
    complete: () => COMMANDS.map((c) => c.name),
    run: (args) => {
      const [which] = args;
      if (which !== undefined) {
        const c = COMMANDS.find((x) => x.name === which);
        if (c === undefined) return err(`no command "${which}"`);
        return { kind: "print", lines: [`${c.name} ${c.usage}`, `  ${c.help}`] };
      }
      return {
        kind: "print",
        lines: [
          "commands — prefixes work, tab completes",
          ...COMMANDS.map((c) => `  ${`${c.name} ${c.usage}`.padEnd(22)} ${c.help}`),
        ],
      };
    },
  },
  {
    name: "give",
    usage: "<weapon>",
    help: "equip a weapon into whichever hand it belongs in",
    complete: weaponKeys,
    run: (args) => {
      const [name] = args;
      if (name === undefined) return err("give <weapon>. try: " + weaponKeys().join(", "));
      const key = pick("weapon", name, weaponKeys());
      if (isAction(key)) return key;
      const cfg = weaponByKey(key);
      // The slot is the WEAPON's business (`slotKind`), not something the
      // player has to say. Asking for a hand would be asking them to know a
      // rule the config already encodes, and to get it wrong for the ARC-90.
      //
      // Only the named slot is touched: `SetLoadout` reads 0 as "empty this
      // hand" and 0xFF as "leave it alone". Without the second sentinel every
      // `give` would silently disarm the other hand, which is the kind of rule
      // nobody discovers until they reach for a sidearm that is not there.
      const arg =
        cfg.slotKind === WeaponSlotKind.Primary ? cfg.id | (0xff << 8) : 0xff | (cfg.id << 8);
      return { kind: "send", cmd: DevCmd.SetLoadout, arg, echo: `give ${cfg.name}` };
    },
  },
  {
    name: "map",
    usage: "<name>",
    help: "switch map — everyone is re-inserted",
    complete: mapNames,
    run: (args) => {
      const [name] = args;
      if (name === undefined) return err("map <name>. try: " + mapNames().join(", "));
      const picked = pick("map", name, mapNames());
      if (isAction(picked)) return picked;
      const m = ALL_MAPS.find((x) => x.name === picked)!;
      return { kind: "send", cmd: DevCmd.SetMap, arg: m.id, echo: `map ${m.name}` };
    },
  },
  {
    name: "tp",
    usage: "<station>",
    help: "teleport to one of this map's stations",
    complete: null, // context-dependent; supplied by `completions` below
    run: (args, ctx) => {
      const names = stationNames(ctx);
      if (names.length === 0) return err(`${ctx.map.name} has no stations`);
      const [name] = args;
      if (name === undefined) return err("tp <station>. try: " + names.join(", "));
      const picked = pick("station", name, names);
      if (isAction(picked)) return picked;
      const index = names.indexOf(picked);
      return {
        kind: "send",
        cmd: DevCmd.Teleport,
        arg: index,
        echo: `tp ${picked}`,
        // A station's yaw is the whole reason it is a station and not a
        // coordinate: it says stand HERE and look at THAT.
        aimYaw: ctx.map.stations?.[index]?.yaw,
      };
    },
  },
  {
    name: "noclip",
    usage: "",
    help: "fly, and pass through everything",
    complete: null,
    run: () => ({
      kind: "send",
      cmd: DevCmd.ToggleDev,
      arg: DEV_STATE.Noclip,
      echo: "noclip",
    }),
  },
  {
    name: "god",
    usage: "",
    help: "take no damage",
    complete: null,
    run: () => ({ kind: "send", cmd: DevCmd.ToggleDev, arg: DEV_STATE.God, echo: "god" }),
  },
  {
    name: "freeze",
    usage: "",
    help: "pause the sim — the player and the world both",
    complete: null,
    run: () => ({ kind: "send", cmd: DevCmd.ToggleDev, arg: DEV_STATE.Frozen, echo: "freeze" }),
  },
  {
    name: "step",
    usage: "[ticks]",
    help: "advance while frozen. 1 tick by default, 30 is a second",
    complete: null,
    run: (args) => {
      const n = int("ticks", args[0], 1);
      if (isAction(n)) return n;
      return { kind: "send", cmd: DevCmd.Step, arg: n, echo: `step ${n}` };
    },
  },
  {
    name: "drones",
    usage: "<count>",
    help: "keep this many drones alive",
    complete: null,
    run: (args) => {
      const n = int("count", args[0], 0);
      if (isAction(n)) return n;
      return { kind: "send", cmd: DevCmd.SetDrones, arg: n, echo: `drones ${n}` };
    },
  },
  {
    name: "hp",
    usage: "<health>",
    help: "set your own health — 1 to test the low-health HUD",
    complete: null,
    run: (args) => {
      const n = int("health", args[0], 100);
      if (isAction(n)) return n;
      return { kind: "send", cmd: DevCmd.SetHealth, arg: n, echo: `hp ${n}` };
    },
  },
  {
    name: "raid",
    usage: "<seconds>",
    help: "wind the raid clock — `raid 241` is one second before the fourth door",
    complete: null,
    run: (args) => {
      const n = int("seconds", args[0], 60);
      if (isAction(n)) return n;
      return { kind: "send", cmd: DevCmd.SetRaidClock, arg: n, echo: `raid ${n}s` };
    },
  },
  {
    name: "cores",
    usage: "<count>",
    help: "put data cores in your own bag",
    complete: null,
    run: (args) => {
      const n = int("count", args[0], 1);
      if (isAction(n)) return n;
      return { kind: "send", cmd: DevCmd.SetCores, arg: n, echo: `cores ${n}` };
    },
  },
  {
    name: "reset",
    usage: "",
    help: "put the targets, drones and crates back",
    complete: null,
    run: () => ({ kind: "send", cmd: DevCmd.Reset, arg: 0, echo: "reset" }),
  },
  {
    name: "close",
    usage: "",
    help: "close the console (or press escape)",
    complete: null,
    run: () => ({ kind: "close" }),
  },
];

/**
 * Turn a typed line into something to do.
 *
 * Empty lines and unknown commands are the two cases worth being careful with:
 * an empty line should do nothing at all rather than print an error, and an
 * unknown command should say what WAS available rather than just refusing.
 */
export function parseCommand(line: string, ctx: ConsoleContext): ConsoleAction | null {
  const parts = line.trim().split(/\s+/).filter((p) => p.length > 0);
  if (parts.length === 0) return null;
  const [name, ...args] = parts;

  const spec = resolveCommand(name!);
  if (isAction(spec)) return spec;

  if (!ctx.devHonoured) {
    // The server decides, and it says so at the handshake (`WELCOME_FLAG.Dev`).
    // Sending anyway would produce a console where every command succeeds
    // silently and nothing changes, which is the exact failure the capability
    // byte was added to prevent.
    return err(
      `this server was not started with STEEL_DEV=1, so "${spec.name}" would be dropped`,
    );
  }
  return spec.run(args, ctx);
}

/** Resolve a command name, allowing a unique prefix. */
function resolveCommand(name: string): CommandSpec | ConsoleAction {
  const picked = pick("command", name, COMMANDS.map((c) => c.name));
  if (isAction(picked)) return picked;
  return COMMANDS.find((c) => c.name === picked)!;
}

/**
 * Candidates for tab completion, given a partially typed line.
 *
 * Completes the command when there is no space yet, and the first argument
 * afterwards. Two levels is all the table has, and a third would be inventing
 * a grammar for commands that do not have one.
 */
export function completions(line: string, ctx: ConsoleContext): string[] {
  const trailingSpace = /\s$/.test(line);
  const parts = line.trim().split(/\s+/).filter((p) => p.length > 0);

  if (parts.length === 0) return COMMANDS.map((c) => c.name);
  if (parts.length === 1 && !trailingSpace) {
    const prefix = parts[0]!.toLowerCase();
    return COMMANDS.map((c) => c.name).filter((n) => n.startsWith(prefix));
  }

  const spec = resolveCommand(parts[0]!);
  if (isAction(spec)) return [];
  // `tp` is the one whose options depend on where you are, so it is answered
  // here rather than by a closure that would have to capture the context.
  const options = spec.name === "tp" ? stationNames(ctx) : (spec.complete?.() ?? []);
  const prefix = (trailingSpace ? "" : (parts[1] ?? "")).toLowerCase();
  return options.filter((o) => o.toLowerCase().startsWith(prefix));
}

/** The longest string every candidate starts with. What tab actually inserts. */
export function commonPrefix(options: readonly string[]): string {
  if (options.length === 0) return "";
  let prefix = options[0]!;
  for (const o of options) {
    while (!o.toLowerCase().startsWith(prefix.toLowerCase())) prefix = prefix.slice(0, -1);
  }
  return prefix;
}

/** The banner, printed once when the console first opens. */
export function banner(ctx: ConsoleContext): string[] {
  return [
    `STEEL SHADOW console — ${mapById(ctx.map.id).name}`,
    ctx.devHonoured
      ? "type help. tab completes, up/down is history, escape closes."
      : "this server was NOT started with STEEL_DEV=1 — every command will be refused.",
  ];
}
