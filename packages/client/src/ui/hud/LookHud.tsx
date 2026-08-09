/**
 * The look HUD — the perf readout the colour budget needed somewhere to live.
 *
 * art-direction §5: "Add a debug readout to the perf HUD that counts
 * colour-target coverage per frame ... The palette discipline in the brief is
 * the entire look, and 'a sixth colour is a bug' is only enforceable if
 * something is actually counting."
 *
 * This is that readout, plus the frame numbers CLAUDE.md's "Check the perf HUD
 * after any rendering or particle change" is asking about, plus whatever the
 * capability probe had to flag.
 *
 * Same discipline as `NetHud`: a rAF loop writing `textContent` through refs,
 * `setState` never. A perf HUD that costs a React render per frame is measuring
 * itself, and it would be measuring the one thing this project's hard rules
 * single out.
 */

import { ACCENT_BUDGET, ACCENT_HARD_FAIL, RAMP, budgetVerdict } from "@steel/shared";
import { useEffect, useRef } from "react";
import { postStats } from "../../render/post/stats.ts";

/** The frame budget from CLAUDE.md, so the readout can say pass or fail itself. */
const DRAW_CALL_BUDGET = 200;

interface Row {
  label: string;
  read: () => string;
  /** Colour for the value, or undefined for the default ink. */
  tint?: () => string | undefined;
}

/**
 * The budget's three states get three inks, and they are RAMP values.
 *
 * Not red/amber/green: this HUD is on the same glass as everything else and
 * "colour exists in exactly five places" does not have a sixth slot for a
 * developer readout. Luminance carries it, which is the same argument
 * art-direction §8 makes for loot rarity.
 */
const VERDICT_INK: Record<string, string> = {
  within: RAMP.ash,
  over: RAMP.bone,
  fail: RAMP.flare,
};

const ROWS: Row[] = [
  {
    label: "internal",
    read: () =>
      `${postStats.internalWidth}×${postStats.internalHeight}` +
      (postStats.exactDivision ? "" : " NOT EXACT"),
    // §7's integer-divisor rule is the one thing here that is pass/fail rather
    // than a number to watch, so it is the one thing that brightens.
    tint: () => (postStats.exactDivision ? undefined : RAMP.flare),
  },
  { label: "targets", read: () => postStats.hdrType },
  {
    label: "draw calls",
    read: () => `${postStats.drawCalls} / ${DRAW_CALL_BUDGET}`,
    tint: () => (postStats.drawCalls > DRAW_CALL_BUDGET ? RAMP.flare : undefined),
  },
  { label: "triangles", read: () => `${(postStats.triangles / 1000).toFixed(1)}k` },
  { label: "programs", read: () => `${postStats.programs}` },
  { label: "post cpu", read: () => `${postStats.postCpuMs.toFixed(2)} ms` },
  {
    label: "accent",
    read: () => {
      const share = postStats.accentShare;
      if (share === null) return "meter off";
      return (
        `${(share * 100).toFixed(2)}%  ` +
        `(≤${(ACCENT_BUDGET * 100).toFixed(0)}%, fail ${(ACCENT_HARD_FAIL * 100).toFixed(0)}%)`
      );
    },
    tint: () => {
      const share = postStats.accentShare;
      return share === null ? undefined : VERDICT_INK[budgetVerdict(share)];
    },
  },
];

export function LookHud() {
  const values = useRef<(HTMLSpanElement | null)[]>([]);
  const notes = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let raf = 0;
    const tick = () => {
      for (let i = 0; i < ROWS.length; i++) {
        const el = values.current[i];
        if (el === null || el === undefined) continue;
        const row = ROWS[i]!;
        const next = row.read();
        // Compare before assigning: an unconditional write dirties the node
        // every frame and the compare is cheaper than the layout invalidation.
        if (el.textContent !== next) el.textContent = next;
        const tint = row.tint?.() ?? RAMP.bone;
        if (el.style.color !== tint) el.style.color = tint;
      }
      // The capability notes never change after the probe, but writing them
      // here keeps the whole HUD on one path and costs a string compare.
      const noteEl = notes.current;
      if (noteEl !== null) {
        const text = postStats.notes.join(" · ");
        if (noteEl.textContent !== text) noteEl.textContent = text;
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
        // Under the net HUD, not opposite it: leva docks itself top-right and
        // would sit on top of this panel whenever the lab is open — which is
        // exactly when both are wanted at once.
        top: 250,
        left: 12,
        padding: "10px 12px",
        background: "rgba(10,10,11,0.72)",
        border: `1px solid ${RAMP.iron}`,
        fontSize: 11,
        lineHeight: 1.6,
        letterSpacing: "0.02em",
        pointerEvents: "none",
        minWidth: 250,
        maxWidth: 340,
      }}
    >
      <div style={{ color: RAMP.steel, marginBottom: 4 }}>LOOK</div>
      {ROWS.map((row, i) => (
        <div
          key={row.label}
          style={{ display: "flex", justifyContent: "space-between", gap: 16 }}
        >
          <span style={{ color: RAMP.steel }}>{row.label}</span>
          <span
            ref={(el) => {
              values.current[i] = el;
            }}
            style={{ color: RAMP.bone }}
          />
        </div>
      ))}
      <div
        ref={notes}
        style={{ color: RAMP.steel, marginTop: 6, fontSize: 10, lineHeight: 1.45 }}
      />
    </div>
  );
}
