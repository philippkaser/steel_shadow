/**
 * The M0 net HUD.
 *
 * It updates every frame and calls `setState` never. Values are written into
 * DOM nodes through refs from a rAF loop — the same discipline the game HUD
 * will use in M1, established here while it is cheap.
 *
 * This is diagnostic, not the game's HUD. The real HUD is M1/M2 and is subject
 * to the art direction; this thing is allowed to be ugly.
 */

import { useEffect, useRef } from "react";
import { gameState } from "../../game/state.ts";

const ROWS = [
  ["rtt", (n: typeof gameState.net) => `${n.rttMs.toFixed(0)} ms`],
  ["snapshots", (n: typeof gameState.net) => `${n.snapshotHz.toFixed(1)} Hz`],
  ["down", (n: typeof gameState.net) => `${n.downKbPerSec.toFixed(1)} KB/s`],
  ["up", (n: typeof gameState.net) => `${n.upKbPerSec.toFixed(1)} KB/s`],
  ["tick s/c", (n: typeof gameState.net) => `${n.serverTick} / ${n.clientTick}`],
  ["acked", (n: typeof gameState.net) => `${n.ackedClientTick} (${n.unackedCommands} unacked)`],
  [
    "corrections",
    (n: typeof gameState.net) =>
      `${n.corrections}  last ${(n.lastErrorM * 100).toFixed(1)}cm  worst ${(n.worstErrorM * 100).toFixed(1)}cm`,
  ],
  ["snap dropped", (n: typeof gameState.net) => `${n.snapshotsDropped}`],
  [
    "input queue",
    (n: typeof gameState.net) =>
      `${n.serverInputBacklog.toFixed(1)} @ ${(n.tickScale * 100).toFixed(1)}% tick`,
  ],
  [
    "interp",
    (n: typeof gameState.net) => `${n.interpDelayMs.toFixed(0)} ms (${n.bufferedFrames} frames)`,
  ],
  ["fps", (n: typeof gameState.net) => `${n.fps.toFixed(0)}`],
] as const;

export function NetHud() {
  const values = useRef<(HTMLSpanElement | null)[]>([]);

  useEffect(() => {
    let raf = 0;
    const tick = () => {
      const n = gameState.net;
      for (let i = 0; i < ROWS.length; i++) {
        const el = values.current[i];
        if (el === null || el === undefined) continue;
        const next = ROWS[i]![1](n);
        // Assigning textContent unconditionally would dirty the node every
        // frame; the compare is cheaper than the layout invalidation.
        if (el.textContent !== next) el.textContent = next;
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, []);

  return (
    <div
      style={{
        position: "absolute",
        top: 12,
        left: 12,
        padding: "10px 12px",
        background: "rgba(10,10,11,0.72)",
        border: "1px solid #26262a",
        fontSize: 11,
        lineHeight: 1.6,
        letterSpacing: "0.02em",
        pointerEvents: "none",
        minWidth: 260,
      }}
    >
      <div style={{ color: "#6f6f74", marginBottom: 4 }}>NET</div>
      {ROWS.map(([label], i) => (
        <div key={label} style={{ display: "flex", justifyContent: "space-between", gap: 16 }}>
          <span style={{ color: "#6f6f74" }}>{label}</span>
          <span
            ref={(el) => {
              values.current[i] = el;
            }}
            style={{ color: "#c8c8c4" }}
          />
        </div>
      ))}
    </div>
  );
}
