/**
 * The dev console. Backquote opens it, escape closes it.
 *
 * This replaces the dev panel, and the two problems it replaces are worth
 * naming because both are about a tool getting in the way of the thing it is
 * for — see the header of `console/commands.ts` for the argument.
 *
 * ── The one rule this component has ──────────────────────────────────────────
 *
 * **While the console is open the game gets no input, and while it is closed
 * the console gets none.** There is no third state. Pointer lock is released on
 * open (a captured pointer means the browser is sending mouse deltas to a game
 * that is not listening, and the player cannot reach anything else), and every
 * key is swallowed at the capture phase so that a `w` typed into the prompt
 * does not also walk the player into a wall.
 *
 * Everything above the input is `textContent` on nodes mutated through refs —
 * the same discipline `CombatHud` follows, for the same reason. React state
 * here is the console's own text, which changes when a person types, not at
 * 60 Hz.
 */

import { RAMP, mapById } from "@steel/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import type { GameClient } from "../game/loop.ts";
import {
  banner,
  commonPrefix,
  completions,
  parseCommand,
  type ConsoleContext,
} from "./console/commands.ts";

/** How many lines of scrollback to keep. Enough to hold a `help` and a mistake. */
const MAX_LINES = 120;

export interface ConsoleProps {
  client: GameClient | null;
  mapId: number;
  /** Whether the server advertised `WELCOME_FLAG.Dev`. */
  honoured: boolean;
  /** Told when the console opens or closes, so input can be gated. */
  onOpenChange?: (open: boolean) => void;
  /**
   * Whether to draw the one-line discoverability hint while closed.
   *
   * False under `?hud=0`, which is the mode a frame is MEASURED in. The console
   * itself still exists there — see the note on the mount site in `App.tsx`.
   */
  showHint?: boolean;
}

interface Line {
  text: string;
  kind: "in" | "out" | "err";
}

