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
import { IMPACT_MATERIAL } from "@steel/shared";
import type { RefObject } from "react";
import type { InstancedMesh } from "three";
import { Matrix4, Quaternion, Vector3 } from "three";
import { LOCAL_BEAM_SHOOTER, effects } from "../game/effects.ts";
import { cylindricalBillboard } from "./billboard.ts";
import { localMuzzle, localShotLine } from "./localMuzzle.ts";
import { alphaArray, commitAlpha } from "./instanceAlpha.ts";
import { feel } from "../feel/config.ts";
import { gameState } from "../game/state.ts";

const matrix = new Matrix4();
const position = new Vector3();
const quaternion = new Quaternion();
const scale = new Vector3(1, 1, 1);
const forward = new Vector3();
const up = new Vector3(0, 1, 0);
const hidden = new Vector3(0, 0, 0);
const cameraPos = new Vector3();
const toCamera = new Vector3();
/** The local weapon's muzzle, and the line a local effect is drawn along. */
const muzzle = new Vector3();
const origin = new Vector3();

/** Distance the flash sits in front of the muzzle so it does not z-fight it. */
const FLASH_OFFSET = 0.12;
/** Impacts are lifted off the surface by this, or they z-fight the wall. */
const IMPACT_OFFSET = 0.006;

export function useCombatFrame(
  flashes: RefObject<InstancedMesh | null>,
  tracers: RefObject<InstancedMesh | null>,
  impacts: RefObject<InstancedMesh | null>,
  bursts: RefObject<InstancedMesh | null>,
  debris: RefObject<InstancedMesh | null>,
  blood: RefObject<InstancedMesh | null>,
  dust: RefObject<InstancedMesh | null>,
  beamCores: RefObject<InstancedMesh | null>,
  beamGlows: RefObject<InstancedMesh | null>,
  beamHits: RefObject<InstancedMesh | null>,
  charge: RefObject<InstancedMesh | null>,
): void {
  useFrame(({ camera }) => {
    const flashMesh = flashes.current;
    const tracerMesh = tracers.current;
    const impactMesh = impacts.current;
    const burstMesh = bursts.current;
    const debrisMesh = debris.current;
    const bloodMesh = blood.current;
    const dustMesh = dust.current;
    const beamCoreMesh = beamCores.current;
    const beamGlowMesh = beamGlows.current;
    const beamHitMesh = beamHits.current;
    const chargeMesh = charge.current;
    if (flashMesh === null || tracerMesh === null || impactMesh === null) return;
    if (burstMesh === null || debrisMesh === null || bloodMesh === null || dustMesh === null) return;
    if (beamCoreMesh === null || beamGlowMesh === null || chargeMesh === null) return;
    if (beamHitMesh === null) return;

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
      quaternion.setFromRotationMatrix(
        matrix.lookAt(position, cameraPos, up),
      );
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
    let p = 0;
    for (let i = 0; i < effects.impacts.length; i++) {
      const im = effects.impacts[i]!;
      if (!im.active) continue;
      position.set(
        im.x + im.nx * IMPACT_OFFSET,
        im.y + im.ny * IMPACT_OFFSET,
        im.z + im.nz * IMPACT_OFFSET,
      );
      forward.set(im.nx, im.ny, im.nz);
      quaternion.setFromUnitVectors(unitZ, forward);
      // The decal does NOT shrink over its life the way the old one did. A
      // crater is a fixed size; fading it out is correct, shrinking it makes
      // the wall look like it is healing. Flesh gets a smaller mark, because
      // the visual weight of "you hit someone" belongs to the hitmarker.
      const s =
        feel.view.impactDecalMetres * (im.material === IMPACT_MATERIAL.Flesh ? 0.55 : 1);
      matrix.compose(position, quaternion, scale.set(s, s, 1));
      impactMesh.setMatrixAt(p, matrix);
      // Held at full opacity for most of its life, then faded out over the last
      // quarter. A decal that starts fading immediately never reads as damage
      // that happened — it reads as damage that is being undone.
      writeAlpha(impactMesh, p, Math.min(1, im.life * 4));
      p++;
      if (p >= impactMesh.count) break;
    }
    park(impactMesh, p);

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
      quaternion.setFromRotationMatrix(matrix.lookAt(position, cameraPos, up));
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
        quaternion.setFromRotationMatrix(matrix.lookAt(position, cameraPos, up));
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
    let du = 0;
    for (let i = 0; i < effects.dust.length; i++) {
      const pu = effects.dust[i]!;
      if (!pu.active) continue;
      // GROWS as it fades, which is the one thing that distinguishes a cloud
      // from a flash. `1 - life` runs 0→1 over its lifetime.
      const age = 1 - pu.life;
      const s = feel.view.impactDustScale * pu.size * (1 + age * feel.view.impactDustGrowth);
      // Pushed out along the normal by its own radius — and it needs this more
      // than anything else here, because it is the one effect that GROWS: a
      // fixed offset that clears the surface at spawn is buried by the time it
      // has quadrupled.
      position.set(pu.x + pu.nx * s * 0.5, pu.y + pu.ny * s * 0.5, pu.z + pu.nz * s * 0.5);
      quaternion.setFromRotationMatrix(matrix.lookAt(position, cameraPos, up));
      matrix.compose(position, quaternion, scale.set(s, s, s));
      dustMesh.setMatrixAt(du, matrix);
      // Dust fades on a CURVE, not linearly: it puffs to full almost at once
      // and then thins out. `life²` against a growing quad is what the eye
      // reads as a cloud dispersing rather than a decal getting bigger.
      writeAlpha(dustMesh, du, pu.life * pu.life * feel.view.impactDustOpacity);
      du++;
      if (du >= dustMesh.count) break;
    }
    park(dustMesh, du);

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
    for (let i = 0; i < effects.beams.length; i++) {
      const be = effects.beams[i]!;
      if (!be.active) continue;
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

      const mid = length * 0.5;
      position.copy(origin).addScaledVector(forward, mid);
      toCamera.subVectors(cameraPos, position);
      cylindricalBillboard(forward, toCamera, quaternion);

      // The flare at the moment it catches: the payoff for three quarters of a
      // second of wind-up, and the one frame of this weapon that has to land.
      // `(1 - age/flare)²` so it collapses rather than fading evenly, the same
      // curve the muzzle flash and the impact burst use.
      const flareT = Math.max(0, 1 - be.age / Math.max(0.001, feel.view.beamFlareSeconds));
      const flare = 1 + (feel.view.beamFlareMult - 1) * flareT * flareT;

      matrix.compose(
        position,
        quaternion,
        scale.set(length, feel.view.beamGlowMetres * flare, 1),
      );
      beamGlowMesh.setMatrixAt(bm, matrix);
      writeAlpha(beamGlowMesh, bm, 0.55);

      matrix.compose(
        position,
        quaternion,
        scale.set(length, feel.view.beamCoreMetres * flare, 1),
      );
      beamCoreMesh.setMatrixAt(bm, matrix);
      writeAlpha(beamCoreMesh, bm, 1);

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
      quaternion.setFromRotationMatrix(matrix.lookAt(position, cameraPos, up));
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
      quaternion.setFromRotationMatrix(matrix.lookAt(position, cameraPos, up));
      const s = feel.view.chargeMetres * ch.amount * ch.amount;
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



const unitZ = new Vector3(0, 0, 1);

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
