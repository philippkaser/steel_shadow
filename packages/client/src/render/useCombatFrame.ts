/**
 * Per-frame update for the combat effect meshes.
 *
 * PRIORITY MATTERS HERE and it is easy to get backwards. `useGameFrame` took
 * priority 1 and with it ownership of `gl.render` — R3F stops rendering for you
 * the moment any callback takes a priority above 0. R3F then runs callbacks in
 * ASCENDING priority order, so anything that must appear in the same frame has
 * to run at a LOWER priority than the one that draws. This hook is priority 0.
 *
 * Get it wrong and there is no error: the effects are simply one frame late,
 * which for a muzzle flash that lives 45 ms is most of its lifetime.
 */

import { useFrame } from "@react-three/fiber";
import type { RefObject } from "react";
import type { InstancedMesh } from "three";
import { Matrix4, Quaternion, Vector3 } from "three";
import { BEAM_STYLE, LOCAL_BEAM_SHOOTER, effects } from "../game/effects.ts";
import { cylindricalBillboard, faceCamera } from "./billboard.ts";
import { localMuzzle, localShotLine } from "./localMuzzle.ts";
import { alphaArray, commitAlpha } from "./instanceAlpha.ts";
import { feel } from "../feel/config.ts";
import { gameState } from "../game/state.ts";

const matrix = new Matrix4();
const position = new Vector3();
const quaternion = new Quaternion();
const scale = new Vector3(1, 1, 1);
const forward = new Vector3();
const hidden = new Vector3(0, 0, 0);
const cameraPos = new Vector3();
const toCamera = new Vector3();
/** The local weapon's muzzle, and the line a local effect is drawn along. */
const muzzle = new Vector3();
const origin = new Vector3();
/** A decal's frame, transformed out of owner space into the world. */
const decalPos = new Vector3();
const decalN = new Vector3();
const decalU = new Vector3();
const decalV = new Vector3();
const ownerQuat = new Quaternion();

/** Distance the flash sits in front of the muzzle so it does not z-fight it. */
const FLASH_OFFSET = 0.12;
/** Impacts are lifted off the surface by this, or they z-fight the wall. */
const IMPACT_OFFSET = 0.006;

/**
 * The meshes this hook drives.
 *
 * An object rather than fourteen positional parameters. That is not tidiness:
 * a positional list of same-typed refs is a list where transposing two of them
 * type-checks and silently draws the dust where the blood goes.
 */
export interface CombatMeshes {
  flashes: RefObject<InstancedMesh | null>;
  tracers: RefObject<InstancedMesh | null>;
  impacts: RefObject<InstancedMesh | null>;
  scorches: RefObject<InstancedMesh | null>;
  bursts: RefObject<InstancedMesh | null>;
  debris: RefObject<InstancedMesh | null>;
  blood: RefObject<InstancedMesh | null>;
  dust: RefObject<InstancedMesh | null>;
  smokePuffs: RefObject<InstancedMesh | null>;
  beamCores: RefObject<InstancedMesh | null>;
  beamGlows: RefObject<InstancedMesh | null>;
  beamHits: RefObject<InstancedMesh | null>;
  beamMuzzles: RefObject<InstancedMesh | null>;
  arcs: RefObject<InstancedMesh | null>;
  charge: RefObject<InstancedMesh | null>;
  wires: RefObject<InstancedMesh | null>;
  wireDots: RefObject<InstancedMesh | null>;
  fronts: RefObject<InstancedMesh | null>;
}

