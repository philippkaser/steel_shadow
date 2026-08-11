/**
 * Combat visuals: muzzle flashes, tracers, and everything a round does when it
 * arrives.
 *
 * Built once, mutated per frame from `game/effects.ts`. Seven InstancedMeshes
 * for the whole thing, so an eight-player firefight costs seven draw calls
 * against the 200-call budget however many people are shooting.
 *
 * ── Colour budget ────────────────────────────────────────────────────────────
 *
 * `docs/art-direction.md`: accent pixels ≤3% of the frame, hard-fail at 5%, and
 * colour exists in exactly five places — muzzle flash, blood, player names,
 * gear accents, data cores. THREE of those five are in this file, so what is
 * accent-coloured and what is not is a budget decision, not a taste one:
 *
 *  - The flash is small and very short (`flashSeconds`, ~75 ms). A big soft
 *    flash is the single easiest way to blow the accent budget, because it is
 *    on screen exactly when the player is looking hardest.
 *  - Tracers are accent, and they are the largest accent area in the frame by
 *    a distance — a 9 m streak across the middle of the view. `tracerFraction`
 *    exists to throttle them if the meter says so.
 *  - **Blood is accent. Everything else about an impact is not.** The burst,
 *    the debris and the dust are luminance, and they go through the grade with
 *    every other surface. That is not a limitation to work around: a spark is
 *    near-white by physics, and the budget metric is saturation AND value, so
 *    white-hot debris costs nothing and still reads as bright.
 *
 * Putting the burst or the sparks on the accent layer would not make them
 * brighter. It would make them a sixth colour, which CLAUDE.md calls a bug.
 *
 * ── Why an impact is five meshes and not one ─────────────────────────────────
 *
 * It was one: a single untextured 22 cm quad of pale grey, stuck to the wall
 * for half a second. art-direction §4 makes the argument against that shape in
 * the course of talking about blood — "the spray particle at the moment of
 * impact is the hit feedback; the decal is just residue" — and the point
 * generalises. A decal is what is LEFT. The event is the flash, the material
 * coming off, and the dust, and none of the three existed.
 */

import { ACCENT, RAMP } from "@steel/shared";
import { useLayoutEffect, useMemo, useRef } from "react";
import type { InstancedMesh } from "three";
import { AdditiveBlending, Color } from "three";
import {
  MAX_ARCS,
  MAX_BEAMS,
  MAX_BURSTS,
  MAX_DEBRIS,
  MAX_DUST,
  MAX_EXPLOSIONS,
  MAX_FLASHES,
  MAX_IMPACTS,
  MAX_TRACERS,
} from "../game/effects.ts";
import { makeMuzzleFlashTexture } from "./accentTextures.ts";
import {
  makeArcTexture,
  makeChipTexture,
  makePuffTexture,
  makeRingTexture,
  makeScorchTexture,
  makeSparkTexture,
  makeDischargeTexture,
  makeTracerTexture,
} from "./impactTextures.ts";
import { enableInstanceAlpha } from "./instanceAlpha.ts";
import { ACCENT_LAYER } from "./post/pipeline.ts";
import { useCombatFrame } from "./useCombatFrame.ts";

/**
 * Impacts are luminance, not colour — a bright chip, not a spark.
 *
 * Deliberately NOT in `ACCENT`: that object is the five places colour is
 * allowed to be, and a sixth entry there would be a sixth colour. This is a
 * ramp value, one step below `bone`, and it goes through the grade like every
 * other surface in the frame.
 */
const IMPACT_LUMINANCE = "#E8E6E0";

