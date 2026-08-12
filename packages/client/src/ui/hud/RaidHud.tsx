/**
 * The raid HUD: the clock, the doors, the cores, and the channel.
 *
 * Same discipline as `CombatHud` and for the same reason — every node here is
 * mutated through a ref from one rAF loop and `setState` is called never.
 *
 * ── Where the boldness goes ─────────────────────────────────────────────────
 *
 * The brief is unusually specific about this HUD: "Ammo and the raid timer are
 * the loudest things on screen, because they're the only numbers that change
 * your decisions", and "**Spend your boldness on the extraction timer** — the
 * 8-second channel is the most tense moment in the game and the UI should make
 * it feel that way."
 *
 * So there are exactly two loud things in this file and nothing else competes
 * with them:
 *
 *  - THE CLOCK, top centre, at a size nothing else on screen approaches. It
 *    goes from a thin weight to a heavy one under a minute, and the digits
 *    start pulsing on the beat under thirty seconds. It never turns red,
 *    because art-direction spends colour in five places and a clock is not one
 *    of them — what changes is weight, size and luminance, all of which survive
 *    the monochrome grade and the dither.
 *
 *  - THE CHANNEL, centre screen, directly under the crosshair, taking up a
 *    quarter of the frame's width. It is deliberately in the way: you are
 *    standing still for eight seconds and the interface should not let you
 *    forget it. It counts DOWN in seconds as well as filling, because "four
 *    seconds left" is a decision and "62%" is not.
 *
 * Everything else — the door list, the core count, the head count — is small,
 * dim, and in a corner.
 */

import { ACCENT, CHANNEL, RAID_PHASE, TICK_HZ, zonesOf, mapById } from "@steel/shared";
import { useEffect, useRef } from "react";
import { gameState } from "../../game/state.ts";

/** Seconds left below which the clock changes weight. */
const CLOCK_URGENT_S = 60;
/** Seconds left below which it pulses. */
const CLOCK_CRITICAL_S = 30;
/** How long the fourth-door banner stays up, milliseconds. */
const ANNOUNCE_MS = 6000;

function mmss(totalSeconds: number): string {
  const s = Math.max(0, Math.ceil(totalSeconds));
  const m = Math.floor(s / 60);
  return `${m}:${(s % 60).toString().padStart(2, "0")}`;
}

const CHANNEL_VERB: Record<number, string> = {
  [CHANNEL.Extract]: "EXTRACTING",
  [CHANNEL.Crack]: "CRACKING",
  [CHANNEL.Loot]: "STRIPPING",
};

