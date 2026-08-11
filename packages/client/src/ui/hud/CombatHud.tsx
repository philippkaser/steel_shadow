/**
 * The combat HUD: crosshair, hitmarker, ammo, health, damage direction.
 *
 * Same discipline as `NetHud` and for the same reason: it changes every frame
 * and it calls `setState` never. Everything is a DOM node mutated through a ref
 * from one rAF loop. CLAUDE.md: "HUD updates go through transient zustand
 * subscriptions or imperative refs. **Never `setState` at 60Hz.**"
 *
 * ── What carries "you hit someone" ───────────────────────────────────────────
 *
 * `docs/art-direction.md`: blood measures 1.13:1 against mid-grey, so it can
 * never be the only channel for a confirmed hit — the hitmarker and the audio
 * ping carry it. That is why the hitmarker here is a SHAPE change (four ticks
 * rotating in) and a luminance spike rather than a colour: it survives the
 * monochrome grade, it survives dithering, and it survives a player who cannot
 * distinguish the accent hue at all.
 *
 * The crosshair also opens with the weapon's current cone, so the random spread
 * a player is about to eat is legible before they pull the trigger rather than
 * afterwards.
 */

import { ACCENT, RAMP, STATE, THROWABLE_SLOTS, TICK_HZ, hexToRgb } from "@steel/shared";
import { useEffect, useRef } from "react";
import { feel } from "../../feel/config.ts";
import { gameState } from "../../game/state.ts";

const RAD_TO_DEG = 57.29577951308232;
const TAU = 6.283185307179586;
/** Pixels of crosshair gap per degree of cone. Tuned against a 90° hip FOV. */
const PIXELS_PER_DEGREE = 9;