export function Console({ client, mapId, honoured, onOpenChange, showHint = true }: ConsoleProps) {
  const [open, setOpen] = useState(false);
  const [lines, setLines] = useState<Line[]>([]);
  const [value, setValue] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const scroll = useRef<HTMLDivElement>(null);

  /** Command history, newest last. `cursor` is -1 when not browsing it. */
  const history = useRef<string[]>([]);
  const cursor = useRef(-1);

  const clientRef = useRef(client);
  clientRef.current = client;
  const ctxRef = useRef<ConsoleContext>({ map: mapById(mapId), devHonoured: honoured });
  ctxRef.current = { map: mapById(mapId), devHonoured: honoured };

  const print = useCallback((text: string, kind: Line["kind"] = "out") => {
    setLines((prev) => [...prev, { text, kind }].slice(-MAX_LINES));
  }, []);

  // Server replies land here. They are the whole reason the console can tell
  // "refused" from "nothing happened".
  useEffect(() => {
    if (client === null) return;
    // A ref rather than a closure over `print` in the options: the client is
    // constructed once and its options are read once, so this is the seam that
    // lets a long-lived object talk to a component that remounts.
    devReplySink = (ok, text) => print(text, ok ? "out" : "err");
    return () => {
      devReplySink = null;
    };
  }, [client, print]);

  const toggle = useCallback(
    (next: boolean) => {
      setOpen(next);
      onOpenChange?.(next);
      if (next) {
        // A captured pointer while a text field has focus is the browser
        // sending mouse deltas to a game that is not listening, with no way out
        // except a key the console has swallowed.
        if (document.pointerLockElement !== null) document.exitPointerLock();
        setLines((prev) =>
          prev.length > 0 ? prev : banner(ctxRef.current).map((t) => ({ text: t, kind: "out" as const })),
        );
        // After the render that mounts the input.
        requestAnimationFrame(() => input.current?.focus());
      }
    },
    [onOpenChange],
  );

  /**
   * The two keys this component owns, and ONLY those two.
   *
   * Capture phase, so the game never sees a backquote or the escape that closes
   * the console. Everything else is deliberately left alone and reaches the
   * text field normally — `InputSampler` is switched off while the console is
   * open (`setEnabled`), which is the thing that actually stops a typed `w`
   * from walking the player into a wall.
   *
   * The first version of this swallowed every key here instead, and it could
   * not work: `stopPropagation` during CAPTURE prevents the event descending to
   * its target, so the console's own input never received a character and the
   * prompt was unusable. The phases cannot express "this element yes, that
   * listener no"; a flag on the listener can.
   */
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.code === "Backquote") {
        e.preventDefault();
        e.stopPropagation();
        toggle(!openRef.current);
        return;
      }
      if (openRef.current && e.code === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        toggle(false);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [toggle]);

  // `open` in a ref, because the listener above is installed once.
  const openRef = useRef(open);
  openRef.current = open;

  useEffect(() => {
    const el = scroll.current;
    if (el !== null) el.scrollTop = el.scrollHeight;
  }, [lines]);

  const submit = (): void => {
    const line = value;
    setValue("");
    cursor.current = -1;
    if (line.trim().length === 0) return;
    history.current.push(line);
    print(`> ${line}`, "in");

    const action = parseCommand(line, ctxRef.current);
    if (action === null) return;
    switch (action.kind) {
      case "print":
        for (const l of action.lines) print(l);
        return;
      case "error":
        print(action.text, "err");
        return;
      case "close":
        toggle(false);
        return;
      case "send":
        // The echo is local and immediate; the SERVER's answer arrives as a
        // reply and is what actually says whether it worked.
        clientRef.current?.sendDev(action.cmd, action.arg);
        // A teleport's FACING is the client's, because the aim is. See
        // `GameClient.setAim` — the server sets a station's yaw and loses it on
        // the next command, so `tp` moved you without turning you.
        if (action.aimYaw !== undefined) clientRef.current?.setAim(action.aimYaw);
        return;
    }
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>): void => {
    if (e.key === "Enter") {
      e.preventDefault();
      submit();
      return;
    }
    if (e.key === "Tab") {
      e.preventDefault();
      const options = completions(value, ctxRef.current);
      if (options.length === 0) return;
      const head = value.replace(/\S*$/, "");
      const prefix = commonPrefix(options);
      // Complete as far as every candidate agrees, then list what is left. The
      // list is the useful half: `give <tab>` with nothing typed should show
      // the five weapons rather than silently doing nothing.
      setValue(options.length === 1 ? `${head}${options[0]!} ` : `${head}${prefix}`);
      if (options.length > 1) print(options.join("  "));
      return;
    }
    if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      e.preventDefault();
      const h = history.current;
      if (h.length === 0) return;
      if (cursor.current === -1) cursor.current = h.length;
      cursor.current += e.key === "ArrowUp" ? -1 : 1;
      if (cursor.current < 0) cursor.current = 0;
      if (cursor.current >= h.length) {
        cursor.current = -1;
        setValue("");
        return;
      }
      setValue(h[cursor.current]!);
    }
  };

  if (!open) {
    // A one-line hint, so the console is discoverable without documentation.
    // It is the only thing this component draws when closed, and `?hud=0`
    // takes the HINT away — but not the console, which is the distinction the
    // dev panel never made. See the mount site in `App.tsx`.
    if (!showHint) return null;
    return (
      <div style={hint}>
        <style>{CSS}</style>` console
      </div>
    );
  }

  return (
    <div style={panel} className="ss-console">
      <style>{CSS}</style>
      <div ref={scroll} className="scroll">
        {lines.map((l, i) => (
          <div key={i} className={l.kind}>
            {l.text}
          </div>
        ))}
      </div>
      <div className="prompt">
        <span className="caret">&gt;</span>
        <input
          ref={input}
          value={value}
          spellCheck={false}
          autoComplete="off"
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={onKeyDown}
        />
      </div>
    </div>
  );
}

/**
 * Where a server reply goes.
 *
 * A module-level sink rather than a prop, because `GameClient` is constructed
 * once with its options and the console mounts and unmounts around it. One
 * nullable function is the smallest thing that bridges those two lifetimes;
 * a context or a store would be machinery for a single dev-only string.
 */
let devReplySink: ((ok: boolean, text: string) => void) | null = null;

/** Wired into `GameClientOptions.onDevReply` by `App`. */
export function pushDevReply(ok: boolean, text: string): void {
  devReplySink?.(ok, text);
}

const panel: React.CSSProperties = {
  position: "absolute",
  left: 0,
  right: 0,
  top: 0,
  height: "42%",
  display: "flex",
  flexDirection: "column",
  background: "rgba(8,8,10,0.93)",
  borderBottom: `1px solid ${RAMP.gunmetal}`,
  pointerEvents: "auto",
  zIndex: 50,
};

/**
 * The closed state: one dim line, bottom centre.
 *
 * Bottom centre because every other corner is taken — the net readout is top
 * left, the look readout under it, ammo and the loadout bottom right, health
 * bottom left. This is the only place a hint can sit without covering a number
 * somebody is reading, and it is dim enough (`gunmetal`, 10 px) to disappear
 * the moment you stop looking for it.
 */
const hint: React.CSSProperties = {
  position: "absolute",
  left: "50%",
  bottom: 6,
  transform: "translateX(-50%)",
  fontSize: 10,
  letterSpacing: "0.12em",
  color: RAMP.gunmetal,
  pointerEvents: "none",
};

const CSS = `
.ss-console { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
.ss-console .scroll {
  flex: 1; overflow-y: auto; padding: 10px 12px 4px; line-height: 1.5;
  white-space: pre-wrap; word-break: break-word;
}
.ss-console .scroll .out { color: ${RAMP.ash}; }
.ss-console .scroll .in  { color: ${RAMP.bone}; }
.ss-console .scroll .err { color: ${RAMP.flare}; }
.ss-console .prompt {
  display: flex; align-items: center; gap: 8px;
  padding: 6px 12px 10px; border-top: 1px solid #1a1a1e;
}
.ss-console .caret { color: ${RAMP.flare}; }
.ss-console input {
  flex: 1; background: transparent; border: none; outline: none;
  color: ${RAMP.bone}; font: inherit; letter-spacing: 0.04em;
}
`;
