/**
 * THE single per-frame callback.
 *
 * One `useFrame`, at a defined priority, reading the game's plain state objects
 * and mutating Object3D refs. No React state is read or written here, and no
 * object is allocated.
 *
 * Priority note, and it is a sharp edge: giving `useFrame` any priority above 0
 * means R3F STOPS rendering for you. The callback becomes the render loop, and
 * if it never calls `gl.render` the scene simply never draws — no error, no
 * warning, a black canvas with a perfectly healthy WebGL context. We take the
 * priority anyway, because M2's post stack has to render through a composer
 * rather than R3F's default path, and owning the call now means that is a
 * one-line change instead of a restructure.
 *
 * M2 cashed that in: the two `gl.render` calls became `renderFrame`, which is
 * the post stack when one is installed and M0's forward render when it is not.
 * Nothing else in this file changed.
 */

import { useFrame } from "@react-three/fiber";
import { ARCHETYPE, M1_DRONE, MOVE, PROP_KIND, STATE, THROWABLE_STATE } from "@steel/shared";
import type { RefObject } from "react";
import type { Group, InstancedMesh, PerspectiveCamera, PointLight } from "three";
import { Euler, Matrix4, Quaternion, Vector3 } from "three";
import { feel } from "../feel/config.ts";
import { gameState } from "../game/state.ts";
import { renderFrame } from "./post/active.ts";

/** Hard cap on rendered remotes. 8 players per raid; the extra is headroom. */
export const MAX_REMOTES = 16;

/** Hard cap on rendered physics props. Matches the server's default spawn. */
export const MAX_PROPS = 64;

/** Prop half-extent, mirroring PROP_HALF on the server. */
export const PROP_HALF = 0.28;

/** Hard cap on rendered drones. */
export const MAX_DRONES = 24;

/** Hard cap on rendered dev-room targets. The dev room defines 11. */
export const MAX_TARGETS = 32;

/** Hard cap on rendered pickups of each kind. */
export const MAX_PICKUPS = 32;

/**
 * Hard caps on thrown devices and on swarm seekers.
 *
 * Sized off what eight players can have in the air: two frags and two mines
 * each is 32, and one swarm each at six seekers is 48. Both are far above what
 * a real fight produces, and both are one instanced draw however many there are.
 */
export const MAX_THROWABLES = 32;
export const MAX_SEEKERS = 48;
/** Half-extent of a thrown device, metres. Matches the configs' body radius. */
export const THROWABLE_HALF = 0.09;

/** How far a pickup bobs, metres, and how fast. A view effect — nothing replicated. */
const PICKUP_BOB_METRES = 0.07;
const PICKUP_BOB_HZ = 0.55;
const PICKUP_SPIN_RAD_PER_SEC = 0.9;

/** How far a dead drone tips over. */
const DEAD_ROLL = 1.1;
/**
 * Drone attitude, view only.
 *
 * Banking is what separates "a hovering machine" from "a sphere sliding along a
 * rail", and it is free: the roll is derived from the interpolated velocity the
 * render layer already has. The pitch is scaled down because the drone aims
 * with a gun that is not modelled — nosing fully onto a target at 3 m reads as
 * a faceplant rather than as aiming.
 */
const DRONE_BANK_PER_MPS = 0.11;
const DRONE_BANK_MAX = 0.42;
const DRONE_PITCH_VISUAL = 0.55;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** Drone body size, from the enemy config's hitbox reference height. */
export const DRONE_HEIGHT = M1_DRONE.hitbox.referenceHeight;

const matrix = new Matrix4();
const position = new Vector3();
const quaternion = new Quaternion();
const euler = new Euler(0, 0, 0, "YXZ");
const scale = new Vector3(1, 1, 1);
const hidden = new Vector3(0, 0, 0);

