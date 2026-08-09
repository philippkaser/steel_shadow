/**
 * The dev overlay: `?dev=1`.
 *
 * Map switching, teleports, and the dev powers. Every button here sends a
 * `C_DEV` on the websocket and changes nothing locally — the server is
 * authoritative over all of it, and a client that toggled its own noclip would
 * simply be corrected back into the floor.
 *
 * The server drops the whole message unless it was started with `STEEL_DEV=1`,
 * so this panel is inert against a normal server rather than being a cheat.
 * It says so, rather than leaving you to wonder why the buttons do nothing.
 *
 * Keys are bound as well as buttons because the useful ones are used while
 * holding the mouse: `Alt+1–6` teleport, `N` noclip, `G` god, `P` pause,
 * `.` step, `M` swap map, `R`… is reload, so reset is `0`.
 *
 * The teleports moved behind Alt when weapons gained slots: bare `1` and `2`
 * are weapon selection, the game's binding wins, and a dev key that silently
 * also swapped your gun is a dev key that makes whatever you were about to
 * look at untrue.
 */

import {
  ALL_MAPS,
  DEV_STATE,
  DevCmd,
  WeaponSlotKind,
  mapById,
  weaponByKey,
  weaponsForSlot,
  DEFAULT_LOADOUT,
} from "@steel/shared";
import { useEffect, useRef, useState } from "react";
import type { GameClient } from "../game/loop.ts";

/**
 * Everything that can go in each hand, straight from the config registry.
 *
 * Derived rather than listed, so dropping a fifth primary into
 * `config/weapons/` puts a button here without anyone editing this file — which
 * is the same promise architecture §8 makes about the sim, applied to the tool
 * that exercises it.
 */
const PRIMARIES = weaponsForSlot(WeaponSlotKind.Primary);
const SECONDARY = weaponByKey(DEFAULT_LOADOUT[1]);

export interface DevPanelProps {
  client: GameClient | null;
  mapId: number;
  /**
   * Whether the server advertised `WELCOME_FLAG.Dev`.
   *
   * Normally true, because that flag is what put this panel on screen. False
   * only when it was forced open with `?dev=1` against a server that will drop
   * every one of these messages — in which case the panel says so, rather than
   * leaving you to wonder why nothing happens.
   */
  honoured: boolean;
  /**
   * Draw nothing, but keep the key bindings.
   *
   * `?hud=0` renders the world alone so a frame can be measured without the
   * interface in it — but the dev keys are how `tools/measure-frame.mjs`
   * teleports between the fixed camera positions art-direction §5 asks the
   * budget to be checked from. Unmounting this component to hide it took the
   * teleports with it, and every station quietly measured the same frame.
   */
  hidden?: boolean;
}

/** Keys that are not already the game's. `R` is reload, `C` is crouch. */
const TOGGLE_KEYS: Record<string, number> = {
  KeyN: DEV_STATE.Noclip,
  KeyG: DEV_STATE.God,
  KeyP: DEV_STATE.Frozen,
};