export function Combat() {
  const flashes = useRef<InstancedMesh>(null);
  const tracers = useRef<InstancedMesh>(null);
  const impacts = useRef<InstancedMesh>(null);
  const scorches = useRef<InstancedMesh>(null);
  const bursts = useRef<InstancedMesh>(null);
  const debris = useRef<InstancedMesh>(null);
  const blood = useRef<InstancedMesh>(null);
  const dust = useRef<InstancedMesh>(null);
  const beamCores = useRef<InstancedMesh>(null);
  const beamGlows = useRef<InstancedMesh>(null);
  const beamHits = useRef<InstancedMesh>(null);
  const beamMuzzles = useRef<InstancedMesh>(null);
  const arcs = useRef<InstancedMesh>(null);
  const charge = useRef<InstancedMesh>(null);
  const wires = useRef<InstancedMesh>(null);
  const wireDots = useRef<InstancedMesh>(null);
  const fronts = useRef<InstancedMesh>(null);
  const smokePuffs = useRef<InstancedMesh>(null);
  useCombatFrame({
    flashes,
    tracers,
    impacts,
    scorches,
    bursts,
    debris,
    blood,
    dust,
    beamCores,
    beamGlows,
    beamHits,
    beamMuzzles,
    arcs,
    charge,
    wires,
    wireDots,
    fronts,
    smokePuffs,
  });

  // One upload each, disposed with the component. Not module constants: a
  // texture outliving the WebGL context it was uploaded to is how a map change
  // leaks.
  const textures = useMemo(
    () => ({
      flash: makeMuzzleFlashTexture(),
      chip: makeChipTexture(),
      scorch: makeScorchTexture(),
      puff: makePuffTexture(),
      beam: makeTracerTexture(),
      discharge: makeDischargeTexture(),
      spark: makeSparkTexture(),
      arc: makeArcTexture(),
      ring: makeRingTexture(),
    }),
    [],
  );
  useLayoutEffect(
    () => () => {
      for (const t of Object.values(textures)) t.dispose();
    },
    [textures],
  );

  /**
   * Which meshes go on the ACCENT LAYER.
   *
   * That split is art-direction §4's list of the five places colour is allowed
   * to be, made mechanical. Anything on this layer is composited after the
   * grade — so it keeps its hue — and is the only thing the bloom can see.
   * Flashes, tracers and blood qualify. The burst, the debris and the dust are
   * luminance-only by design (see the header), so they belong in the base pass
   * and get desaturated with everything else.
   */
  useLayoutEffect(() => {
    flashes.current?.layers.set(ACCENT_LAYER);
    tracers.current?.layers.set(ACCENT_LAYER);
    blood.current?.layers.set(ACCENT_LAYER);
    // The beam and its wind-up are the muzzle flash, continued — the same
    // accent, on the same layer, for the same reason. They do NOT add a sixth
    // colour: they are drawn in the muzzle ramp's own stops — `muzzleCore` for
    // the beam's centre, `muzzleMid` for its sheath and the charge orb — which
    // is exactly what art-direction §4 already lists as accent one of five. A
    // discharging weapon is a discharging weapon whether it lasts 75 ms or two
    // and a half seconds.
    //
    // They are also the single largest accent area the game can produce, which
    // is why `beamCoreMetres` and `beamGlowMetres` are sliders and why the
    // budget meter in the look HUD is the thing that decides whether they are
    // right. A 200 m column across the frame is exactly the case
    // art-direction's 3% was written about.
    beamCores.current?.layers.set(ACCENT_LAYER);
    beamGlows.current?.layers.set(ACCENT_LAYER);
    beamHits.current?.layers.set(ACCENT_LAYER);
    beamMuzzles.current?.layers.set(ACCENT_LAYER);
    // The arcs are the discharge in filament form — same two palette stops, so
    // they are the same accent, not a sixth colour. They are also the cheapest
    // accent in the frame: a 50 cm filament for 90 ms is a handful of pixels,
    // which is what makes it affordable to throw 52 of them a second.
    arcs.current?.layers.set(ACCENT_LAYER);
    charge.current?.layers.set(ACCENT_LAYER);
    // The tripwire and its lamp. Accent, and NOT a sixth colour: the hue is
    // `ACCENT.bloodFresh`, which is entry 2 on art-direction §4's list of five.
    //
    // That is a reuse worth stating out loud rather than a free ride. It means
    // "danger" and "someone is bleeding" are now the same stop, which is
    // defensible — both are the same warning and the contexts never overlap —
    // but it is an art-direction call and not a rendering one. The alternative
    // was a red of its own, which is exactly the sixth colour the budget
    // forbids, or the muzzle ramp, which is what this looked like before and is
    // how a 16 cm canister came to draw the ARC-90's beam.
    //
    // ADDITIVE, which is what makes it work at all. §4 measures `bloodFresh` at
    // 1.13:1 against mid-grey — as a surface it is nearly invisible — but a
    // tripwire is not a surface. It adds its own luminance to a dark room, so
    // the contrast ratio that governs blood on a wall does not apply.
    wires.current?.layers.set(ACCENT_LAYER);
    wireDots.current?.layers.set(ACCENT_LAYER);

    // Per-instance opacity, so `life` can drive the fade directly. Without it
    // the only per-instance channel is the matrix, and "fading" has to be
    // faked by shrinking — see `instanceAlpha.ts`.
    for (const ref of [
      flashes,
      tracers,
      impacts,
      scorches,
      bursts,
      debris,
      blood,
      dust,
      beamCores,
      beamGlows,
      beamHits,
      beamMuzzles,
      arcs,
      charge,
      wires,
      wireDots,
      fronts,
      smokePuffs,
    ]) {
      if (ref.current !== null) enableInstanceAlpha(ref.current);
    }
  }, []);

  return (
    <group>
      {/* Muzzle flash. A flat quad rather than a light: a real light here is a
          shadow-map update every time anyone pulls a trigger, and at 680 RPM
          across 8 players that is 90 of them a second. The lighting
          contribution comes from the one shared muzzle light in `Scene.tsx`
          plus the accent bloom. */}
      <instancedMesh
        ref={flashes}
        args={[undefined, undefined, MAX_FLASHES]}
        frustumCulled={false}
      >
        {/* 1×1, so the instance scale IS the flash's width in metres. */}
        <planeGeometry args={[1, 1]} />
        {/* The three-stop ramp lives in the texture — see accentTextures.ts.
            `color` stays white so the map's measured values arrive unmultiplied. */}
        <meshBasicMaterial
          map={textures.flash}
          transparent
          blending={AdditiveBlending}
          depthWrite={false}
          toneMapped={false}
        />
      </instancedMesh>

      {/* Tracers. A camera-facing QUAD, not a box and not a Line.
          - Line width is unimplemented in WebGL on every platform that matters,
            so a "1px line" is not a thing that can be asked for.
          - A box was the previous answer and it had two problems: its four
            sides meant the streak changed brightness as you strafed past it,
            and an untextured box is a uniform bar with hard edges. A quad
            rolled to face the viewer around the tracer's own axis has neither,
            and it takes the gradient in `impactTextures.ts` — hot head, fading
            tail, soft edges. */}
      <instancedMesh
        ref={tracers}
        args={[undefined, undefined, MAX_TRACERS]}
        frustumCulled={false}
      >
        <planeGeometry args={[1, 1]} />
        <meshBasicMaterial
          map={textures.beam}
          color={new Color(ACCENT.tracer)}
          transparent
          blending={AdditiveBlending}
          depthWrite={false}
          toneMapped={false}
        />
      </instancedMesh>

      {/* The decal. Textured now — an irregular bright fractured rim around a
          dark centre, which is what a fresh crater looks like. The flat pale
          square this replaces read as a sticker because it was one.

          Its matrix is no longer "billboard the normal and scale uniformly":
          `useCombatFrame` builds it from the tangent basis and the CLIPPED
          half-extents `game/decals.ts` worked out, in the space of whatever was
          hit. That is what keeps a mark inside the face it landed on and what
          makes one on a crate ride the crate. */}
      <instancedMesh
        ref={impacts}
        args={[undefined, undefined, MAX_IMPACTS]}
        frustumCulled={false}
      >
        <planeGeometry args={[1, 1]} />
        <meshBasicMaterial
          map={textures.chip}
          color={new Color(IMPACT_LUMINANCE)}
          transparent
          depthWrite={false}
          toneMapped={false}
        />
      </instancedMesh>

      {/* The BURN. Same pool, same placement, a different mark.
          A second mesh rather than a second texture on the first one because
          the two are opposite shapes and cannot share a material: a chip is a
          bright rim multiplied by `IMPACT_LUMINANCE`, and a scorch is mostly
          opaque black with a hot edge, which that tint would eat. White here,
          so the texture's own values arrive unmultiplied. */}
      <instancedMesh
        ref={scorches}
        args={[undefined, undefined, MAX_IMPACTS]}
        frustumCulled={false}
      >
        <planeGeometry args={[1, 1]} />
        <meshBasicMaterial
          map={textures.scorch}
          transparent
          depthWrite={false}
          toneMapped={false}
        />
      </instancedMesh>

      {/* The burst: the flash at the moment of arrival. Additive and
          near-white, so it reads as light without being a hue. */}
      <instancedMesh ref={bursts} args={[undefined, undefined, MAX_BURSTS]} frustumCulled={false}>
        <planeGeometry args={[1, 1]} />
        <meshBasicMaterial
          map={textures.puff}
          transparent
          blending={AdditiveBlending}
          depthWrite={false}
          toneMapped={false}
        />
      </instancedMesh>

      {/* Debris: sparks and chips, stretched along their own velocity. */}
      <instancedMesh ref={debris} args={[undefined, undefined, MAX_DEBRIS]} frustumCulled={false}>
        <planeGeometry args={[1, 1]} />
        <meshBasicMaterial
          map={textures.spark}
          transparent
          blending={AdditiveBlending}
          depthWrite={false}
          toneMapped={false}
        />
      </instancedMesh>

      {/* Blood spray. The same geometry as the debris and a different mesh
          purely because this one is on the accent layer and that one is not —
          which is the whole of the difference between a hue and a value here.
          NOT additive: blood is dark (art-direction §4 measures it at 1.13:1
          against mid-grey), and adding a dark colour to a dark room does
          nothing at all. */}
      <instancedMesh ref={blood} args={[undefined, undefined, MAX_DEBRIS]} frustumCulled={false}>
        <planeGeometry args={[1, 1]} />
        <meshBasicMaterial
          map={textures.spark}
          color={new Color(ACCENT.bloodFresh)}
          transparent
          depthWrite={false}
          toneMapped={false}
        />
      </instancedMesh>

      {/* The discharge beam, as TWO quads: a hot narrow core inside a dim wide
          sheath. One quad reads as a strip of tape stuck across the room; the
          pair reads as something with an atmosphere around it, and the second
          costs one more instanced draw for the whole raid.

          Same cylindrical billboard as the tracer — see `useCombatFrame` — so
          the column keeps its own axis and rolls to face the viewer instead of
          swinging off the line it is actually killing along. */}
      <instancedMesh
        ref={beamGlows}
        args={[undefined, undefined, MAX_BEAMS]}
        frustumCulled={false}
      >
        <planeGeometry args={[1, 1]} />
        <meshBasicMaterial
          map={textures.discharge}
          color={new Color(ACCENT.muzzleMid)}
          transparent
          blending={AdditiveBlending}
          depthWrite={false}
          toneMapped={false}
        />
      </instancedMesh>
      <instancedMesh
        ref={beamCores}
        args={[undefined, undefined, MAX_BEAMS]}
        frustumCulled={false}
      >
        <planeGeometry args={[1, 1]} />
        <meshBasicMaterial
          map={textures.discharge}
          color={new Color(ACCENT.muzzleCore)}
          transparent
          blending={AdditiveBlending}
          depthWrite={false}
          toneMapped={false}
        />
      </instancedMesh>

      {/* Where the beam MEETS something. One billboarded orb per live beam,
          held at the contact point for as long as the beam is there.

          A level, not an event, exactly like the beam it belongs to: the
          arrival is continuous, and spawning a flash thirty times a second
          would flicker and would spend the whole accent budget on one weapon.
          The impact burst, debris and dust still fire here on their own
          throttle — those are the event, this is the standing light. */}
      <instancedMesh ref={beamHits} args={[undefined, undefined, MAX_BEAMS]} frustumCulled={false}>
        <planeGeometry args={[1, 1]} />
        <meshBasicMaterial
          map={textures.flash}
          color={new Color(ACCENT.muzzleMid)}
          transparent
          blending={AdditiveBlending}
          depthWrite={false}
          toneMapped={false}
        />
      </instancedMesh>

      {/* Where the beam LEAVES. The other half of the same argument as the
          contact glow, and the more important half for the person firing: the
          far end of your own beam is a point on the crosshair and the near end
          is the half metre of it you are looking straight down. It is also what
          hides the seam — a quad has to start somewhere, and a flare over that
          somewhere is cheaper and better than any amount of texture ramp. */}
      <instancedMesh
        ref={beamMuzzles}
        args={[undefined, undefined, MAX_BEAMS]}
        frustumCulled={false}
      >
        <planeGeometry args={[1, 1]} />
        <meshBasicMaterial
          map={textures.flash}
          transparent
          blending={AdditiveBlending}
          depthWrite={false}
          toneMapped={false}
        />
      </instancedMesh>

      {/* The arcs. One instanced draw for every filament in the raid, on the
          accent layer with the beam they came off. */}
      <instancedMesh ref={arcs} args={[undefined, undefined, MAX_ARCS]} frustumCulled={false}>
        <planeGeometry args={[1, 1]} />
        <meshBasicMaterial
          map={textures.arc}
          transparent
          blending={AdditiveBlending}
          depthWrite={false}
          toneMapped={false}
        />
      </instancedMesh>

      {/* The amp winding up: one billboarded orb in front of the muzzle that
          grows with the charge. Local only — a remote player's charge is not
          replicated, because the thing an enemy needs to be able to see is the
          discharge, and that is unmissable. */}
      <instancedMesh ref={charge} args={[undefined, undefined, 1]} frustumCulled={false}>
        <planeGeometry args={[1, 1]} />
        <meshBasicMaterial
          map={textures.flash}
          color={new Color(ACCENT.muzzleMid)}
          transparent
          blending={AdditiveBlending}
          depthWrite={false}
          toneMapped={false}
        />
      </instancedMesh>

      {/* The mine's tripwire, and the dot where it lands.

          Two meshes rather than the four the discharge needs, because the whole
          point of it is that it is ONE LINE. A tripwire with a sheath, a flare
          and a contact glow is the ARC-90, and the ARC-90 coming out of a
          canister on the floor is the bug this replaces.

          `wireDots` doubles as the lamp ON the mine — the same quad at the same
          size at the other end of the line — so an armed mine reads as armed
          even when you are standing outside the wire's own plane and cannot see
          the line at all. That is the case a player is in most of the time. */}
      <instancedMesh ref={wires} args={[undefined, undefined, MAX_BEAMS]} frustumCulled={false}>
        <planeGeometry args={[1, 1]} />
        {/* The DISCHARGE ramp, not the tracer's. A tracer's gradient is hot at
            the head and fades to nothing down its tail, which is right for a
            round in flight and wrong for a wire — most of the length would be
            transparent. This one is even along its axis and falls off across
            it, which is what a beam looks like. Same texture as the ARC-90 and
            nothing else in common with it. */}
        <meshBasicMaterial
          map={textures.discharge}
          color={new Color(ACCENT.bloodFresh)}
          transparent
          blending={AdditiveBlending}
          depthWrite={false}
          toneMapped={false}
        />
      </instancedMesh>
      <instancedMesh
        ref={wireDots}
        args={[undefined, undefined, MAX_BEAMS * 2]}
        frustumCulled={false}
      >
        <planeGeometry args={[1, 1]} />
        <meshBasicMaterial
          map={textures.flash}
          color={new Color(ACCENT.bloodFresh)}
          transparent
          blending={AdditiveBlending}
          depthWrite={false}
          toneMapped={false}
        />
      </instancedMesh>

      {/* The shockwave front: the one part of an explosion nothing else draws.

          It is what says how BIG the thing was, which for a weapon that kills
          round corners is the difference between learning the radius and
          guessing it. Everything else a blast produces comes out of the pools a
          rifle round already uses.

          LUMINANCE, on the base layer, and that is a budget decision as much as
          an art one: this reaches the blast's real radius, and a 6.5 m annulus
          filling the near field on the accent layer would spend the whole 3%
          on one grenade. A pressure front is not fire. */}
      <instancedMesh
        ref={fronts}
        args={[undefined, undefined, MAX_EXPLOSIONS]}
        frustumCulled={false}
      >
        <planeGeometry args={[1, 1]} />
        <meshBasicMaterial
          map={textures.ring}
          transparent
          blending={AdditiveBlending}
          depthWrite={false}
          toneMapped={false}
        />
      </instancedMesh>

      {/* SMOKE. The same pool and the same billboard as the dust below, and a
          second mesh purely for the material — see `Dust.smoke`.

          `ash` rather than the dust's near-`bone`, and that is the whole point
          of the split: at a smoke screen's opacity the dust colour is a glowing
          white cloud, which reads as fog lit from inside and is the brightest
          thing in a frame whose palette is crushed at the dark end
          (art-direction §2). Smoke should be the darkest large shape in the
          room, not the lightest.

          Sized off `MAX_DUST` because the two share that pool. */}
      <instancedMesh ref={smokePuffs} args={[undefined, undefined, MAX_DUST]} frustumCulled={false}>
        <planeGeometry args={[1, 1]} />
        <meshBasicMaterial
          map={textures.puff}
          color={new Color(RAMP.ash)}
          transparent
          depthWrite={false}
          toneMapped={false}
        />
      </instancedMesh>

      {/* Dust. Dim, slow, expanding — the longest-lived of the four and the
          only one that is alpha-blended rather than additive, because dust
          OCCLUDES what is behind it rather than glowing. */}
      <instancedMesh ref={dust} args={[undefined, undefined, MAX_DUST]} frustumCulled={false}>
        <planeGeometry args={[1, 1]} />
        <meshBasicMaterial
          map={textures.puff}
          color={new Color(IMPACT_LUMINANCE)}
          transparent
          depthWrite={false}
          toneMapped={false}
        />
      </instancedMesh>
    </group>
  );
}