export function CombatHud() {
  const root = useRef<HTMLDivElement>(null);
  const hitmarker = useRef<HTMLDivElement>(null);
  const crosshair = useRef<HTMLDivElement>(null);
  const ammo = useRef<HTMLSpanElement>(null);
  const reserve = useRef<HTMLSpanElement>(null);
  const health = useRef<HTMLSpanElement>(null);
  const healthBar = useRef<HTMLDivElement>(null);
  const hurt = useRef<HTMLDivElement>(null);
  const low = useRef<HTMLDivElement>(null);
  const packs = useRef<HTMLSpanElement>(null);
  const belt = useRef<HTMLSpanElement>(null);
  const healBar = useRef<HTMLDivElement>(null);
  const marks = useRef<(HTMLDivElement | null)[]>([]);
  const state = useRef<HTMLSpanElement>(null);
  const weaponName = useRef<HTMLSpanElement>(null);
  const slotEls = useRef<(HTMLDivElement | null)[]>([]);
  const chargeWrap = useRef<HTMLDivElement>(null);
  const chargeBar = useRef<HTMLDivElement>(null);
  const prompt = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let raf = 0;
    const frame = () => {
      raf = requestAnimationFrame(frame);
      const local = gameState.local;
      const effects = gameState.effects;

      // --- crosshair: opens with the cone --------------------------------
      const ch = crosshair.current;
      if (ch !== null) {
        // The cone is published by the game loop, which owns the predicted
        // weapon. The HUD does not reach into the sim to recompute it — that
        // would be a second implementation of the rule that decides where the
        // bullet goes, which is exactly what `shared/sim/` exists to prevent.
        const gap = Math.round(4 + local.coneDeg * PIXELS_PER_DEGREE);
        setVar(ch, "--gap", `${gap}px`);
      }

      // --- hitmarker -----------------------------------------------------
      const hm = hitmarker.current;
      if (hm !== null) {
        const t = effects.hitmarker / Math.max(0.001, feel.view.hitmarkerSeconds);
        const kill = effects.killmarker > 0;
        if (t > 0) {
          // Scale down and fade out. A headshot marker starts wider, so the
          // two are distinguishable by shape alone.
          const spread = (effects.hitmarkerHeadshot ? 11 : 7) - (1 - t) * 3;
          hm.style.opacity = String(Math.min(1, t * 1.6));
          setVar(hm, "--spread", `${spread}px`);
          setVar(hm, "--thick", kill ? "3px" : "2px");
        } else if (hm.style.opacity !== "0") {
          hm.style.opacity = "0";
        }
      }

      // --- numbers --------------------------------------------------------
      setText(ammo.current, String(local.ammoMag));
      setText(reserve.current, `/ ${local.ammoReserve}`);

      // --- the loadout ----------------------------------------------------
      //
      // Two rows above the ammo count: which weapon is up, and what the other
      // one has left. Legible by SHAPE and POSITION rather than by hue — the
      // active row is brighter and carries a bar, the stowed row is dim.
      // art-direction §4 spends colour in five places and "which gun am I
      // holding" is not one of them, and it does not need to be: the model in
      // the player's hands already answers it, and this is the confirmation.
      const loadout = gameState.loadout;
      setText(weaponName.current, loadout.slots[loadout.activeSlot]?.name ?? "");
      for (let i = 0; i < slotEls.current.length; i++) {
        const el = slotEls.current[i];
        if (el === null || el === undefined) continue;
        const slot = loadout.slots[i];
        if (slot === undefined || slot.key === "") {
          setText(el, "");
          continue;
        }
        const activeSlot = i === loadout.activeSlot;
        setText(el, `${i + 1} ${slot.name}  ${slot.ammoMag}/${slot.ammoReserve}`);
        const ink = activeSlot ? RAMP.bone : RAMP.gunmetal;
        if (el.style.color !== ink) el.style.color = ink;
      }

      // --- the amp --------------------------------------------------------
      //
      // Charge and discharge on ONE bar, running in opposite directions:
      // filling as the amp winds up, draining as the beam eats it. That is not
      // a saving of pixels, it is the actual shape of the mechanic — one
      // resource, spent in one commitment — and two separate meters would
      // suggest they could happen independently, which is the one thing the
      // weapon does not let you do.
      const cw = chargeWrap.current;
      const cb = chargeBar.current;
      if (cw !== null && cb !== null) {
        const beamSlot = loadout.slots[loadout.activeSlot];
        const isBeam = beamSlot !== undefined && beamSlot.beamWeapon;
        const charging = local.chargeProgress > 0 || local.beaming;
        const shown = isBeam && (charging || local.venting) ? "1" : "0";
        if (cw.style.opacity !== shown) cw.style.opacity = shown;
        if (shown === "1") {
          const magFrac =
            beamSlot !== undefined && beamSlot.magazine > 0
              ? beamSlot.ammoMag / beamSlot.magazine
              : 0;
          const frac = local.beaming ? magFrac : local.chargeProgress;
          const width = `${Math.round(frac * 100)}%`;
          if (cb.style.width !== width) cb.style.width = width;
          // Discharging is the bright state; winding up is not. The bar is one
          // of the few places the HUD is allowed to say "now" rather than
          // "soon", so it should only say it when it means it.
          const ink = local.beaming ? RAMP.flare : RAMP.ash;
          if (cb.style.background !== ink) cb.style.background = ink;
        }
      }
      setText(health.current, String(local.health));
      const bar = healthBar.current;
      if (bar !== null) {
        const pct = `${Math.max(0, Math.min(100, local.health))}%`;
        if (bar.style.width !== pct) bar.style.width = pct;
      }
      // --- low health -----------------------------------------------------
      //
      // art-direction §9 puts health on a shape and §2 forbids carrying
      // anything on shadow detail, so what actually changes here is the bar's
      // SEGMENT COUNT and stroke, with an edge pulse supporting it. The pulse
      // rate is the real signal: at 1.1 Hz it reads as a warning, at 2.6 Hz as
      // an emergency, and a player can tell the two apart without reading a
      // number or distinguishing a hue.
      const frac = Math.max(0, Math.min(1, local.health / 100));
      const critical = local.health > 0 && frac <= feel.view.criticalHealthFrac;
      const lowHp = local.health > 0 && frac <= feel.view.lowHealthFrac;

      const lowEl = low.current;
      if (lowEl !== null) {
        let opacity = 0;
        if (lowHp) {
          const hz = critical
            ? feel.view.criticalHealthPulseHz
            : feel.view.lowHealthPulseHz;
          // A raised sine: never fully off, so the edge is a constant presence
          // that breathes rather than a flash that can be missed between beats.
          const pulse = 0.5 + 0.5 * Math.sin(performance.now() * 0.001 * hz * TAU);
          const depth = critical ? 1 : 0.6;
          opacity = feel.view.lowHealthEdge * depth * (0.45 + 0.55 * pulse);
        }
        const next = opacity.toFixed(3);
        if (lowEl.style.opacity !== next) lowEl.style.opacity = next;
      }

      if (bar !== null) {
        // Segments, not a smooth bar — the same argument art-direction §9 makes
        // for the extraction channel: a countable shape is readable in
        // peripheral vision and a continuous one is not. It only segments when
        // it matters, so the shape change is itself the alarm.
        const seg = critical ? "4px" : lowHp ? "7px" : "0px";
        setVar(bar, "--seg", seg);
      }
      const hb = healthBar.current?.parentElement ?? null;
      if (hb !== null) {
        const weight = critical ? "2px" : "1px";
        if (hb.style.borderWidth !== weight) hb.style.borderWidth = weight;
      }
      const healthEl = health.current;
      if (healthEl !== null) {
        const ink = critical ? RAMP.flare : lowHp ? RAMP.bone : RAMP.ash;
        if (healthEl.style.color !== ink) healthEl.style.color = ink;
      }

      // --- health packs and the heal channel -------------------------------
      //
      // The pack count is drawn as GLYPHS rather than a number: at a cap of
      // three, "how many do I have" is a thing to see rather than to read, and
      // it matches the bracket-and-tick vocabulary art-direction §8 takes from
      // `ui.jpg`. An empty slot stays on screen at low luminance so the maximum
      // is legible too.
      setText(
        packs.current,
        local.healthPacks > 0 ? "▮".repeat(local.healthPacks) + "▯".repeat(Math.max(0, 3 - local.healthPacks)) : "▯▯▯",
      );
      const pk = packs.current;
      if (pk !== null) {
        const ink = local.healthPacks > 0 ? RAMP.bone : RAMP.gunmetal;
        if (pk.style.color !== ink) pk.style.color = ink;
      }

      // --- the throwable belt ----------------------------------------------
      //
      // One line, and it says three things: what is selected, how many of it
      // there are, and what else is on the belt. Written as `NAME ×n` for the
      // selected slot and bare counts for the rest, because the selected one is
      // what `G` throws and the others are what `V` cycles to — the HUD's job
      // is to make the next keypress predictable.
      //
      // A COOKING grenade replaces the line entirely with a countdown. That is
      // not decoration: the cook is the only state in the game where doing
      // nothing kills you, and the number is the server's (it is the fuse that
      // actually decides), not a local guess.
      const beltEl = belt.current;
      if (beltEl !== null) {
        const sel = local.throwSelected;
        const cfgSel = THROWABLE_SLOTS[sel];
        if (local.cookTicks > 0) {
          setText(beltEl, `COOKING ${(local.cookTicks / TICK_HZ).toFixed(1)}`);
          if (beltEl.style.color !== RAMP.flare) beltEl.style.color = RAMP.flare;
        } else {
          let line = cfgSel === undefined ? "" : `${cfgSel.name} ×${local.throwCounts[sel] ?? 0}`;
          for (let i = 0; i < THROWABLE_SLOTS.length; i++) {
            if (i === sel) continue;
            line += `   ${local.throwCounts[i] ?? 0}`;
          }
          setText(beltEl, line);
          const ink = (local.throwCounts[sel] ?? 0) > 0 ? RAMP.ash : RAMP.gunmetal;
          if (beltEl.style.color !== ink) beltEl.style.color = ink;
        }
      }

      const hbar = healBar.current;
      if (hbar !== null) {
        const healing = local.healProgress > 0;
        const width = healing ? `${Math.round(local.healProgress * 100)}%` : "0%";
        if (hbar.style.width !== width) hbar.style.width = width;
        const shown = healing ? "1" : "0";
        if (hbar.parentElement !== null && hbar.parentElement.style.opacity !== shown) {
          hbar.parentElement.style.opacity = shown;
        }
      }

      setText(
        state.current,
        local.healProgress > 0
          ? "USING PACK"
          : local.health === 0
          ? "DOWN"
          : // The amp's two states get their own words. They are both
            // "the weapon cannot be used", which is what `STATE.Reloading`
            // carries on the wire — but a player who has just committed to a
            // discharge and a player who is out of ammunition are in very
            // different situations and the HUD is the one place that can say so.
            local.beaming
            ? "DISCHARGE"
            : local.venting
              ? "VENTING"
              : local.raiseProgress < 1
                ? "SWAPPING"
                : local.reloading
            ? "RELOADING"
            : critical
              ? "CRITICAL"
              : lowHp
                ? "LOW"
                : (local.flags & STATE.Ads) !== 0
                  ? "ADS"
                  : "",
      );

      // --- the interact prompt ---------------------------------------------
      //
      // Just above centre, where the eye already is. It names the WEAPON rather
      // than saying "take weapon", because the whole point of walking along a
      // row of racks is knowing which one you are standing at without reading
      // the model.
      const pr = prompt.current;
      if (pr !== null) {
        const want = local.interactPrompt;
        setText(pr, want === "" ? "" : `F  ·  TAKE  ${want}`);
        const shown = want === "" ? "0" : "1";
        if (pr.style.opacity !== shown) pr.style.opacity = shown;
      }

      // --- hurt vignette --------------------------------------------------
      const hv = hurt.current;
      if (hv !== null) {
        const t = effects.hurtFlash / Math.max(0.001, feel.view.hurtFlashSeconds);
        const opacity = String((t * 0.55).toFixed(3));
        if (hv.style.opacity !== opacity) hv.style.opacity = opacity;
      }

      // --- directional damage marks ---------------------------------------
      for (let i = 0; i < effects.damageMarks.length; i++) {
        const el = marks.current[i];
        if (el === null || el === undefined) continue;
        const m = effects.damageMarks[i]!;
        if (!m.active) {
          if (el.style.opacity !== "0") el.style.opacity = "0";
          continue;
        }
        // Screen-relative: the mark points at where the shot came from, which
        // means subtracting the player's own facing.
        const rel = (m.dirYaw - local.yaw) * RAD_TO_DEG;
        el.style.opacity = String(Math.min(1, m.life * 1.4).toFixed(3));
        el.style.transform = `rotate(${(-rel).toFixed(1)}deg) translateY(-64px)`;
      }
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, []);

  return (
    <div ref={root} style={{ position: "absolute", inset: 0, pointerEvents: "none" }}>
      <style>{CSS}</style>

      {/* Hurt vignette. Luminance and a very low-saturation warm tint — the
          blood accent is spent in the world, not on a full-screen wash. */}
      <div ref={hurt} className="ss-hurt" style={{ opacity: 0 }} />

      {/* Low-health edge. Blood is one of the five accents, so this is the one
          full-screen element allowed a hue at all — and it is `blood.pool`,
          which measures 1.38:1 against `void`. It is deliberately almost
          invisible as colour: the PULSE is the signal, the tint only says which
          kind of alarm it is. */}
      <div ref={low} className="ss-low" style={{ opacity: 0 }} />

      {/* What F would take. Named, not generic — see the frame loop. */}
      <div ref={prompt} className="ss-prompt" style={{ opacity: 0 }} />

      {/* Crosshair: four ticks around a centre gap driven by the cone. */}
      <div ref={crosshair} className="ss-cross">
        <i className="t" />
        <i className="b" />
        <i className="l" />
        <i className="r" />
        <i className="dot" />
      </div>

      {/* Hitmarker: shape, not colour. See the header. */}
      <div ref={hitmarker} className="ss-hit" style={{ opacity: 0 }}>
        <i className="a" />
        <i className="b" />
        <i className="c" />
        <i className="d" />
      </div>

      {/* Directional damage. */}
      <div className="ss-marks">
        {Array.from({ length: 8 }, (_, i) => (
          <div
            key={i}
            className="ss-mark"
            ref={(el) => {
              marks.current[i] = el;
            }}
            style={{ opacity: 0 }}
          />
        ))}
      </div>

      {/* Ammo, the loadout and the amp. Bottom right, deliberately quiet. */}
      <div className="ss-ammo">
        <div className="ss-slots">
          {Array.from({ length: 2 }, (_, i) => (
            <div
              key={i}
              className="slot"
              ref={(el) => {
                slotEls.current[i] = el;
              }}
            />
          ))}
        </div>
        <div ref={chargeWrap} className="ss-amp" style={{ opacity: 0 }}>
          <div ref={chargeBar} className="fill" />
        </div>
        <div className="row">
          <span ref={weaponName} className="wname" />
          <span ref={ammo} className="big" />
          <span ref={reserve} className="small" />
        </div>
      </div>
      <div className="ss-health">
        <div className="bar">
          <div ref={healthBar} className="fill" />
        </div>
        <span ref={health} className="big" />
        <span ref={packs} className="packs" />
        <span ref={belt} className="belt" />
        <span ref={state} className="state" />
      </div>

      {/* The heal channel. Centred and low — it is a thing you are DOING, so it
          belongs where the eye already is rather than in a corner with the
          numbers you occasionally check. */}
      <div className="ss-heal" style={{ opacity: 0 }}>
        <div ref={healBar} className="fill" />
      </div>
    </div>
  );
}

