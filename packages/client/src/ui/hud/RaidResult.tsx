/**
 * How the raid went.
 *
 * Shown on `RAID_END`, which arrives twice as often as you might expect: once
 * for the player who extracts (the instant they do, `survived: 1`) and once for
 * everyone still inside when the clock runs out (`survived: 0`). Both are the
 * same screen because they are the same question — what did you come away with
 * — and the answer is a number that is either what you were carrying or zero.
 *
 * ── The one thing this screen has to get right ──────────────────────────────
 *
 * The brief: "Die and you lose everything you carried… Extract and you keep it,
 * permanently." Nothing else in the game states that rule out loud, so this
 * does: the core count is the largest thing on the screen and the word above it
 * says whether it was banked or lost. A result screen that led with kills would
 * be telling the player they had been playing a deathmatch.
 *
 * Same discipline as `DeathScreen`: refs and `textContent`, `setState` never,
 * pure black ground, one ink, importance carried by size and position.
 */

import { RAID_END_REASON, RAMP } from "@steel/shared";
import { useEffect, useRef } from "react";
import { gameState } from "../../game/state.ts";

export function RaidResult() {
  const root = useRef<HTMLDivElement>(null);
  const verdict = useRef<HTMLDivElement>(null);
  const because = useRef<HTMLDivElement>(null);
  const cores = useRef<HTMLDivElement>(null);
  const coresLabel = useRef<HTMLDivElement>(null);
  const kills = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let raf = 0;
    const frame = () => {
      raf = requestAnimationFrame(frame);
      const el = root.current;
      if (el === null) return;
      const r = gameState.raid.result;

      const visible = r.shown ? "1" : "0";
      if (el.style.opacity !== visible) {
        el.style.opacity = visible;
        // `visibility` as well as opacity, so it is out of the compositor
        // entirely for the twelve minutes it is not wanted.
        el.style.visibility = r.shown ? "visible" : "hidden";
      }
      if (!r.shown) return;

      const v = verdict.current;
      if (v !== null) {
        const text = r.survived ? "EXTRACTED" : "LOST";
        if (v.textContent !== text) v.textContent = text;
      }
      const b = because.current;
      if (b !== null) {
        const text = r.survived
          ? "everything you carried is yours"
          : r.reason === RAID_END_REASON.Timer
            ? "the raid ended with you still inside"
            : "you did not make it out";
        if (b.textContent !== text) b.textContent = text;
      }
      const c = cores.current;
      if (c !== null) {
        const text = String(r.cores);
        if (c.textContent !== text) c.textContent = text;
      }
      const cl = coresLabel.current;
      if (cl !== null) {
        const text = r.survived ? "DATA CORES BANKED" : "DATA CORES LOST";
        if (cl.textContent !== text) cl.textContent = text;
      }
      const k = kills.current;
      if (k !== null) {
        const text = `${r.kills} KILL${r.kills === 1 ? "" : "S"}`;
        if (k.textContent !== text) k.textContent = text;
      }
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, []);

  return (
    <div
      ref={root}
      style={{
        position: "absolute",
        inset: 0,
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: 6,
        background: "rgba(4,4,5,.88)",
        color: RAMP.bone,
        pointerEvents: "none",
        opacity: 0,
        visibility: "hidden",
        transition: "opacity .35s ease-out",
      }}
    >
      <div
        ref={verdict}
        style={{
          font: '300 15px/1 ui-monospace, "SF Mono", monospace',
          letterSpacing: "0.62em",
          opacity: 0.62,
          marginBottom: 4,
        }}
      />
      {/* The number that matters, at the size that says so. */}
      <div ref={cores} style={{ font: "200 96px/1 ui-monospace, monospace", letterSpacing: "-0.02em" }} />
      <div
        ref={coresLabel}
        style={{
          font: "600 11px/1 ui-monospace, monospace",
          letterSpacing: "0.4em",
          opacity: 0.55,
          marginTop: 2,
        }}
      />
      <div
        ref={because}
        style={{ font: "300 12px/1 ui-monospace, monospace", opacity: 0.34, marginTop: 22 }}
      />
      <div
        ref={kills}
        style={{
          font: "500 11px/1 ui-monospace, monospace",
          letterSpacing: "0.28em",
          opacity: 0.3,
          marginTop: 8,
        }}
      />
    </div>
  );
}