export function useGameFrame(
  capsules: RefObject<InstancedMesh | null>,
  facings: RefObject<InstancedMesh | null>,
  props: RefObject<InstancedMesh | null>,
  drones: RefObject<InstancedMesh | null>,
  droneCores: RefObject<InstancedMesh | null>,
  targets: RefObject<InstancedMesh | null>,
  ammoPickups: RefObject<InstancedMesh | null>,
  healthPickups: RefObject<InstancedMesh | null>,
  throwables: RefObject<InstancedMesh | null>,
  seekers: RefObject<InstancedMesh | null>,
  barrels: RefObject<InstancedMesh | null>,
  viewmodel: RefObject<Group | null>,
  muzzleLight: RefObject<PointLight | null>,
): void {
  useFrame(({ camera, gl, scene }) => {
    const local = gameState.local;

    // Camera: first person, at the eye height of the current hull.
    //
    // Shake is added HERE and nowhere else. It never touches `local.yaw` /
    // `local.pitch`, because those are the angles the command carries: a shaken
    // camera that also moved the player's aim would turn every explosion into a
    // small involuntary mis-click. The camera shakes; the gun does not.
    camera.position.set(local.x, local.y + local.eye, local.z);
    euler.set(
      local.pitch + local.shakePitch,
      local.yaw + local.shakeYaw,
      local.shakeRoll,
      "YXZ",
    );
    camera.quaternion.setFromEuler(euler);

    // ADS field of view. Lerped in the loop, applied here — `updateProjection-
    // Matrix` is the expensive half, so it only runs when the value moved.
    const cam = camera as PerspectiveCamera;
    if (cam.isPerspectiveCamera === true && Math.abs(cam.fov - local.fov) > 0.01) {
      cam.fov = local.fov;
      cam.updateProjectionMatrix();
    }

    updateViewmodel(viewmodel.current, camera);
    updateMuzzleLight(muzzleLight.current);

    const capsuleMesh = capsules.current;
    const facingMesh = facings.current;
    const propMesh = props.current;
    const droneMesh = drones.current;
    const coreMesh = droneCores.current;
    const targetMesh = targets.current;
    const ammoMesh = ammoPickups.current;
    const healthMesh = healthPickups.current;
    const throwableMesh = throwables.current;
    const seekerMesh = seekers.current;
    const barrelMesh = barrels.current;
    if (
      ammoMesh === null ||
      healthMesh === null ||
      throwableMesh === null ||
      seekerMesh === null ||
      barrelMesh === null ||
    
      capsuleMesh === null ||
      facingMesh === null ||
      propMesh === null ||
      droneMesh === null ||
      coreMesh === null ||
      targetMesh === null
    ) {
      renderFrame(gl, scene, camera);
      return;
    }

    let i = 0;
    let p = 0;
    let d = 0;
    let tg = 0;
    let pa = 0;
    let ph = 0;
    let th = 0;
    let sk = 0;
    let br = 0;
    // Bob and spin are derived from the clock, not replicated: they are the
    // only thing that makes a small box on a dark floor catch the eye, and
    // sending a phase for them would be paying per tick for a sine wave.
    const now = performance.now() / 1000;
    const bob = Math.sin(now * PICKUP_BOB_HZ * Math.PI * 2) * PICKUP_BOB_METRES;
    const spin = now * PICKUP_SPIN_RAD_PER_SEC;
    for (const r of gameState.remotes.values()) {
      if (!r.visible) continue;

      // Dev-room dummies. Drawn leaning back when destroyed, so a downed target
      // is legible from the firing line without needing a health bar.
      if (r.archetype === ARCHETYPE.Target) {
        if (tg >= MAX_TARGETS) continue;
        const dead = r.health === 0;
        position.set(r.x, r.y + MOVE.hullHeight / 2, r.z);
        euler.set(dead ? -1.35 : 0, r.yaw, 0, "YXZ");
        quaternion.setFromEuler(euler);
        matrix.compose(position, quaternion, scale.set(1, 1, 1));
        targetMesh.setMatrixAt(tg, matrix);
        tg++;
        continue;
      }

      /**
       * Pickups. Distinguished by SHAPE, never by hue.
       *
       * art-direction §4 spends colour in five places and a supply crate is not
       * one of them, so ammunition is a flat wide box and a health pack is a
       * tall narrow one — the same argument §8 makes for loot rarity, where the
       * frame geometry does the work because five luminance steps in that band
       * do not exist. `health === 0` means taken, so it is simply not drawn.
       */
      if (r.archetype === ARCHETYPE.AmmoPickup || r.archetype === ARCHETYPE.HealthPickup) {
        if (r.health === 0) continue;
        const ammo = r.archetype === ARCHETYPE.AmmoPickup;
        const mesh = ammo ? ammoMesh : healthMesh;
        const slot = ammo ? pa : ph;
        if (slot >= MAX_PICKUPS) continue;
        position.set(r.x, r.y + bob, r.z);
        euler.set(0, spin, 0, "YXZ");
        quaternion.setFromEuler(euler);
        matrix.compose(position, quaternion, scale.set(1, 1, 1));
        mesh.setMatrixAt(slot, matrix);
        if (ammo) pa++;
        else ph++;
        continue;
      }

      // Drones: a chassis and a visibly smaller core. The core is the crit zone
      // (×3 damage in the hitbox config) and it is drawn separately precisely
      // so aiming at it is a decision the player can make rather than a number
      // they read about. It is NOT accent-coloured — art-direction §4 spends
      // the five colours elsewhere, and luminance carries this.
      if (r.archetype === ARCHETYPE.Drone) {
        if (d >= MAX_DRONES) continue;
        const dead = r.health === 0;
        // Pitch is drawn, not discarded. The server has been replicating it
        // since M1 and this used to pass a hard 0 for the X euler — two bytes a
        // tick a drone, paid for and thrown away, and a drone that noses down
        // at you is most of what says it has noticed you.
        //
        // Roll is a pure VIEW effect: a hovering machine banks into its
        // acceleration, and the amount is derived from the velocity the
        // interpolator already has between its two samples. Nothing about it
        // goes on the wire and nothing reads it back.
        const bank = dead
          ? DEAD_ROLL
          : clamp(
              (-r.vx * Math.cos(r.yaw) + r.vz * Math.sin(r.yaw)) * DRONE_BANK_PER_MPS,
              -DRONE_BANK_MAX,
              DRONE_BANK_MAX,
            );
        euler.set(dead ? 0 : r.pitch * DRONE_PITCH_VISUAL, r.yaw, bank, "YXZ");
        quaternion.setFromEuler(euler);
        matrix.compose(position.set(r.x, r.y + DRONE_HEIGHT * 0.42, r.z), quaternion, scale.set(1, 1, 1));
        droneMesh.setMatrixAt(d, matrix);

        matrix.compose(position.set(r.x, r.y + DRONE_HEIGHT * 0.55, r.z), quaternion, scale.set(1, 1, 1));
        coreMesh.setMatrixAt(d, matrix);
        d++;
        continue;
      }

      // Thrown devices. One mesh for grenades, mines and canisters — they are
      // the same body with different behaviour, and `configId` would only
      // change the model, which there is not one of yet.
      //
      // An ARMED device is drawn slightly larger and is the one that gets a
      // beam: `THROWABLE_STATE.Armed` is replicated precisely because a client
      // cannot derive it, and a mine that looked identical armed and unarmed
      // would make the window to shoot it invisible.
      if (r.archetype === ARCHETYPE.Throwable) {
        if (th >= MAX_THROWABLES) continue;
        position.set(r.x, r.y, r.z);
        quaternion.set(r.ox, r.oy, r.oz, r.ow);
        const armed = (r.stateFlags & THROWABLE_STATE.Armed) !== 0;
        matrix.compose(position, quaternion, scale.set(1, armed ? 1.15 : 1, 1));
        throwableMesh.setMatrixAt(th, matrix);
        th++;
        continue;
      }

      if (r.archetype === ARCHETYPE.Seeker) {
        if (sk >= MAX_SEEKERS) continue;
        position.set(r.x, r.y, r.z);
        // Spun on the clock rather than on a replicated orientation. A seeker
        // is 9 cm across and tumbling; a quaternion a tick for it would be
        // paying the wire for something nobody can resolve.
        euler.set(now * 5.5, now * 3.1, 0, "YXZ");
        quaternion.setFromEuler(euler);
        matrix.compose(position, quaternion, scale.set(1, 1, 1));
        seekerMesh.setMatrixAt(sk, matrix);
        sk++;
        continue;
      }

      // Physics props: a full orientation straight from the server's Rapier
      // step, nlerped between snapshots. No prediction — nobody predicts a crate.
      if (r.archetype === ARCHETYPE.Prop) {
        position.set(r.x, r.y, r.z);
        quaternion.set(r.ox, r.oy, r.oz, r.ow);
        matrix.compose(position, quaternion, scale.set(1, 1, 1));
        // A barrel is the same body as a crate and a different MESH, because it
        // has to be legible as a hazard before it goes off — art-direction
        // spends no colour on it, so the separation is shape and material.
        // `configId` carries `PROP_KIND`, which was a reserved zero until now.
        if (r.configId === PROP_KIND.ExplosiveBarrel) {
          if (br >= MAX_PROPS) continue;
          barrelMesh.setMatrixAt(br, matrix);
          br++;
        } else {
          if (p >= MAX_PROPS) continue;
          propMesh.setMatrixAt(p, matrix);
          p++;
        }
        continue;
      }

      if (i >= MAX_REMOTES) continue;

      const crouched = (r.stateFlags & STATE.Crouched) !== 0;
      const height = crouched ? MOVE.hullCrouchHeight : MOVE.hullHeight;

      // Capsule geometry is centred; the entity origin is at the feet.
      position.set(r.x, r.y + height / 2, r.z);
      euler.set(0, r.yaw, 0, "YXZ");
      quaternion.setFromEuler(euler);
      scale.set(1, height / MOVE.hullHeight, 1);
      matrix.compose(position, quaternion, scale);
      capsuleMesh.setMatrixAt(i, matrix);

      position.set(r.x, r.y + height * 0.82, r.z);
      euler.set(r.pitch, r.yaw, 0, "YXZ");
      quaternion.setFromEuler(euler);
      matrix.compose(position, quaternion, scale.set(1, 1, 1));
      // Push the stub forward along the facing direction.
      matrix.multiply(offsetForward);
      facingMesh.setMatrixAt(i, matrix);

      i++;
    }

    // Park unused instances at zero scale rather than leaving stale matrices.
    for (let j = i; j < MAX_REMOTES; j++) {
      matrix.compose(position.set(0, -1000, 0), quaternion.identity(), hidden);
      capsuleMesh.setMatrixAt(j, matrix);
      facingMesh.setMatrixAt(j, matrix);
    }
    for (let j = p; j < MAX_PROPS; j++) {
      matrix.compose(position.set(0, -1000, 0), quaternion.identity(), hidden);
      propMesh.setMatrixAt(j, matrix);
    }
    for (let j = d; j < MAX_DRONES; j++) {
      matrix.compose(position.set(0, -1000, 0), quaternion.identity(), hidden);
      droneMesh.setMatrixAt(j, matrix);
      coreMesh.setMatrixAt(j, matrix);
    }
    for (let j = tg; j < MAX_TARGETS; j++) {
      matrix.compose(position.set(0, -1000, 0), quaternion.identity(), hidden);
      targetMesh.setMatrixAt(j, matrix);
    }
    for (let j = pa; j < MAX_PICKUPS; j++) {
      matrix.compose(position.set(0, -1000, 0), quaternion.identity(), hidden);
      ammoMesh.setMatrixAt(j, matrix);
    }
    for (let j = ph; j < MAX_PICKUPS; j++) {
      matrix.compose(position.set(0, -1000, 0), quaternion.identity(), hidden);
      healthMesh.setMatrixAt(j, matrix);
    }
    for (let j = th; j < MAX_THROWABLES; j++) {
      matrix.compose(position.set(0, -1000, 0), quaternion.identity(), hidden);
      throwableMesh.setMatrixAt(j, matrix);
    }
    for (let j = sk; j < MAX_SEEKERS; j++) {
      matrix.compose(position.set(0, -1000, 0), quaternion.identity(), hidden);
      seekerMesh.setMatrixAt(j, matrix);
    }
    for (let j = br; j < MAX_PROPS; j++) {
      matrix.compose(position.set(0, -1000, 0), quaternion.identity(), hidden);
      barrelMesh.setMatrixAt(j, matrix);
    }

    capsuleMesh.count = MAX_REMOTES;
    facingMesh.count = MAX_REMOTES;
    propMesh.count = MAX_PROPS;
    droneMesh.count = MAX_DRONES;
    coreMesh.count = MAX_DRONES;
    targetMesh.count = MAX_TARGETS;
    ammoMesh.count = MAX_PICKUPS;
    healthMesh.count = MAX_PICKUPS;
    throwableMesh.count = MAX_THROWABLES;
    seekerMesh.count = MAX_SEEKERS;
    barrelMesh.count = MAX_PROPS;
    capsuleMesh.instanceMatrix.needsUpdate = true;
    facingMesh.instanceMatrix.needsUpdate = true;
    propMesh.instanceMatrix.needsUpdate = true;
    droneMesh.instanceMatrix.needsUpdate = true;
    coreMesh.instanceMatrix.needsUpdate = true;
    targetMesh.instanceMatrix.needsUpdate = true;
    ammoMesh.instanceMatrix.needsUpdate = true;
    healthMesh.instanceMatrix.needsUpdate = true;
    throwableMesh.instanceMatrix.needsUpdate = true;
    seekerMesh.instanceMatrix.needsUpdate = true;
    barrelMesh.instanceMatrix.needsUpdate = true;

    // We own the render because of the priority above. In M2 this becomes the
    // composer's render call and everything else in this function stays put.
    renderFrame(gl, scene, camera);
  }, 1);
}

