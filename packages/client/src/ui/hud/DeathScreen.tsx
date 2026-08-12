/**
 * The death screen.
 *
 * Same discipline as the rest of the HUD: one rAF loop, `textContent` and
 * `style` through refs, `setState` never. Death is a state that changes twice a
 * life and it would be perfectly safe to render with React — but then it would
 * be the one HUD element on a different mechanism, and the next thing added to
 * it would be the one that runs at 60Hz.
 *
 * ── What it says, and what it does not ──────────────────────────────────────
 *
 * art-direction §9: pure black ground, one ink, importance carried by size and
 * position rather than by a second grey. So: the word, who did it, and how long
 * — three sizes, no colour, no panel chrome.
 *
 * The countdown is drawn as DISCRETE SEGMENTS that empty, not as a bar. §9 makes
 * that argument for the extraction channel — "so the player can count down in
 * their peripheral vision" — and it is the same problem here: the useful thing
 * is knowing whether to reach for the mouse yet, which is a count, not a
 * proportion.
 *
 * ── M3 deletes this ─────────────────────────────────────────────────────────
 *
 * Respawning is an M1 affordance and CLAUDE.md is explicit that "M3 deletes it:
 * an extraction shooter takes your kit and sends you to the menu". This screen
 * is built so that change is a change of copy: the countdown is the only part
 * that assumes you are coming back.
 */

import { RESPAWN_TICKS, RAMP, TICK_HZ } from "@steel/shared";
import { useEffect, useRef } from "react";
import { gameState } from "../../game/state.ts";

/** Segments in the respawn countdown. One per third of a second at 90 ticks. */
const SEGMENTS = 9;

export function DeathScreen() {
  const root = useRef<HTMLDivElement>(null);
  const killer = useRef<HTMLDivElement>(null);
  const timer = useRef<HTMLDivElement>(null);
  const segments = useRef<(HTMLDivElement | null)[]>([]);

  useEffect(() => {
    let raf = 0;
    const frame = () => {
      raf = requestAnimationFrame(frame);
      const local = gameState.local;
      const el = root.current;
      if (el === null) return;

      const down = local.health === 0 && local.downedAtTick !== 0;
      const visible = down ? "1" : "0";
      if (el.style.opacity !== visible) {
        el.style.opacity = visible;
        // Not just transparent — `visibility` keeps it out of the compositor
        // entirely while alive, which is 99% of the session.
        el.style.visibility = down ? "visible" : "hidden";
      }
      if (!down) return;

      // Off the SERVER's clock. A local timer started when the client found out
      // it was dead is late by exactly one trip, and it would finish after the
      // player had already respawned.
      const elapsed = gameState.net.serverTick - local.downedAtTick;
      const remaining = Math.max(0, RESPAWN_TICKS - elapsed);
      const seconds = remaining / TICK_HZ;

      // ── M3 changed the copy, exactly as this file said it would ──────────
      //
      // On a raid map there is no respawn: the countdown would tick to zero and
      // nothing would happen, which is worse than no countdown at all. What
      // replaces it is the only fact that matters, which is where your kit is.
      const raid = gameState.raid.active;
      setText(
        timer.current,
        raid ? "YOUR KIT IS WHERE YOU FELL" : remaining === 0 ? "REDEPLOYING" : `${seconds.toFixed(1)}s`,
      );
      setText(
        killer.current,
        local.lastAttackerName === "" ? "" : `BY ${local.lastAttackerName.toUpperCase()}`,
      );

      const filled = raid ? 0 : Math.ceil((remaining / RESPAWN_TICKS) * SEGMENTS);
      for (let i = 0; i < SEGMENTS; i++) {
        const seg = segments.current[i];
        if (seg === null || seg === undefined) continue;
        // Hidden entirely in a raid rather than drawn empty: an empty progress
        // bar reads as "nearly there", which is the opposite of the truth.
        const want = raid ? "none" : "block";
        if (seg.style.display !== want) seg.style.display = want;
        const on = i < filled ? RAMP.bone : RAMP.iron;
        if (seg.style.background !== on) seg.style.background = on;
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
        display: "grid",
        placeContent: "center",
        textAlign: "center",
        // Pure black, not `void`. art-direction §9: the HUD is not in the
        // world, it is on glass in front of it, and 89.3% of `ui.jpg` is
        // literally #000000.
        background: "rgba(0,0,0,0.82)",
        pointerEvents: "none",
        opacity: 0,
        visibility: "hidden",
        letterSpacing: "0.18em",
      }}
    >
      <div style={{ fontSize: 46, color: RAMP.flare, lineHeight: 1.1 }}>DOWN</div>
      <div
        ref={killer}
        style={{ fontSize: 12, color: RAMP.ash, marginTop: 10, letterSpacing: "0.24em" }}
      />
      <div
        style={{
          display: "flex",
          gap: 4,
          justifyContent: "center",
          marginTop: 26,
        }}
      >
        {Array.from({ length: SEGMENTS }, (_, i) => (
          <div
            key={i}
            ref={(node) => {
              segments.current[i] = node;
            }}
            style={{ width: 18, height: 3, background: RAMP.iron }}
          />
        ))}
      </div>
      <div
        ref={timer}
        style={{ fontSize: 13, color: RAMP.bone, marginTop: 14, letterSpacing: "0.2em" }}
      />
    </div>
  );
}

function setText(el: HTMLElement | null, next: string): void {
  if (el === null) return;
  if (el.textContent !== next) el.textContent = next;
}