export function RaidHud() {
  const root = useRef<HTMLDivElement>(null);
  const clock = useRef<HTMLDivElement>(null);
  const doors = useRef<HTMLDivElement>(null);
  const cores = useRef<HTMLSpanElement>(null);
  const heads = useRef<HTMLSpanElement>(null);
  const banner = useRef<HTMLDivElement>(null);
  const channel = useRef<HTMLDivElement>(null);
  const channelFill = useRef<HTMLDivElement>(null);
  const channelVerb = useRef<HTMLSpanElement>(null);
  const channelCount = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    let raf = 0;
    /** Zone rows, rebuilt only when the MAP changes — not per frame. */
    let builtMapId = -1;
    let rows: HTMLDivElement[] = [];

    const frame = () => {
      raf = requestAnimationFrame(frame);
      const raid = gameState.raid;
      const r = root.current;
      if (r === null) return;

      // Hidden entirely on a sandbox map. The dev room has no clock and no
      // doors, and drawing an empty frame for them would be worse than nothing.
      const show = raid.active && !raid.result.shown;
      if (r.style.display !== (show ? "block" : "none")) {
        r.style.display = show ? "block" : "none";
      }
      if (!show) return;

      // --- the clock ---------------------------------------------------
      const c = clock.current;
      if (c !== null) {
        const secondsLeft = raid.ticksRemaining / TICK_HZ;
        const text = raid.phase === RAID_PHASE.Live ? mmss(secondsLeft) : "0:00";
        if (c.textContent !== text) c.textContent = text;
        const urgent = secondsLeft <= CLOCK_URGENT_S;
        const critical = secondsLeft <= CLOCK_CRITICAL_S;
        c.style.fontWeight = urgent ? "800" : "300";
        c.style.letterSpacing = urgent ? "0.02em" : "0.12em";
        // Pulse on the second, not on a free-running sine: the thing being
        // counted is seconds, so the beat should be the same seconds.
        const pulse = critical ? 0.55 + 0.45 * Math.abs(Math.cos(secondsLeft * Math.PI)) : 1;
        c.style.opacity = String(critical ? pulse : 0.92);
      }

      // --- the doors ----------------------------------------------------
      const d = doors.current;
      if (d !== null && gameState.mapId !== 0) {
        if (builtMapId !== gameState.mapId) {
          // Built once per map. Zone names never change and there are at most
          // five of them; rebuilding this every frame would be the same mistake
          // as putting the map in React state.
          builtMapId = gameState.mapId;
          d.replaceChildren();
          rows = zonesOf(mapById(gameState.mapId)).map((zone) => {
            const row = document.createElement("div");
            row.textContent = zone.name;
            row.style.cssText =
              "font:500 11px/1.5 ui-monospace,monospace;letter-spacing:.16em;text-align:right";
            d.appendChild(row);
            return row;
          });
        }
        const active = gameState.effects.zoneActive;
        for (let i = 0; i < rows.length; i++) {
          const open = (raid.openZones & (1 << i)) !== 0;
          const busy = active.has(i);
          // Three states, three luminances and one weight — no hue. A door
          // somebody is standing on is the brightest thing in this corner.
          rows[i]!.style.opacity = busy ? "1" : open ? "0.72" : "0.18";
          rows[i]!.style.fontWeight = busy ? "800" : "500";
        }
      }

      // --- cores and heads ----------------------------------------------
      const co = cores.current;
      if (co !== null) {
        const text = String(raid.cores);
        if (co.textContent !== text) co.textContent = text;
        // The ONE accent in this file, and it is a legal one: data cores are
        // the fifth of art-direction's five places colour is allowed to be.
        // It fades to bone within a second of looting, so it costs the budget
        // a two-digit number for under a second at a time.
        const flash = gameState.effects.coreFlash;
        co.style.color = flash > 0 ? ACCENT.coreGreen : "#E8E6E0";
        co.style.opacity = String(0.75 + flash * 0.25);
      }
      const h = heads.current;
      if (h !== null) {
        const text = `${raid.alive} IN · ${raid.extracted} OUT`;
        if (h.textContent !== text) h.textContent = text;
      }

      // --- the fourth door, announced -----------------------------------
      const b = banner.current;
      if (b !== null) {
        const age = performance.now() - raid.announcedAt;
        const live = raid.announcedZone !== "" && age < ANNOUNCE_MS;
        b.style.opacity = live ? String(Math.min(1, (ANNOUNCE_MS - age) / 900)) : "0";
        if (live) {
          const text = `${raid.announcedZone} OPEN`;
          if (b.textContent !== text) b.textContent = text;
        }
      }

      // --- the channel ---------------------------------------------------
      const ch = channel.current;
      if (ch !== null) {
        const on = raid.channelKind !== CHANNEL.None;
        ch.style.opacity = on ? "1" : "0";
        if (on) {
          const fill = channelFill.current;
          if (fill !== null) fill.style.transform = `scaleX(${raid.channelProgress})`;
          const verb = channelVerb.current;
          if (verb !== null) {
            const text =
              raid.channelLabel === ""
                ? (CHANNEL_VERB[raid.channelKind] ?? "")
                : `${CHANNEL_VERB[raid.channelKind] ?? ""} · ${raid.channelLabel}`;
            if (verb.textContent !== text) verb.textContent = text;
          }
          const count = channelCount.current;
          if (count !== null) {
            // Seconds REMAINING, not a percentage. "Three seconds" is a
            // decision about whether to hold; "71%" is trivia.
            const total = raid.channelKind === CHANNEL.Extract ? 8 : raid.channelKind === CHANNEL.Crack ? 4 : 1.5;
            const left = Math.max(0, total * (1 - raid.channelProgress));
            const text = left >= 1 ? left.toFixed(1) : left.toFixed(2);
            if (count.textContent !== text) count.textContent = text;
          }
        }
      }
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, []);

  return (
    <div ref={root} style={{ position: "absolute", inset: 0, pointerEvents: "none", display: "none" }}>
      {/* The clock. Top centre, and the largest thing in the frame. */}
      <div
        ref={clock}
        style={{
          position: "absolute",
          top: 18,
          left: "50%",
          transform: "translateX(-50%)",
          font: '300 46px/1 ui-monospace, "SF Mono", monospace',
          color: "#F2F0EA",
          textShadow: "0 2px 10px rgba(0,0,0,.85)",
        }}
      >
        12:00
      </div>

      {/* The fourth door, announced. Under the clock, out of the way of the
          crosshair, and gone after six seconds. */}
      <div
        ref={banner}
        style={{
          position: "absolute",
          top: 74,
          left: "50%",
          transform: "translateX(-50%)",
          font: '700 13px/1 ui-monospace, monospace',
          letterSpacing: "0.34em",
          color: "#F2F0EA",
          textShadow: "0 1px 8px rgba(0,0,0,.9)",
          opacity: 0,
          transition: "opacity .25s linear",
        }}
      />

      {/* The doors and the head count. Top right, small and dim. */}
      <div style={{ position: "absolute", top: 20, right: 22, textAlign: "right", color: "#CFCCC4" }}>
        <div ref={doors} />
        <span
          ref={heads}
          style={{
            display: "block",
            marginTop: 8,
            font: "500 10px/1.4 ui-monospace, monospace",
            letterSpacing: "0.18em",
            opacity: 0.45,
          }}
        />
      </div>

      {/* Cores carried. Bottom centre-left, above the ammo block. */}
      <div
        style={{
          position: "absolute",
          bottom: 92,
          left: 30,
          font: "600 12px/1 ui-monospace, monospace",
          letterSpacing: "0.2em",
          color: "#CFCCC4",
          opacity: 0.8,
        }}
      >
        CORES{" "}
        <span ref={cores} style={{ font: "800 20px/1 ui-monospace, monospace", verticalAlign: "-2px" }}>
          0
        </span>
      </div>

      {/* THE CHANNEL. Centre screen, under the crosshair, deliberately in the
          way. This is the one the brief says to spend boldness on. */}
      <div
        ref={channel}
        style={{
          position: "absolute",
          top: "58%",
          left: "50%",
          transform: "translateX(-50%)",
          width: "26vw",
          minWidth: 260,
          opacity: 0,
          transition: "opacity .12s linear",
        }}
      >
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "baseline",
            marginBottom: 7,
          }}
        >
          <span
            ref={channelVerb}
            style={{
              font: "800 12px/1 ui-monospace, monospace",
              letterSpacing: "0.3em",
              color: "#F2F0EA",
              textShadow: "0 1px 6px rgba(0,0,0,.9)",
            }}
          />
          <span
            ref={channelCount}
            style={{
              font: "800 22px/1 ui-monospace, monospace",
              color: "#F2F0EA",
              textShadow: "0 1px 6px rgba(0,0,0,.9)",
            }}
          />
        </div>
        <div
          style={{
            height: 6,
            background: "rgba(10,10,12,.72)",
            outline: "1px solid rgba(242,240,234,.28)",
            overflow: "hidden",
          }}
        >
          <div
            ref={channelFill}
            style={{
              height: "100%",
              width: "100%",
              background: "#F2F0EA",
              transformOrigin: "left center",
              transform: "scaleX(0)",
            }}
          />
        </div>
      </div>
    </div>
  );
}