export function useCombatFrame(meshes: CombatMeshes): void {
  useFrame(({ camera }) => {
    const flashMesh = meshes.flashes.current;
    const tracerMesh = meshes.tracers.current;
    const impactMesh = meshes.impacts.current;
    const scorchMesh = meshes.scorches.current;
    const burstMesh = meshes.bursts.current;
    const debrisMesh = meshes.debris.current;
    const bloodMesh = meshes.blood.current;
    const dustMesh = meshes.dust.current;
    const smokeMesh = meshes.smokePuffs.current;
    const beamCoreMesh = meshes.beamCores.current;
    const beamGlowMesh = meshes.beamGlows.current;
    const beamHitMesh = meshes.beamHits.current;
    const beamMuzzleMesh = meshes.beamMuzzles.current;
    const arcMesh = meshes.arcs.current;
    const chargeMesh = meshes.charge.current;
    const wireMesh = meshes.wires.current;
    const wireDotMesh = meshes.wireDots.current;
    const frontMesh = meshes.fronts.current;

    if (flashMesh === null || tracerMesh === null || impactMesh === null) return;
    if (burstMesh === null || debrisMesh === null || bloodMesh === null || dustMesh === null) return;
    if (beamCoreMesh === null || beamGlowMesh === null || chargeMesh === null) return;
    if (beamHitMesh === null || beamMuzzleMesh === null) return;
    if (scorchMesh === null || arcMesh === null) return;
    if (wireMesh === null || wireDotMesh === null || frontMesh === null) return;
    if (smokeMesh === null) return;

    camera.getWorldPosition(cameraPos);
    const local = gameState.local;
    // Where the gun currently on screen ends. Everything the local player fires
    // leaves from here rather than from the eye — see `localMuzzle.ts` for why
    // an effect drawn along the view axis cannot be seen at all.
    localMuzzle(camera.matrixWorld, muzzle);

    // --- muzzle flashes ----------------------------------------------------
    let n = 0;
    for (let i = 0; i < effects.flashes.length; i++) {
      const f = effects.flashes[i]!;
      if (!f.active) continue;

      // The local player's own flash is drawn at the viewmodel muzzle rather
      // than at the eye, or it would be a bright quad on the inside of the
      // camera's near plane. That muzzle is now the weapon's own, derived from
      // its viewmodel pose, rather than the 0.55 m and 9 cm that used to be
      // typed here — a pistol and a railgun do not flash from the same point.
      if (f.local) position.copy(muzzle);
      else position.set(f.x + f.dirX * FLASH_OFFSET, f.y + f.dirY * FLASH_OFFSET, f.z + f.dirZ * FLASH_OFFSET);
      // Billboard: the flash always faces the viewer, so it never turns into a
      // zero-width sliver when someone shoots along your view axis.
      faceCamera(position, cameraPos, quaternion);
      // Ease out, and a random-ish per-flash size so a burst does not pulse in
      // perfect lockstep.
      // `life²`, so it collapses rather than fading evenly — a flash that
      // dims linearly reads as a lamp being turned down.
      const s = f.life * f.life * (f.local ? feel.view.flashLocalMetres : feel.view.flashMetres);
      matrix.compose(position, quaternion, scale.set(s, s, s));
      flashMesh.setMatrixAt(n, matrix);
      writeAlpha(flashMesh, n, f.life);
      n++;
      if (n >= flashMesh.count) break;
    }
    park(flashMesh, n);

    // --- tracers -----------------------------------------------------------
    let t = 0;
    for (let i = 0; i < effects.tracers.length; i++) {
      const tr = effects.tracers[i]!;
      if (!tr.active) continue;

      // The visible segment is the last `tracerLength` metres of travel, so a
      // tracer reads as a streak moving away rather than as a static beam.
      //
      // The local player's streak is drawn along the MUZZLE line rather than
      // the eye ray — the eye ray is the view axis, and a quad along the view
      // axis projects to a point at the crosshair no matter how long it is.
      // `localShotLine` returns the drawn length, which differs from the shot's
      // by the muzzle's own offset, so parameters measured along the shot are
      // rescaled by `span` to stay the same FRACTION of the way to the wall.
      //
      // It starts `tracerStartMetres` along that line rather than at the muzzle
      // itself, so the streak has cleared the gun before it lights up. A short
      // shot keeps a proportional streak rather than losing it: at a wall three
      // metres away a fixed start would mean no tracer at all, and "sometimes
      // they aren't visible" was the other half of that bug.
      let span = 1;
      if (tr.local) {
        const drawn = localShotLine(
          camera.matrixWorld, tr.x, tr.y, tr.z, tr.dirX, tr.dirY, tr.dirZ, tr.distance, origin, forward,
        );
        span = tr.distance > 1e-4 ? drawn / tr.distance : 1;
      } else {
        origin.set(tr.x, tr.y, tr.z);
        forward.set(tr.dirX, tr.dirY, tr.dirZ);
      }

      const start = Math.min(feel.view.tracerStartMetres, tr.distance * 0.4);
      const head = tr.travelled;
      const tail = Math.max(start, head - feel.view.tracerLength);
      const length = (head - tail) * span;
      if (length <= 0.01) continue;

      const mid = (head + tail) * 0.5 * span;
      position.copy(origin).addScaledVector(forward, mid);
      // CYLINDRICAL billboard: the quad's +x runs along the tracer, and it is
      // rolled about that axis to face the viewer. A full billboard would swing
      // the streak off its own line; no billboard at all — which is what a box
      // is — makes the streak change brightness as you strafe past it and
      // vanish entirely when it is edge-on. This is one basis and no branches.
      //
      // The tracer's own direction can be parallel to the view (someone
      // shooting at you), in which case there is no "away from the camera" to
      // roll towards; `orient` falls back to an arbitrary perpendicular, and
      // the streak is a dot in that case anyway.
      toCamera.subVectors(cameraPos, position);
      cylindricalBillboard(forward, toCamera, quaternion);
      matrix.compose(
        position,
        quaternion,
        scale.set(length, feel.view.tracerWidthMetres, 1),
      );
      tracerMesh.setMatrixAt(t, matrix);
      // The gradient texture already fades the streak along its length; this
      // is the whole streak fading as the round gets away from you.
      writeAlpha(tracerMesh, t, Math.min(1, tr.life * 2));
      t++;
      if (t >= tracerMesh.count) break;
    }
    park(tracerMesh, t);

    // --- impacts -----------------------------------------------------------
    //
    // A decal is drawn in the space of whatever it landed on. `game/decals.ts`
    // did the geometry at spawn: a tangent basis, half-extents already clipped
    // to the face, and an owner — 0 for the world, an entity id for a crate.
    // All that is left here is the transform back out, which for a crate is the
    // interpolated orientation the renderer already has, and which is the whole
    // of why a bullet hole no longer hangs in the air after the crate is shoved.
    let p = 0;
    let sc = 0;
    for (let i = 0; i < effects.impacts.length; i++) {
      const im = effects.impacts[i]!;
      if (!im.active || !im.hasDecal) continue;

      decalPos.set(im.dx, im.dy, im.dz);
      decalN.set(im.dnx, im.dny, im.dnz);
      decalU.set(im.dtx, im.dty, im.dtz);
      if (im.owner !== 0) {
        const owner = gameState.remotes.get(im.owner);
        // The crate is gone — culled, out of area of interest, or destroyed.
        // Retire the mark rather than dropping it back into world space, which
        // is the hovering bug wearing a different hat.
        if (owner === undefined) {
          im.hasDecal = false;
          continue;
        }
        ownerQuat.set(owner.ox, owner.oy, owner.oz, owner.ow);
        decalPos.applyQuaternion(ownerQuat);
        decalPos.x += owner.x;
        decalPos.y += owner.y;
        decalPos.z += owner.z;
        decalN.applyQuaternion(ownerQuat);
        decalU.applyQuaternion(ownerQuat);
      }
      decalV.crossVectors(decalN, decalU);
      decalPos.addScaledVector(decalN, IMPACT_OFFSET);

      // A burn is bigger than a bullet hole, and the CLIP still binds: the
      // half-extents came back already fitted to the face, so scaling them up
      // here would put the scorch back over the edge the fit was for. Grow it
      // by growing what was asked for, not what was granted.
      const mesh = im.burn ? scorchMesh : impactMesh;
      const slot = im.burn ? sc : p;
      if (slot >= mesh.count) continue;
      // `makeBasis` takes the quad's own axes as columns, so the U and V
      // half-extents scale independently — which is what a clipped decal needs
      // and what a uniform `scale` could never express.
      matrix.makeBasis(
        decalU.multiplyScalar(im.halfU * 2),
        decalV.multiplyScalar(im.halfV * 2),
        decalN,
      );
      matrix.setPosition(decalPos);
      mesh.setMatrixAt(slot, matrix);
      // Held at full opacity for most of its life, then faded out over the last
      // quarter. A decal that starts fading immediately never reads as damage
      // that happened — it reads as damage that is being undone.
      writeAlpha(mesh, slot, Math.min(1, im.life * 4));
      if (im.burn) sc++;
      else p++;
    }
    park(impactMesh, p);
    park(scorchMesh, sc);

    // --- impact bursts -----------------------------------------------------
    // Billboarded and shrinking, the same shape as the muzzle flash: `life²`
    // so it collapses fast rather than fading evenly, which is what makes a
    // 60 ms effect read as a strike instead of a blink.
    let b = 0;
    for (let i = 0; i < effects.bursts.length; i++) {
      const bu = effects.bursts[i]!;
      if (!bu.active) continue;
      const s = bu.life * bu.life * feel.view.impactBurstScale * bu.size;
      // Held clear of the surface by its own radius. A camera-facing quad
      // centred on a wall is half INSIDE that wall, so it z-fails away and the
      // effect is invisible while its pool insists it is live — which is
      // exactly what the first browser capture showed.
      position.set(bu.x + bu.nx * s * 0.5, bu.y + bu.ny * s * 0.5, bu.z + bu.nz * s * 0.5);
      faceCamera(position, cameraPos, quaternion);
      matrix.compose(position, quaternion, scale.set(s, s, s));
      burstMesh.setMatrixAt(b, matrix);
      writeAlpha(burstMesh, b, bu.life);
      b++;
      if (b >= burstMesh.count) break;
    }
    park(burstMesh, b);

    // --- debris and blood --------------------------------------------------
    // One loop, two meshes: they differ only in which layer they are on, and
    // that difference is art-direction §4's list of the five places colour is
    // allowed to be. See `Combat.tsx`.
    let d = 0;
    let bl = 0;
    const stretch = feel.view.impactDebrisStretchSeconds;
    for (let i = 0; i < effects.debris.length; i++) {
      const pc = effects.debris[i]!;
      if (!pc.active) continue;
      const mesh = pc.blood ? bloodMesh : debrisMesh;
      const slot = pc.blood ? bl : d;
      if (slot >= mesh.count) continue;

      position.set(pc.x, pc.y, pc.z);
      forward.set(pc.vx, pc.vy, pc.vz);
      const speed = forward.length();
      // Stretched along its own velocity by the distance it covers in
      // `stretch` seconds — the cheap version of motion blur, and the reason a
      // spark reads as moving rather than as a dot that teleports. Fast debris
      // streaks and slow debris does not, with no extra state.
      const length = Math.max(pc.size, speed * stretch);
      if (speed > 1e-4) {
        forward.divideScalar(speed);
        toCamera.subVectors(cameraPos, position);
        cylindricalBillboard(forward, toCamera, quaternion);
      } else {
        faceCamera(position, cameraPos, quaternion);
      }
      // Fades out rather than shrinking: a piece of debris that gets smaller as
      // it flies is a piece of debris receding, which it is not.
      matrix.compose(position, quaternion, scale.set(length, pc.size, 1));
      mesh.setMatrixAt(slot, matrix);
      // Fades rather than shrinking: a piece of debris that gets smaller as it
      // flies is a piece of debris receding, which it is not.
      writeAlpha(mesh, slot, pc.life);
      if (pc.blood) bl++;
      else d++;
    }
    park(debrisMesh, d);
    park(bloodMesh, bl);

    // --- dust --------------------------------------------------------------
    // One loop, two meshes — exactly like the debris and the blood above, and
    // for the same reason: they differ only in the material, and an
    // `InstancedMesh` has one of those. See `Dust.smoke`.
    let du = 0;
    let sm = 0;
    for (let i = 0; i < effects.dust.length; i++) {
      const pu = effects.dust[i]!;
      if (!pu.active) continue;
      const mesh = pu.smoke ? smokeMesh : dustMesh;
      const slot = pu.smoke ? sm : du;
      if (slot >= mesh.count) continue;
      // GROWS as it fades, which is the one thing that distinguishes a cloud
      // from a flash. `1 - life` runs 0→1 over its lifetime.
      const age = 1 - pu.life;
      const s = feel.view.impactDustScale * pu.size * (1 + age * feel.view.impactDustGrowth);
      // Pushed out along the normal by its own radius — and it needs this more
      // than anything else here, because it is the one effect that GROWS: a
      // fixed offset that clears the surface at spawn is buried by the time it
      // has quadrupled.
      position.set(pu.x + pu.nx * s * 0.5, pu.y + pu.ny * s * 0.5, pu.z + pu.nz * s * 0.5);
      faceCamera(position, cameraPos, quaternion);
      matrix.compose(position, quaternion, scale.set(s, s, s));
      mesh.setMatrixAt(slot, matrix);
      // Two curves as well as two materials.
      //
      // Impact dust fades on a CURVE, not linearly: it puffs to full almost at
      // once and then thins out. `life²` against a growing quad is what the eye
      // reads as a cloud dispersing rather than a decal getting bigger.
      //
      // Smoke holds. `life²` is a quarter opacity at the halfway point, which
      // is why a cloud built on this curve was a grey tint you could shoot
      // straight through; the whole function of a smoke grenade is that you
      // cannot. It stays at `smokePuffOpacity` until the last `smokeFadeFrac`
      // of its own life and then goes.
      writeAlpha(
        mesh,
        slot,
        pu.smoke
          ? feel.view.smokePuffOpacity *
              Math.min(1, pu.life / Math.max(0.01, feel.view.smokeFadeFrac))
          : pu.life * pu.life * feel.view.impactDustOpacity,
      );
      if (pu.smoke) sm++;
      else du++;
    }
    park(dustMesh, du);
    park(smokeMesh, sm);

    // --- discharge beams ---------------------------------------------------
    //
    // A beam is a tracer that does not move: the same cylindrical billboard,
    // spanning the whole distance rather than a sliding streak. Two quads per
    // beam — a hot core inside a dim sheath — because one reads as a strip of
    // tape and two read as plasma. See `Combat.tsx`.
    //
    // The local player's own beam starts at the VIEWMODEL muzzle rather than
    // at the eye, exactly as its muzzle flash does: the eye is inside the near
    // plane, so a column anchored there fills the screen with its own first
    // half-metre and hides everything it is doing at the far end.
    let bm = 0;
    let wi = 0;
    let wd = 0;
    for (let i = 0; i < effects.beams.length; i++) {
      const be = effects.beams[i]!;
      if (!be.active) continue;

      // The tripwire is the same geometry with a different look — one thin
      // line, a lamp at the emitter, a dot where it lands. It shares the pool
      // and the cylindrical billboard and nothing else. See `BEAM_STYLE`.
      if (be.style === BEAM_STYLE.Tripwire) {
        if (wi >= wireMesh.count || wd + 1 >= wireDotMesh.count) continue;
        origin.set(be.x, be.y, be.z);
        forward.set(be.dirX, be.dirY, be.dirZ);
        const span = be.distance;
        if (span <= 0.02) continue;

        // A slow blink, phased on the beam's own age — the same clock the
        // discharge's contact glow uses, and the same reason: it is identical
        // on every client with nothing to synchronise. A mine that sat
        // perfectly still would be a decal; one that breathes is a device.
        const pulse =
          1 +
          feel.view.wirePulse * Math.sin(be.age * feel.view.wirePulseHz * Math.PI * 2);

        position.copy(origin).addScaledVector(forward, span * 0.5);
        toCamera.subVectors(cameraPos, position);
        cylindricalBillboard(forward, toCamera, quaternion);
        matrix.compose(
          position,
          quaternion,
          scale.set(span, feel.view.wireWidthMetres * pulse, 1),
        );
        wireMesh.setMatrixAt(wi, matrix);
        writeAlpha(wireMesh, wi, feel.view.wireOpacity);
        wi++;

        // The lamp on the mine, then the dot where the wire lands. Both
        // billboards, because either can be viewed along the wire's own axis —
        // which is the case a player walking into the trap is in.
        position.copy(origin);
        faceCamera(position, cameraPos, quaternion);
        const lamp = feel.view.wireEmitterMetres * pulse;
        matrix.compose(position, quaternion, scale.set(lamp, lamp, lamp));
        wireDotMesh.setMatrixAt(wd, matrix);
        writeAlpha(wireDotMesh, wd, 1);
        wd++;

        position.copy(origin).addScaledVector(forward, span);
        faceCamera(position, cameraPos, quaternion);
        const dot = feel.view.wireEndMetres * pulse;
        matrix.compose(position, quaternion, scale.set(dot, dot, dot));
        wireDotMesh.setMatrixAt(wd, matrix);
        writeAlpha(wireDotMesh, wd, 0.8);
        wd++;
        continue;
      }

      if (bm >= beamCoreMesh.count) break;

      let length: number;
      if (be.shooter === LOCAL_BEAM_SHOOTER) {
        length = localShotLine(
          camera.matrixWorld, be.x, be.y, be.z, be.dirX, be.dirY, be.dirZ, be.distance, origin, forward,
        );
      } else {
        origin.set(be.x, be.y, be.z);
        forward.set(be.dirX, be.dirY, be.dirZ);
        length = be.distance;
      }
      if (length <= 0.01) continue;

      // `origin` is the EMITTER — the viewmodel muzzle for your own beam. The
      // column starts clear of it: a quad that begins inside the gun shows its
      // own rectangular end welded to the barrel, and the emitter flare is what
      // covers the gap. Proportional on a short shot for the same reason
      // `tracerStartMetres` is — against a wall one metre away a fixed standoff
      // would be most of the beam.
      const start = Math.min(feel.view.beamStartMetres, length * 0.35);
      const drawn = length - start;
      const mid = start + drawn * 0.5;
      position.copy(origin).addScaledVector(forward, mid);
      toCamera.subVectors(cameraPos, position);
      cylindricalBillboard(forward, toCamera, quaternion);

      // The flare at the moment it catches: the payoff for three quarters of a
      // second of wind-up, and the one frame of this weapon that has to land.
      // `(1 - age/flare)²` so it collapses rather than fading evenly, the same
      // curve the muzzle flash and the impact burst use.
      const flareT = Math.max(0, 1 - be.age / Math.max(0.001, feel.view.beamFlareSeconds));
      const flare = 1 + (feel.view.beamFlareMult - 1) * flareT * flareT;
      // The COLUMN takes much less of that flare than the orbs do — see
      // `beamFlareWidthMult`. A billboard can be as big as it likes; a quad
      // spanning a room cannot, because at some width it starts intersecting
      // the floor and its own silhouette becomes the most visible thing in the
      // frame.
      const flareWidth = 1 + (feel.view.beamFlareWidthMult - 1) * flareT * flareT;
      // And it narrows as the view lines up with it. `toCamera` is still the
      // vector from the beam's midpoint to the eye, so this is the cosine of
      // the angle between the beam and the line of sight — 1 looking straight
      // down it, 0 looking across it. Fourth power, so the collapse happens in
      // the last few degrees rather than dimming the beam for anyone who is
      // roughly downrange.
      const axial = Math.abs(toCamera.dot(forward)) / Math.max(1e-6, toCamera.length());
      const a2 = axial * axial;
      const narrow =
        1 - (1 - feel.view.beamAxialNarrow) * a2 * a2;

      // One quad each, still. A second quad rolled 90° about the beam axis was
      // tried — the standard "cross billboard" answer to a plate — and it earns
      // nothing here: seen from the side it is edge-on and invisible, and seen
      // along the axis it is narrowed by exactly as much as the first one, so
      // all it ever draws is a second copy of the case `narrow` already
      // handles. Recorded because it is the obvious fix and it is the wrong one.
      const glow = feel.view.beamGlowMetres * flareWidth * narrow;
      const core = feel.view.beamCoreMetres * flareWidth * narrow;
      matrix.compose(position, quaternion, scale.set(drawn, glow, 1));
      beamGlowMesh.setMatrixAt(bm, matrix);
      writeAlpha(beamGlowMesh, bm, 0.55);

      matrix.compose(position, quaternion, scale.set(drawn, core, 1));
      beamCoreMesh.setMatrixAt(bm, matrix);
      writeAlpha(beamCoreMesh, bm, 1);

      // Where it LEAVES. Billboarded, pulsed on the same clock as the contact
      // glow but out of phase with it, so the two ends of the beam are visibly
      // one live thing rather than two decals at the ends of a bar.
      position.copy(origin);
      faceCamera(position, cameraPos, quaternion);
      const emit =
        feel.view.beamMuzzleMetres *
        flare *
        (1 +
          feel.view.beamMuzzlePulse *
            Math.sin(be.age * feel.view.beamContactHz * Math.PI * 2 + Math.PI));
      matrix.compose(position, quaternion, scale.set(emit, emit, emit));
      beamMuzzleMesh.setMatrixAt(bm, matrix);
      writeAlpha(beamMuzzleMesh, bm, 1);

      // Where it MEETS something. Without this the column reads as stopping
      // rather than as arriving, and where it stops is the one place the
      // player is looking. Billboarded rather than aligned to the surface: a
      // beam boring into a wall throws light forward, and the surface normal is
      // not replicated for a remote shooter's beam anyway.
      //
      // It breathes rather than sitting still, phased on the BEAM'S OWN age —
      // which counts from the tick it caught and is therefore the same number
      // on every client watching it, with no clock to synchronise and no state
      // to add. A perfectly steady blob at the end of a perfectly steady column
      // is the one part of this weapon that would look like a decal.
      position.copy(origin).addScaledVector(forward, length);
      faceCamera(position, cameraPos, quaternion);
      const pulse =
        1 +
        feel.view.beamContactPulse *
          Math.sin(be.age * feel.view.beamContactHz * Math.PI * 2);
      const hit = feel.view.beamContactMetres * flare * pulse;
      matrix.compose(position, quaternion, scale.set(hit, hit, hit));
      beamHitMesh.setMatrixAt(bm, matrix);
      writeAlpha(beamHitMesh, bm, 1);
      bm++;
    }
    park(beamCoreMesh, bm);
    park(beamGlowMesh, bm);
    park(beamHitMesh, bm);
    park(beamMuzzleMesh, bm);
    park(wireMesh, wi);
    park(wireDotMesh, wd);

    // --- shockwave fronts ---------------------------------------------------
    //
    // A ring that expands from nothing to the blast's REAL radius — the number
    // off the wire, not one invented here — and thins as it goes. It is the
    // only part of an explosion that says how big the thing was.
    //
    // `life` runs 1 → 0 as the front travels, so the drawn radius is
    // `(1 - life)`, and the front's SPEED is what sets the decay rate (see
    // `explosion`). That is what makes a 7.5 m barrel visibly bigger than a
    // 2.8 m seeker without either being given a duration.
    let fr = 0;
    for (let i = 0; i < effects.explosions.length; i++) {
      const ex = effects.explosions[i]!;
      if (!ex.active) continue;
      if (fr >= frontMesh.count) break;
      const t = 1 - ex.life;
      const r = ex.radius * t;
      if (r <= 0.02) continue;
      position.set(ex.x, ex.y, ex.z);
      faceCamera(position, cameraPos, quaternion);
      // The quad is twice the ring's radius, because the texture's annulus sits
      // at 82% of its own half-width — see `makeRingTexture`.
      const s = r * 2 / 0.82;
      matrix.compose(position, quaternion, scale.set(s, s, s));
      frontMesh.setMatrixAt(fr, matrix);
      // Fades as it goes, and faster than linearly: a front that was still
      // fully bright when it reached its radius would read as a bubble
      // stopping rather than as a wave passing.
      writeAlpha(frontMesh, fr, feel.view.blastFrontOpacity * ex.life * ex.life);
      fr++;
    }
    park(frontMesh, fr);

    // --- arcs ---------------------------------------------------------------
    //
    // A filament, drawn on the same cylindrical billboard as a tracer: it has
    // its own axis and rolls about it to face the viewer. A full billboard
    // would swing it off the direction it snapped in, which for something that
    // lives 90 ms is the difference between "current" and "a flickering dot".
    let ar = 0;
    for (let i = 0; i < effects.arcs.length; i++) {
      const a = effects.arcs[i]!;
      if (!a.active) continue;
      if (ar >= arcMesh.count) break;
      // A local arc is drawn from the viewmodel muzzle for the same reason the
      // local flash is: the beam it came off is reported from the EYE, and the
      // eye is behind the near plane.
      if (a.local) origin.copy(muzzle);
      else origin.set(a.x, a.y, a.z);
      origin.x += a.ox;
      origin.y += a.oy;
      origin.z += a.oz;
      forward.set(a.dirX, a.dirY, a.dirZ);
      // It shortens as it dies rather than only fading — an arc that dims in
      // place reads as a light, and an arc that retracts reads as a path
      // closing. `life` is 1 at spawn.
      const len = a.length * (0.35 + 0.65 * a.life);
      position.copy(origin).addScaledVector(forward, len * 0.5);
      toCamera.subVectors(cameraPos, position);
      cylindricalBillboard(forward, toCamera, quaternion);
      matrix.compose(position, quaternion, scale.set(len, a.width, 1));
      arcMesh.setMatrixAt(ar, matrix);
      writeAlpha(arcMesh, ar, a.life);
      ar++;
    }
    park(arcMesh, ar);

    // NOTE: an explosion's shockwave RING and a smoke cloud's own billboards
    // used to be drawn here, from two instanced meshes of their own. Both are
    // gone — see `docs/architecture.md` §28.5. Three meshes added in one pass
    // refused to rasterise with valid matrices, live per-instance alpha, layer
    // 0 and `frustumCulled` off, while meshes added the pass before were fine.
    // Rather than ship an effect that is invisible, the smoke is emitted into
    // the DUST pool (which has drawn every impact since M2) and the explosion
    // is its flash, its shrapnel and its column. The ring is worth having and
    // is worth having when somebody understands why it did not draw.

    // --- the amp winding up ------------------------------------------------
    //
    // One orb, local only. It GROWS on a curve rather than linearly: a charge
    // that widens evenly reads as a bar filling up, and a charge that
    // accelerates reads as something about to go off, which is the whole point
    // of putting three quarters of a second in front of the shot.
    const ch = effects.charge;
    if (ch.amount > 0.001) {
      // At the muzzle, which is where an amp winding up would be. It used to be
      // `chargeOffsetMetres` in front of the eye, which put the ARC-90's charge
      // half a metre BEHIND its own barrel.
      position.copy(muzzle);
      faceCamera(position, cameraPos, quaternion);
      // Small and very bright, flickering harder as it fills. A big soft blob
      // scaled by `amount²` was what this used to be, and a big soft blob
      // getting bigger reads as a lamp being turned up — which is the opposite
      // of the claim. The intake is what carries the wind-up: the ring below
      // and the inward filaments in `emitBeamArcs`.
      const flicker =
        1 +
        feel.view.chargeFlicker *
          ch.amount *
          Math.sin(ch.age * feel.view.chargeFlickerHz * Math.PI * 2);
      const s = feel.view.chargeMetres * ch.amount * ch.amount * flicker;
      matrix.compose(position, quaternion, scale.set(s, s, s));
      chargeMesh.setMatrixAt(0, matrix);
      writeAlpha(chargeMesh, 0, Math.min(1, ch.amount * 1.4));
      park(chargeMesh, 1);

    } else {
      park(chargeMesh, 0);
    }

    void local;
  }, 0);
}


/** Write one instance's opacity, if this mesh has the attribute. */
function writeAlpha(mesh: InstancedMesh, index: number, value: number): void {
  const alpha = alphaArray(mesh);
  if (alpha !== null) alpha[index] = Math.max(0, Math.min(1, value));
}

/**
 * Park unused instances rather than leaving stale matrices on screen.
 *
 * Both halves matter. The matrix is moved far below the world AND the alpha is
 * zeroed, because either one alone is a way for a dead particle to come back:
 * an instance left with a live alpha but a parked matrix is invisible only
 * because of where it is, and the day something changes the parking position
 * it reappears as a bright dot under the floor.
 */
function park(mesh: InstancedMesh, used: number): void {
  const alpha = alphaArray(mesh);
  for (let i = used; i < mesh.instanceMatrix.count; i++) {
    matrix.compose(position.set(0, -1000, 0), quaternion.identity(), hidden);
    mesh.setMatrixAt(i, matrix);
    if (alpha !== null) alpha[i] = 0;
  }
  mesh.count = mesh.instanceMatrix.count;
  mesh.instanceMatrix.needsUpdate = true;
  commitAlpha(mesh);
}
