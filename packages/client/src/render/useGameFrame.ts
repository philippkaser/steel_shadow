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
import {
  ARCHETYPE,
  DRONE_STATE,
  M1_DRONE,
  MOVE,
  PROP_KIND,
  STATE,
  THROWABLE_STATE,
  TICK_HZ,
  ThrowableKind,
  hash32,
  throwableById,
} from "@steel/shared";
import type { RefObject } from "react";
import type { Group, InstancedMesh, PerspectiveCamera, PointLight } from "three";
import { Color, Euler, Matrix4, Quaternion, Vector3 } from "three";
import { feel } from "../feel/config.ts";
import { approach } from "../feel/smoothing.ts";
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
 * Hard cap on vaults and bodies drawn at once.
 *
 * Three vaults plus eight bodies is eleven on the worst raid SPIRE can produce,
 * and a raid cannot produce more bodies than it has players. Sixteen leaves
 * room for a map with more vaults without leaving room for a bug.
 */
export const MAX_CONTAINERS = 16;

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

/**
 * Which BODY a device is drawn as. A render concept, not a sim one.
 *
 * It happens to be `ThrowableKind` renumbered, and it is deliberately its own
 * enum rather than the sim's: this indexes an array of meshes, and the day a
 * fifth throwable shares the frag's body — a flashbang would — the two stop
 * being the same list. `deviceKind` is the one place the mapping lives.
 */
export const DEVICE = { Frag: 0, Swarm: 1, Mine: 2, Smoke: 3 } as const;
export const DEVICE_COUNT = 4;

/** Per-kind instance counters, reused every frame. Nothing here allocates. */
const deviceCounts = new Int32Array(DEVICE_COUNT);

function deviceKind(configId: number): number {
  const cfg = throwableById(configId);
  if (cfg === undefined) return DEVICE.Frag;
  switch (cfg.kind as ThrowableKind) {
    case ThrowableKind.Swarm:
      return DEVICE.Swarm;
    case ThrowableKind.LaserMine:
      return DEVICE.Mine;
    case ThrowableKind.Smoke:
      return DEVICE.Smoke;
    default:
      return DEVICE.Frag;
  }
}

/** The device's fuse in seconds, or 0 for one that has no clock (the mine). */
function deviceFuseSeconds(configId: number): number {
  const cfg = throwableById(configId);
  return cfg === undefined ? 0 : cfg.fuseTicks / TICK_HZ;
}

/**
 * A stable pseudo-random yaw per entity, radians.
 *
 * So two grenades thrown in the same second are not one grenade drawn twice,
 * and so a canister that has come to rest is not lying at exactly the same
 * angle as every other canister in the map. `hash32` rather than `Math.random`
 * — this is not sim code, but a per-frame random would make a resting body
 * jitter, which is a worse bug than the tidiness this avoids.
 */
function deviceYaw(eid: number): number {
  return (hash32(eid, 0, 0x6d31) / 4294967296) * TAU;
}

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

/**
 * The drone's readout: rotor speed, lamp brightness, and a shudder.
 *
 * `DRONE_STATE` is four bits in a byte that was already on the wire, and this
 * is the whole of what the client does with them. It is deliberately three
 * channels rather than one, because they are visible at different ranges: the
 * rotors read as a silhouette change at forty metres, the lamp as a point of
 * light at any range at all, and the shudder only up close where it matters
 * that the round you just landed spoiled the shot.
 *
 * Nothing here is a step function. The lamp is APPROACHED at a rate through
 * `feel/smoothing.ts`'s exponential — a lamp that snaps to full is a lamp you
 * did not see change, which is the opposite of a telegraph — and the rotors
 * accumulate an ANGLE from a rate, so a rate change never jumps the blades.
 * Both are per-drone, keyed by eid, in `droneVis`.
 */
const ROTOR_IDLE_RAD_PER_SEC = 7.5;
const ROTOR_ALERT_RAD_PER_SEC = 26;
const ROTOR_SPIN_UP_PER_SEC = 3.2;
/** Lamp levels, 0..1, multiplied into an unlit white plate. */
const LAMP_PATROL = 0.16;
const LAMP_ALERT = 0.42;
const LAMP_WINDUP = 1;
const LAMP_STAGGERED = 0.08;
/** How fast the lamp reaches its level. The wind-up is 0.5 s; this must be inside it. */
const LAMP_RISE_PER_SEC = 14;
/**
 * Wind-up pulses; firing flickers. Both are on the clock rather than on a
 * replicated phase, for the reason the pickup bob is: a sine is not worth a
 * byte a tick, and nothing about a drone's rotor position is a rule.
 */