const offsetForward = new Matrix4().makeTranslation(0, 0, -0.35);

/**
 * Place the viewmodel group in front of the camera and apply the kick.
 *
 * ── This is a PLACEHOLDER and it is one of M1's two blocked assets ───────────
 *
 * `docs/architecture.md` §12.5: a viewmodel `.glb` and hand rig cannot be
 * generated here, and "a viewmodel that feels good is art". What exists is a
 * grey box at roughly the right offset, driven by the real kick and sway
 * systems, so that the FEEL work — timing, travel, return — is tunable now and
 * swapping in the actual model is a `useGLTF` call and nothing else.
 *
 * The kick offsets are in view space (+x right, +y up, +z back), so they are
 * applied before the camera's rotation rather than in world space.
 */
function updateViewmodel(group: Group | null, camera: { quaternion: Quaternion; position: Vector3 }): void {
  if (group === null) return;
  const kick = gameState.viewmodel;
  const v = feel.view;
  vmOffset.set(v.vmRestX + kick.offsetX, v.vmRestY + kick.offsetY, v.vmRestZ + kick.offsetZ);
  vmOffset.applyQuaternion(camera.quaternion);
  group.position.copy(camera.position).add(vmOffset);
  vmEuler.set(kick.rotX, kick.rotY, kick.rotZ, "YXZ");
  vmQuat.setFromEuler(vmEuler);
  group.quaternion.copy(camera.quaternion).multiply(vmQuat);
}