export function DevPanel({ client, mapId, honoured, hidden = false }: DevPanelProps) {
  const map = mapById(mapId);
  const [flags, setFlags] = useState(0);
  const clientRef = useRef(client);
  clientRef.current = client;

  // Poll the authoritative flags rather than tracking them locally: the server
  // decides, and if a command is refused the panel must show that it was.
  useEffect(() => {
    const id = setInterval(() => {
      const c = clientRef.current;
      if (c !== null) setFlags(c.devFlags);
    }, 150);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const c = clientRef.current;
      if (c === null) return;
      const toggle = TOGGLE_KEYS[e.code];
      if (toggle !== undefined) {
        c.sendDev(DevCmd.ToggleDev, toggle);
        return;
      }
      if (e.code === "Period") {
        c.sendDev(DevCmd.Step, 1);
        return;
      }
      if (e.code === "Digit0") {
        c.sendDev(DevCmd.Reset, 0);
        return;
      }
      if (e.code === "KeyM") {
        const next = ALL_MAPS[(ALL_MAPS.findIndex((m) => m.id === mapId) + 1) % ALL_MAPS.length]!;
        c.sendDev(DevCmd.SetMap, next.id);
        return;
      }
      // Alt+1–9 teleport to a station, in the order the map lists them.
      //
      // ALT, because the bare digits are weapon slots now and the game's own
      // bindings win over the dev panel's — a dev key that also swaps your gun
      // is a dev key that makes the thing you were about to measure untrue.
      const digit = /^Digit([1-9])$/.exec(e.code);
      if (digit !== null && e.altKey) c.sendDev(DevCmd.Teleport, Number(digit[1]) - 1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [mapId]);

  const send = (cmd: number, arg = 0) => () => clientRef.current?.sendDev(cmd, arg);
  const on = (bit: number): boolean => (flags & bit) !== 0;

  // After the hooks, never before: bailing out earlier would change the hook
  // order between renders.
  if (hidden) return null;

  return (
    <div style={panel}>
      <div style={heading}>DEV — {map.name}</div>

      <div style={row}>
        {ALL_MAPS.map((m) => (
          <button
            key={m.id}
            style={m.id === mapId ? active : button}
            onClick={send(DevCmd.SetMap, m.id)}
          >
            {m.name}
          </button>
        ))}
        <span style={hint}>M</span>
      </div>

      {map.stations !== undefined && map.stations.length > 0 && (
        <>
          <div style={heading}>STATIONS</div>
          {map.stations.map((st, i) => (
            <div key={st.name} style={stationRow}>
              <button style={button} onClick={send(DevCmd.Teleport, i)}>
                alt+{i + 1}. {st.name}
              </button>
              <div style={note}>{st.note}</div>
            </div>
          ))}
        </>
      )}

      <div style={heading}>POWERS</div>
      <div style={row}>
        <button
          style={on(DEV_STATE.Noclip) ? active : button}
          onClick={send(DevCmd.ToggleDev, DEV_STATE.Noclip)}
        >
          noclip
        </button>
        <span style={hint}>N</span>
        <button
          style={on(DEV_STATE.God) ? active : button}
          onClick={send(DevCmd.ToggleDev, DEV_STATE.God)}
        >
          god
        </button>
        <span style={hint}>G</span>
      </div>
      <div style={row}>
        <button
          style={on(DEV_STATE.Frozen) ? active : button}
          onClick={send(DevCmd.ToggleDev, DEV_STATE.Frozen)}
        >
          pause
        </button>
        <span style={hint}>P</span>
        <button style={button} onClick={send(DevCmd.Step, 1)}>
          step
        </button>
        <span style={hint}>.</span>
        <button style={button} onClick={send(DevCmd.Step, 30)}>
          +1s
        </button>
      </div>

      {/* The armoury.
          Weapon ids rather than indices, because `ids.lock.json` is the only
          stable name a weapon has and an index would repoint itself the next
          time somebody dropped a JSON file into the config directory. The
          secondary is left alone: every one of these is a primary, and the
          server refuses a weapon put in the wrong hand anyway. */}
      <div style={heading}>PRIMARY</div>
      <div style={row}>
        {PRIMARIES.map((w) => (
          <button
            key={w.id}
            style={button}
            title={w.role}
            onClick={send(DevCmd.SetLoadout, w.id | (SECONDARY.id << 8))}
          >
            {w.name}
          </button>
        ))}
      </div>

      <div style={heading}>WORLD</div>
      <div style={row}>
        <span style={label}>drones</span>
        {[0, 1, 3, 8].map((n) => (
          <button key={n} style={button} onClick={send(DevCmd.SetDrones, n)}>
            {n}
          </button>
        ))}
      </div>
      <div style={row}>
        <button style={button} onClick={send(DevCmd.Reset, 0)}>
          reset targets + crates
        </button>
        <span style={hint}>0</span>
        <button style={button} onClick={send(DevCmd.SetHealth, 1)}>
          set 1 hp
        </button>
      </div>

      <div style={footnote}>
        {honoured ? (
          <>
            Noclip and pause are replicated and predicted, so neither costs a
            correction. Everything here is server-authoritative — the buttons send,
            they do not set.
          </>
        ) : (
          <>
            <strong style={{ color: "#c8c8c4" }}>Inert.</strong> This server was not
            started with <code style={{ color: "#c8c8c4" }}>STEEL_DEV=1</code>, so it
            drops every one of these messages. Run{" "}
            <code style={{ color: "#c8c8c4" }}>bun run dev</code>.
          </>
        )}
      </div>
    </div>
  );
}

const panel: React.CSSProperties = {
  position: "absolute",
  top: 12,
  left: 292,
  width: 300,
  maxHeight: "calc(100% - 24px)",
  overflowY: "auto",
  padding: "10px 12px",
  background: "rgba(10,10,11,0.86)",
  border: "1px solid #26262a",
  fontSize: 11,
  lineHeight: 1.5,
  color: "#c8c8c4",
  letterSpacing: "0.02em",
};
const heading: React.CSSProperties = {
  color: "#6f6f74",
  margin: "8px 0 4px",
  letterSpacing: "0.12em",
};
const row: React.CSSProperties = { display: "flex", gap: 4, alignItems: "center", flexWrap: "wrap" };
const stationRow: React.CSSProperties = { marginBottom: 5 };
const button: React.CSSProperties = {
  background: "#1b1b1f",
  color: "#c8c8c4",
  border: "1px solid #34343a",
  padding: "3px 7px",
  fontSize: 11,
  fontFamily: "inherit",
  cursor: "pointer",
};
const active: React.CSSProperties = { ...button, background: "#3a3a42", color: "#f2f0e8" };
const hint: React.CSSProperties = { color: "#55555c", fontSize: 10, marginRight: 6 };
const label: React.CSSProperties = { color: "#6f6f74", marginRight: 4 };
const note: React.CSSProperties = { color: "#6f6f74", fontSize: 10, lineHeight: 1.4, marginTop: 1 };
const footnote: React.CSSProperties = { color: "#55555c", fontSize: 10, marginTop: 10, lineHeight: 1.5 };