const LAMP_WINDUP_HZ = 7;
const LAMP_FIRE_HZ = 22;
/** Radians of extra roll while staggered, and how fast it shakes. */
const STAGGER_ROLL = 0.3;
const STAGGER_HZ = 13;
/** How far above the hull centre the rotor plane sits, metres. */
const ROTOR_RISE = 0.135;
/** How far forward of the hull centre the sensor head sits, metres. */
const HEAD_FORWARD = 0.24;
/** How far forward of the HEAD the lamp plate sits. Enough to clear the sphere. */
const LAMP_FORWARD = 0.121;

/**
 * Per-drone view state that has to persist between frames.
 *
 * Keyed by eid and pruned against the live remote set each frame, because a
 * raid that runs twelve minutes with drones dying and respawning would
 * otherwise accumulate one entry per drone that ever existed. Two numbers each.
 */
interface DroneVis {
  rotor: number;
  rotorRate: number;
  lamp: number;
  seen: number;
}
const droneVis = new Map<number, DroneVis>();
let droneVisStamp = 0;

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
/** Device attitude scratch. `UP` is a cylinder's own axis — see the mine. */
const spinQ = new Quaternion();
/** Rotor scratch. Separate from `spinQ` because both are live in the drone branch. */
const rotorQ = new Quaternion();
const rotorEuler = new Euler(0, 0, 0, "YXZ");
/** Lamp brightness scratch. `setColorAt` copies, so one instance is enough. */
const lampColor = new Color();
const IDENTITY = new Quaternion();
const UP = new Vector3(0, 1, 0);
/** Local→world offset scratch, for parts mounted on a rotated body. */
const offset = new Vector3();
const TAU = 6.283185307179586;
const hidden = new Vector3(0, 0, 0);

/**
 * The thrown-device meshes.
 *
 * An object rather than six more positional refs, for the reason `CombatMeshes`
 * gives: a positional list of same-typed refs is a list where transposing two
 * of them type-checks and silently draws the mine where the frag goes. This
 * parameter list was already at the edge of that.
 *
 * `bodies` is indexed by `DEVICE`, so the array order IS the enum and adding a
 * fifth shape is one entry in both.
 */
export interface DeviceMeshes {
  bodies: readonly RefObject<InstancedMesh | null>[];
  seekers: RefObject<InstancedMesh | null>;
  /** The shared status lamp. One mesh, every kind — see the draw loop. */
  lamps: RefObject<InstancedMesh | null>;
}