function setText(el: HTMLElement | null, next: string): void {
  if (el === null) return;
  if (el.textContent !== next) el.textContent = next;
}

function setVar(el: HTMLElement, name: string, value: string): void {
  if (el.style.getPropertyValue(name) !== value) el.style.setProperty(name, value);
}

/**
 * Styles live here rather than in a stylesheet because the HUD is the only DOM
 * the game has and keeping it in one file makes it possible to read at once.
 * M2 replaces the whole thing against the measured palette.
 */
/**
 * `blood.pool` as an rgba string.
 *
 * Derived from the palette rather than typed as a literal, so a re-measured
 * accent reaches the HUD too. CLAUDE.md: do not substitute your own hex values.
 */
function lowEdgeRgba(): string {
  const [r, g, b] = hexToRgb(ACCENT.bloodPool);
  return `rgba(${Math.round(r * 255)},${Math.round(g * 255)},${Math.round(b * 255)},0.92)`;
}

const CSS = `
.ss-low {
  position: absolute; inset: 0; pointer-events: none;
  background: radial-gradient(ellipse at center, rgba(0,0,0,0) 46%, ${lowEdgeRgba()} 100%);
}
.ss-hurt {
  position: absolute; inset: 0; pointer-events: none;
  background: radial-gradient(ellipse at center, rgba(0,0,0,0) 42%, rgba(90,26,26,0.9) 100%);
  transition: none;
}
.ss-cross {
  position: absolute; left: 50%; top: 50%; width: 0; height: 0;
  --gap: 6px;
}
.ss-cross i {
  position: absolute; background: #e6e6e0; opacity: 0.88;
}
.ss-cross .dot { width: 2px; height: 2px; left: -1px; top: -1px; opacity: 0.95; }
.ss-cross .t { width: 2px; height: 7px; left: -1px; top: calc(-1 * var(--gap) - 7px); }
.ss-cross .b { width: 2px; height: 7px; left: -1px; top: var(--gap); }
.ss-cross .l { width: 7px; height: 2px; top: -1px; left: calc(-1 * var(--gap) - 7px); }
.ss-cross .r { width: 7px; height: 2px; top: -1px; left: var(--gap); }

.ss-hit {
  position: absolute; left: 50%; top: 50%; width: 0; height: 0;
  --spread: 8px; --thick: 2px;
}
.ss-hit i {
  position: absolute; width: 8px; height: var(--thick);
  background: #f2f0e8; transform-origin: 0 50%;
}
.ss-hit .a { transform: translate(var(--spread), 0) rotate(45deg); }
.ss-hit .b { transform: translate(calc(-1 * var(--spread)), 0) rotate(225deg); }
.ss-hit .c { transform: translate(0, var(--spread)) rotate(135deg); }
.ss-hit .d { transform: translate(0, calc(-1 * var(--spread))) rotate(315deg); }

.ss-prompt {
  position: absolute; left: 50%; top: 50%; transform: translate(-50%, -76px);
  white-space: pre; font-size: 12px; letter-spacing: 0.18em; color: ${RAMP.bone};
}
.ss-marks { position: absolute; left: 50%; top: 50%; width: 0; height: 0; }
.ss-mark {
  position: absolute; left: -8px; top: -2px; width: 16px; height: 3px;
  background: linear-gradient(90deg, rgba(200,60,60,0) 0%, rgba(200,60,60,0.95) 100%);
  transform-origin: 50% 66px;
}

.ss-ammo {
  position: absolute; right: 22px; bottom: 18px; display: flex;
  flex-direction: column; align-items: flex-end; gap: 4px;
  letter-spacing: 0.06em;
}
.ss-ammo .row { display: flex; align-items: baseline; gap: 8px; }
.ss-ammo .wname { font-size: 11px; color: ${RAMP.ash}; margin-right: 4px; }
/* The two carried weapons. Monospaced so the numbers do not shuffle sideways
   every time a magazine crosses a digit boundary — a HUD element that moves is
   a HUD element the eye has to re-find. */
.ss-slots {
  display: flex; flex-direction: column; align-items: flex-end; gap: 2px;
  font-size: 10px; font-variant-numeric: tabular-nums; letter-spacing: 0.1em;
}
.ss-slots .slot { color: ${RAMP.gunmetal}; white-space: pre; }
/* The amp: charge filling it, discharge draining it. One bar, one resource. */
.ss-amp { width: 128px; height: 3px; background: ${RAMP.slate}; }
.ss-amp .fill { height: 100%; width: 0%; background: ${RAMP.ash}; }
.ss-health {
  position: absolute; left: 22px; bottom: 18px; display: flex;
  align-items: baseline; gap: 10px; letter-spacing: 0.06em;
}
.ss-health .bar {
  width: 96px; height: 3px; background: ${RAMP.slate}; align-self: center;
  border: 0 solid ${RAMP.gunmetal}; box-sizing: content-box;
}
/* The segmenting is a repeating hard-stop gradient over the fill, so the bar
   turns from a continuous strip into a countable row without the DOM changing
   shape. --seg is 0 at healthy, which makes the gradient a no-op. */
.ss-health .fill {
  height: 100%; width: 100%; background: ${RAMP.bone};
  --seg: 0px;
  -webkit-mask-image: repeating-linear-gradient(
    to right, #000 0 calc(var(--seg) * 2), transparent calc(var(--seg) * 2) calc(var(--seg) * 2 + var(--seg)));
  mask-image: repeating-linear-gradient(
    to right, #000 0 calc(var(--seg) * 2), transparent calc(var(--seg) * 2) calc(var(--seg) * 2 + var(--seg)));
}
.ss-ammo .big, .ss-health .big { font-size: 26px; color: #d8d8d2; }
.ss-ammo .small { font-size: 13px; color: #6f6f74; }
.ss-health .state { font-size: 11px; color: ${RAMP.ash}; }
.ss-health .packs { font-size: 15px; letter-spacing: 0.18em; color: ${RAMP.bone}; }
.ss-health .belt { font-size: 11px; letter-spacing: 0.16em; color: ${RAMP.ash}; }
.ss-heal {
  position: absolute; left: 50%; bottom: 27%; transform: translateX(-50%);
  width: 132px; height: 3px; background: ${RAMP.slate};
}
.ss-heal .fill { height: 100%; width: 0%; background: ${RAMP.flare}; }
`;