/**
 * The muzzle flash, as a light the room can see.
 *
 * ONE light for every flash on screen rather than one each: it is driven by the
 * brightest live flash, because two people firing in the same room at the same
 * instant is not worth a second forward-pass light, and the brighter one is the
 * one lighting the wall anyway.
 *
 * Intensity falls with `life²`, matching the quad's own fade — a light that
 * outlived the flash that caused it would read as the room lighting itself.
 */
function updateMuzzleLight(light: PointLight | null): void {
  if (light === null) return;
  const push = feel.view.muzzleLightOffsetMetres;

  // A live beam owns the light outright, and it should: it is a continuous
  // source that lasts two and a half seconds, against a flash that lasts 75 ms.
  // Letting them compete on `life` would have a single pistol shot blink the
  // room brighter than a running death ray, because the flash is younger.
  //
  // Steady rather than flickering. The beam's whole character is that the room
  // is LIT for as long as it runs — a light that pulsed with the sample rate
  // would put a 30 Hz strobe on every surface, which is both wrong and the
  // single most unpleasant thing a renderer can do.
  for (const b of gameState.effects.beams) {
    if (!b.active) continue;
    light.position.set(b.x + b.dirX * push, b.y + b.dirY * push, b.z + b.dirZ * push);
    light.intensity = feel.view.muzzleLightIntensity * feel.view.beamLightMult;
    light.distance = feel.view.muzzleLightRangeMetres;
    return;
  }

  let best: (typeof gameState.effects.flashes)[number] | null = null;
  for (const f of gameState.effects.flashes) {
    if (!f.active) continue;
    if (best === null || f.life > best.life) best = f;
  }
  if (best === null) {
    if (light.intensity !== 0) light.intensity = 0;
    return;
  }
  // Out in front of the barrel — see the config note on why this is not zero.
  light.position.set(
    best.x + best.dirX * push,
    best.y + best.dirY * push,
    best.z + best.dirZ * push,
  );
  light.intensity = best.life * best.life * feel.view.muzzleLightIntensity;
  light.distance = feel.view.muzzleLightRangeMetres;
}

const vmOffset = new Vector3();
const vmEuler = new Euler(0, 0, 0, "YXZ");
const vmQuat = new Quaternion();