export function useGameFrame(
  capsules: RefObject<InstancedMesh | null>,
  facings: RefObject<InstancedMesh | null>,
  props: RefObject<InstancedMesh | null>,
  drones: RefObject<InstancedMesh | null>,
  droneCores: RefObject<InstancedMesh | null>,
  droneBooms: RefObject<InstancedMesh | null>,
  droneLamps: RefObject<InstancedMesh | null>,
  targets: RefObject<InstancedMesh | null>,
  ammoPickups: RefObject<InstancedMesh | null>,
  healthPickups: RefObject<InstancedMesh | null>,
  vaults: RefObject<InstancedMesh | null>,
  vaultCores: RefObject<InstancedMesh | null>,
  lootBodies: RefObject<InstancedMesh | null>,
  devices: DeviceMeshes,
  barrels: RefObject<InstancedMesh | null>,
  viewmodel: RefObject<Group | null>,
  muzzleLight: RefObject<PointLight | null>,
): void {
  useFrame(({ camera, gl, scene }, delta) => {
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
    const boomMesh = droneBooms.current;
    const lampPlateMesh = droneLamps.current;
    const targetMesh = targets.current;
    const ammoMesh = ammoPickups.current;
    const healthMesh = healthPickups.current;
    const vaultMesh = vaults.current;
    const vaultCoreMesh = vaultCores.current;
    const bodyMesh = lootBodies.current;
    const seekerMesh = devices.seekers.current;
    const lampMesh = devices.lamps.current;
    const barrelMesh = barrels.current;
    if (
      ammoMesh === null ||
      healthMesh === null ||
      vaultMesh === null ||
      vaultCoreMesh === null ||
      bodyMesh === null ||
      seekerMesh === null ||
      barrelMesh === null ||
      capsuleMesh === null ||
      facingMesh === null ||
      propMesh === null ||
      droneMesh === null ||
      coreMesh === null ||
      boomMesh === null ||
      lampPlateMesh === null ||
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
    let lamp = 0;
    let vt = 0;
    let vc = 0;
    let bd = 0;
    deviceCounts.fill(0);
    // Bob and spin are derived from the clock, not replicated: they are the
    // only thing that makes a small box on a dark floor catch the eye, and
    // sending a phase for them would be paying per tick for a sine wave.
    const nowMs = performance.now();
    const now = nowMs / 1000;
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

      /**
       * Vaults, and the cores glowing through the seam of an unopened one.
       *
       * `health === 0` means emptied — the same convention a pickup uses — so a
       * cracked vault keeps its body and loses its glow. That is the whole of
       * the feedback and it is deliberately visible from across the atrium: the
       * one thing a player needs to know at range is whether a vault is still
       * worth crossing open ground for.
       */
      if (r.archetype === ARCHETYPE.Container) {
        if (vt >= MAX_CONTAINERS) continue;
        position.set(r.x, r.y + 0.65, r.z);
        euler.set(0, r.yaw, 0, "YXZ");
        quaternion.setFromEuler(euler);
        matrix.compose(position, quaternion, scale.set(1, 1, 1));
        vaultMesh.setMatrixAt(vt, matrix);
        vt++;
        if (r.health > 0 && vc < MAX_CONTAINERS) {
          // On the FRONT face, at chest height, so it reads as light escaping a
          // seam rather than as a decal on a box. Pulsed very slowly — a core
          // is a power source, not an alarm.
          const pulse = 0.9 + 0.1 * Math.sin(now * 1.7);
          position.set(
            r.x - Math.sin(r.yaw) * 0.36,
            r.y + 0.78,
            r.z - Math.cos(r.yaw) * 0.36,
          );
          matrix.compose(position, quaternion, scale.set(pulse, pulse, 1));
          vaultCoreMesh.setMatrixAt(vc, matrix);
          vc++;
        }
        continue;
      }

      // Somebody's kit. Stops being drawn once it has been stripped: an empty
      // container that still looks like loot is a walk across the map for
      // nothing, which the map is already asking enough of.
      if (r.archetype === ARCHETYPE.Loot) {
        if (bd >= MAX_CONTAINERS || r.health === 0) continue;
        position.set(r.x, r.y + 0.17, r.z);
        euler.set(0, deviceYaw(r.eid), 0, "YXZ");
        quaternion.setFromEuler(euler);
        matrix.compose(position, quaternion, scale.set(1, 1, 1));
        bodyMesh.setMatrixAt(bd, matrix);
        bd++;
        continue;
      }

      // Drones: a hull, a rotor cross, a sensor head and a lamp.
      //
      // The head is the crit zone (×3 damage in the hitbox config) and it is
      // drawn separately precisely so aiming at it is a decision the player can
      // make rather than a number they read about. None of it is
      // accent-coloured — art-direction §4 spends the five colours elsewhere,
      // and luminance carries this: a drone's whole readout is how bright its
      // lamp is, how fast its rotors are turning, and whether it is shaking.
      if (r.archetype === ARCHETYPE.Drone) {
        if (d >= MAX_DRONES) continue;
        const dead = r.health === 0;
        const flags = r.stateFlags;
        const alert = !dead && (flags & DRONE_STATE.Alert) !== 0;
        const winding = !dead && (flags & DRONE_STATE.WindingUp) !== 0;
        const firing = !dead && (flags & DRONE_STATE.Firing) !== 0;
        const staggered = !dead && (flags & DRONE_STATE.Staggered) !== 0;

        // Per-drone view state. A dead drone spins DOWN rather than stopping,
        // because a rotor that halts on the frame of death reads as the model
        // being swapped rather than as a machine falling out of the air.
        let vis = droneVis.get(r.eid);
        if (vis === undefined) {
          vis = { rotor: deviceYaw(r.eid), rotorRate: ROTOR_IDLE_RAD_PER_SEC, lamp: 0, seen: 0 };
          droneVis.set(r.eid, vis);
        }
        vis.seen = droneVisStamp;
        const rateTarget = dead
          ? 0
          : staggered
            ? ROTOR_IDLE_RAD_PER_SEC * 0.55
            : alert
              ? ROTOR_ALERT_RAD_PER_SEC
              : ROTOR_IDLE_RAD_PER_SEC;
        vis.rotorRate = approach(vis.rotorRate, rateTarget, ROTOR_SPIN_UP_PER_SEC, delta);
        vis.rotor += vis.rotorRate * delta;
        if (vis.rotor > TAU) vis.rotor -= TAU;

        // The lamp. Firing flickers on top of full; winding up pulses toward
        // it. The pulse is the tell — it is the only thing that happens BEFORE
        // the round, and `windUpTicks` has been half a second since M1 with
        // nothing on screen to spend it on.
        const lampTarget = dead
          ? 0
          : staggered
            ? LAMP_STAGGERED
            : firing
              ? LAMP_WINDUP * (0.72 + 0.28 * Math.sin(now * LAMP_FIRE_HZ * TAU))
              : winding
                ? LAMP_WINDUP * (0.55 + 0.45 * Math.sin(now * LAMP_WINDUP_HZ * TAU))
                : alert
                  ? LAMP_ALERT
                  : LAMP_PATROL;
        vis.lamp = approach(vis.lamp, lampTarget, LAMP_RISE_PER_SEC, delta);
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
            ) + (staggered ? Math.sin(now * STAGGER_HZ * TAU) * STAGGER_ROLL : 0);
        euler.set(dead ? 0 : r.pitch * DRONE_PITCH_VISUAL, r.yaw, bank, "YXZ");
        quaternion.setFromEuler(euler);
        const hullY = r.y + DRONE_HEIGHT * 0.42;
        matrix.compose(position.set(r.x, hullY, r.z), quaternion, scale.set(1, 1, 1));
        droneMesh.setMatrixAt(d, matrix);

        // Rotors. Two crossed bars in the hull's own frame, so they inherit
        // pitch and bank for free and stay a rotor PLANE rather than a pair of
        // sticks that keep pointing at the horizon while the machine tips.
        offset.set(0, ROTOR_RISE, 0).applyQuaternion(quaternion);
        position.set(r.x + offset.x, hullY + offset.y, r.z + offset.z);
        for (let b = 0; b < 2; b++) {
          rotorEuler.set(0, vis.rotor + b * (TAU / 4), 0, "YXZ");
          rotorQ.setFromEuler(rotorEuler);
          matrix.compose(position, rotorQ.premultiply(quaternion), scale.set(1, 1, 1));
          boomMesh.setMatrixAt(d * 2 + b, matrix);
        }

        // The sensor head, forward-mounted. This is the crit zone AND the front
        // of the silhouette — one object doing both is the point: the thing you
        // shoot for is the thing that tells you which way it is looking.
        offset.set(0, 0, -HEAD_FORWARD).applyQuaternion(quaternion);
        matrix.compose(
          position.set(r.x + offset.x, hullY + offset.y, r.z + offset.z),
          quaternion,
          scale.set(1, 1, 1),
        );
        coreMesh.setMatrixAt(d, matrix);

        // The lamp, on the face of the head. Scaled to nothing when dark rather
        // than merely dimmed: an unlit plate at 0.16 grey is still a hard-edged
        // rectangle in a monochrome frame, and a dead drone with a visible lamp
        // is a drone the player keeps checking.
        offset.set(0, 0, -(HEAD_FORWARD + LAMP_FORWARD)).applyQuaternion(quaternion);
        const lampScale = vis.lamp < 0.02 ? 0 : 1;
        matrix.compose(
          position.set(r.x + offset.x, hullY + offset.y, r.z + offset.z),
          quaternion,
          scale.set(lampScale, lampScale, lampScale),
        );
        lampPlateMesh.setMatrixAt(d, matrix);
        lampPlateMesh.setColorAt(d, lampColor.setScalar(vis.lamp));
        d++;
        continue;
      }

      // Thrown devices. FOUR bodies now, one per kind, chosen off `configId`.
      //
      // One box for all four was defensible while they were all new — the
      // behaviour was the content and the mesh was a placeholder. It stopped
      // being defensible the moment a player had all four on a belt: a frag, a
      // swarm canister, a mine and a smoke pot do completely different things
      // to the next ten seconds of your life, and telling them apart on the
      // floor was reading a lump.
      //
      // Four instanced meshes is four draw calls against a budget of 200, and
      // it is what a silhouette costs when the palette will not spend a hue on
      // you. See `deviceKind` for the mapping and `Scene.tsx` for the shapes.
      if (r.archetype === ARCHETYPE.Throwable) {
        if (th >= MAX_THROWABLES) continue;
        const kind = deviceKind(r.configId);
        const mesh = devices.bodies[kind]?.current;
        if (mesh === undefined || mesh === null) continue;
        const slot = deviceCounts[kind]!;
        if (slot >= mesh.count) continue;

        const stuck = (r.stateFlags & THROWABLE_STATE.Stuck) !== 0;
        const armed = (r.stateFlags & THROWABLE_STATE.Armed) !== 0;
        const spent = (r.stateFlags & THROWABLE_STATE.Spent) !== 0;
        position.set(r.x, r.y, r.z);

        // Attitude, and each kind gets its own because each kind IS a different
        // object. Everything here is a rate on a clock rather than a replicated
        // orientation, except the mine — see below.
        if (kind === DEVICE.Mine) {
          // The mine is the one that uses its replicated orientation, because
          // the orientation is the POINT: `alignYTo` put its local +Y on the
          // surface it stuck to, and a cylinder's axis is +Y, so a puck lies
          // flat on a floor, a wall or a ceiling for free.
          //
          // While it arms it spins about that normal — deploying — and stops
          // dead when it goes live. That is the arming WINDOW made visible,
          // which is the window an alert player has to shoot it in, and it was
          // previously a 15% scale change nobody could see.
          quaternion.set(r.ox, r.oy, r.oz, r.ow);
          if (!armed) {
            spinQ.setFromAxisAngle(UP, now * feel.view.mineDeployHz * TAU);
            quaternion.multiply(spinQ);
          }
          matrix.compose(position, quaternion, scale.set(1, 1, 1));
        } else if (stuck) {
          // Landed and still. A canister lies down; it does not keep tumbling
          // on the floor, and it does not stand to attention either.
          euler.set(1.5707963267948966, deviceYaw(r.eid), 0, "YXZ");
          quaternion.setFromEuler(euler);
          matrix.compose(position, quaternion, scale.set(1, 1, 1));
        } else {
          // In flight: tumbling end over end, phased off the entity id so two
          // grenades thrown together are not one grenade drawn twice.
          const t = now * feel.view.deviceTumbleHz * TAU + deviceYaw(r.eid);
          euler.set(t, t * 0.61, 0, "YXZ");
          quaternion.setFromEuler(euler);
          matrix.compose(position, quaternion, scale.set(1, 1, 1));
        }
        mesh.setMatrixAt(slot, matrix);
        deviceCounts[kind] = slot + 1;

        // The lamp. One shared mesh for every kind, because "is this thing
        // live" is the same question whatever the thing is — and it is the
        // question. A mine gets none: its tripwire and its own red emitter
        // already say it, and a second light would be two answers.
        if (kind !== DEVICE.Mine && lampMesh !== null && lamp < lampMesh.count) {
          // Blinks faster as the fuse runs down. `spawnedAtMs` is this client's
          // own estimate of the device's age — see the field's own note for
          // exactly what that is and is not worth.
          const age = (nowMs - r.spawnedAtMs) / 1000;
          const fuse = deviceFuseSeconds(r.configId);
          const t = fuse > 0 ? Math.min(1, age / fuse) : 1;
          const hz =
            feel.view.deviceBlinkStartHz +
            (feel.view.deviceBlinkEndHz - feel.view.deviceBlinkStartHz) * t * t;
          // A spent canister does not blink — it is done counting, it is
          // burning. It gets a steady lamp instead, so "about to go off" and
          // "already going off" are not the same signal.
          const on = spent ? 1 : Math.sin(age * hz * TAU) > 0 ? 1 : 0;
          matrix.compose(
            position.set(r.x, r.y + THROWABLE_HALF * 1.1, r.z),
            IDENTITY,
            scale.setScalar(on * feel.view.deviceLampMetres),
          );
          lampMesh.setMatrixAt(lamp, matrix);
          lamp++;
        }
        continue;
      }

      if (r.archetype === ARCHETYPE.Seeker) {
        if (sk >= MAX_SEEKERS) continue;
        position.set(r.x, r.y, r.z);
        // Spun on the clock rather than on a replicated orientation. A seeker
        // is 9 cm across and tumbling; a quaternion a tick for it would be
        // paying the wire for something nobody can resolve.
        //
        // A HUNTING seeker spins visibly faster and is drawn bigger. The trail
        // carries most of that tell (see `seekerHuntBurn`); this is the part
        // that still reads when the trail is behind cover.
        const hunting = (r.stateFlags & THROWABLE_STATE.Hunting) !== 0;
        const rate = hunting ? 3 : 1;
        euler.set(now * 5.5 * rate, now * 3.1 * rate, 0, "YXZ");
        quaternion.setFromEuler(euler);
        matrix.compose(position, quaternion, scale.setScalar(hunting ? 1.5 : 1));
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
      lampPlateMesh.setMatrixAt(j, matrix);
      boomMesh.setMatrixAt(j * 2, matrix);
      boomMesh.setMatrixAt(j * 2 + 1, matrix);
    }
    // Prune view state for drones that are no longer in the remote set. A raid
    // is twelve minutes long and drones die; without this the map grows by one
    // entry per drone that has ever existed.
    if (droneVis.size > MAX_DRONES) {
      for (const [eid, v] of droneVis) if (v.seen !== droneVisStamp) droneVis.delete(eid);
    }
    droneVisStamp++;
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
    // Each device body parks its own tail, because each has its own counter.
    for (let k = 0; k < DEVICE_COUNT; k++) {
      const mesh = devices.bodies[k]?.current;
      if (mesh === undefined || mesh === null) continue;
      for (let j = deviceCounts[k]!; j < mesh.instanceMatrix.count; j++) {
        matrix.compose(position.set(0, -1000, 0), quaternion.identity(), hidden);
        mesh.setMatrixAt(j, matrix);
      }
      mesh.count = mesh.instanceMatrix.count;
      mesh.instanceMatrix.needsUpdate = true;
    }
    if (lampMesh !== null) {
      for (let j = lamp; j < lampMesh.instanceMatrix.count; j++) {
        matrix.compose(position.set(0, -1000, 0), quaternion.identity(), hidden);
        lampMesh.setMatrixAt(j, matrix);
      }
      lampMesh.count = lampMesh.instanceMatrix.count;
      lampMesh.instanceMatrix.needsUpdate = true;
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
    boomMesh.count = MAX_DRONES * 2;
    lampPlateMesh.count = MAX_DRONES;
    targetMesh.count = MAX_TARGETS;
    vaultMesh.count = vt;
    vaultMesh.instanceMatrix.needsUpdate = true;
    vaultCoreMesh.count = vc;
    vaultCoreMesh.instanceMatrix.needsUpdate = true;
    bodyMesh.count = bd;
    bodyMesh.instanceMatrix.needsUpdate = true;
    ammoMesh.count = MAX_PICKUPS;
    healthMesh.count = MAX_PICKUPS;
    seekerMesh.count = MAX_SEEKERS;
    barrelMesh.count = MAX_PROPS;
    capsuleMesh.instanceMatrix.needsUpdate = true;
    facingMesh.instanceMatrix.needsUpdate = true;
    propMesh.instanceMatrix.needsUpdate = true;
    droneMesh.instanceMatrix.needsUpdate = true;
    coreMesh.instanceMatrix.needsUpdate = true;
    boomMesh.instanceMatrix.needsUpdate = true;
    lampPlateMesh.instanceMatrix.needsUpdate = true;
    if (lampPlateMesh.instanceColor !== null) lampPlateMesh.instanceColor.needsUpdate = true;
    targetMesh.instanceMatrix.needsUpdate = true;
    ammoMesh.instanceMatrix.needsUpdate = true;
    healthMesh.instanceMatrix.needsUpdate = true;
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
