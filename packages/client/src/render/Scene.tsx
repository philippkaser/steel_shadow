/**
 * The scene graph, built ONCE.
 *
 * Nothing in here re-renders per frame. Geometry is created from the shared map
 * definition on mount; every per-frame change happens in `useGameFrame`, which
 * mutates Object3D refs directly. If you find yourself adding `useState` to
 * this file, the thing you want is a ref and a line in `useGameFrame`.
 *
 * M2 added the lighting rig and the post stack. The scene graph is still built
 * exactly once; the rig syncs four lights from the look store in a priority-0
 * frame callback, and `<PostStack/>` renders nothing at all — it installs the
 * pipeline that `useGameFrame` draws through.
 */

import { useFrame } from "@react-three/fiber";
import { ACCENT, MOVE, RAMP, mapById } from "@steel/shared";
import { useLayoutEffect, useMemo, useRef } from "react";
import type {
  DirectionalLight,
  Group,
  HemisphereLight,
  InstancedMesh,
  PointLight,
} from "three";
import { Color, DoubleSide, Vector3 } from "three";
import { look } from "../feel/look.ts";
import { Combat } from "./Combat.tsx";
import { Greybox } from "./Greybox.tsx";
import { Viewmodel } from "./Viewmodel.tsx";
import { WeaponRacks } from "./WeaponRacks.tsx";
import { ExtractZones } from "./ExtractZones.tsx";
import { PostStack } from "./post/PostStack.tsx";
import { ACCENT_LAYER } from "./post/pipeline.ts";
import { Perf } from "r3f-perf";

/**
 * `?perf=1` — the brief's "`r3f-perf` HUD wired in".
 *
 * Opt-in, and it is worth saying why rather than defaulting it on. `r3f-perf`
 * drives its own display through React state at frame rate, which is the exact
 * thing CLAUDE.md forbids in the game loop — "never `setState` at 60Hz". That
 * is defensible for a dev tool and it does mean the tool perturbs the thing it
 * measures, so it does not belong in a frame anyone is judging. The numbers
 * that are always available (draw calls, triangles, programs, the post stack's
 * own CPU cost) are in `LookHud`, which writes textContent through refs and
 * costs nothing. Use this one when you want the GPU breakdown and a graph.
 */
const PERF = new URLSearchParams(location.search).get("perf") === "1";
import {
  DRONE_HEIGHT,
  MAX_DRONES,
  MAX_CONTAINERS,
  MAX_PICKUPS,
  MAX_PROPS,
  MAX_REMOTES,
  MAX_SEEKERS,
  MAX_TARGETS,
  MAX_THROWABLES,
  PROP_HALF,
  THROWABLE_HALF,
  useGameFrame,
} from "./useGameFrame.ts";

/**
 * Remote players.
 *
 * One InstancedMesh with a fixed cap, not one mesh per player: the draw-call
 * budget is 200 for the whole frame and players are the one entity class
 * guaranteed to be present. Instances beyond the live count are scaled to zero.
 */
function RemotesAndProps() {
  const capsules = useRef<InstancedMesh>(null);
  const facings = useRef<InstancedMesh>(null);
  const props = useRef<InstancedMesh>(null);
  const drones = useRef<InstancedMesh>(null);
  const droneCores = useRef<InstancedMesh>(null);
  const droneBooms = useRef<InstancedMesh>(null);
  const droneLamps = useRef<InstancedMesh>(null);
  const targets = useRef<InstancedMesh>(null);
  const ammoPickups = useRef<InstancedMesh>(null);
  const healthPickups = useRef<InstancedMesh>(null);
  const vaults = useRef<InstancedMesh>(null);
  const vaultCores = useRef<InstancedMesh>(null);
  const bodies = useRef<InstancedMesh>(null);
  const viewmodel = useRef<Group>(null);
  const muzzleLight = useRef<PointLight>(null);
  const fragBodies = useRef<InstancedMesh>(null);
  const swarmBodies = useRef<InstancedMesh>(null);
  const mineBodies = useRef<InstancedMesh>(null);
  const smokeBodies = useRef<InstancedMesh>(null);
  const deviceLamps = useRef<InstancedMesh>(null);
  const seekers = useRef<InstancedMesh>(null);
  /** Indexed by `DEVICE` — the array order IS the enum. See `useGameFrame`. */
  const deviceBodies = useMemo(
    () => [fragBodies, swarmBodies, mineBodies, smokeBodies],
    [],
  );
  const barrels = useRef<InstancedMesh>(null);

  /**
   * The core glow is the ONLY thing in the scene graph on the accent layer.
   *
   * `layers.set` REPLACES rather than adds, so this mesh is drawn in the accent
   * pass and nowhere else — which is what makes it a colour at all. The grade
   * is a pure function of luminance, so anything left in the main buffer comes
   * out grey however saturated its material is; CLAUDE.md: "the accents are a
   * separate RENDER PASS, not a bright colour".
   */
  useLayoutEffect(() => {
    vaultCores.current?.layers.set(ACCENT_LAYER);
  }, []);

  useGameFrame(
    capsules,
    facings,
    props,
    drones,
    droneCores,
    droneBooms,
    droneLamps,
    targets,
    ammoPickups,
    healthPickups,
    vaults,
    vaultCores,
    bodies,
    { bodies: deviceBodies, seekers, lamps: deviceLamps },
    barrels,
    viewmodel,
    muzzleLight,
  );

  return (
    <group>
      <instancedMesh ref={capsules} args={[undefined, undefined, MAX_REMOTES]} frustumCulled={false}>
        <capsuleGeometry args={[MOVE.hullRadius, MOVE.hullHeight - MOVE.hullRadius * 2, 4, 8]} />
        <meshStandardMaterial color="#8d8d88" roughness={0.7} />
      </instancedMesh>
      {/* A stub off the front of each capsule, so facing is legible while
          watching interpolation. Replaced by a viewmodel and a body in M1. */}
      <instancedMesh ref={facings} args={[undefined, undefined, MAX_REMOTES]} frustumCulled={false}>
        <boxGeometry args={[0.08, 0.08, 0.5]} />
        <meshBasicMaterial color="#d8d8d2" />
      </instancedMesh>

      {/* Physics props — server-simulated by Rapier, replicated with a full
          orientation and snapshot-interpolated like any other remote entity. */}
      <instancedMesh ref={props} args={[undefined, undefined, MAX_PROPS]} frustumCulled={false}>
        <boxGeometry args={[PROP_HALF * 2, PROP_HALF * 2, PROP_HALF * 2]} />
        <meshStandardMaterial color="#9a968c" roughness={0.75} metalness={0.08} />
      </instancedMesh>

      {/* Sentry drones.
     
          FOUR parts, because two was a featureless pill. A capsule and a small
          sphere is a lozenge in the dark: nothing about it says which way it is
          facing, that it is a machine, or that it is doing anything — and at
          the ranges this map fights at, "there is a grey blob over there" is
          the whole of what the player got.

          What separates a machine from a lozenge is HARD EDGES and BOOMS. The
          hull is a flattened box, the rotor booms are a cross of thin bars
          above it that spin (fast when it is hunting you, idling otherwise),
          the sensor head is forward-mounted so the silhouette has a front, and
          the lamp is a small bright plate on that head.

          All four are luminance. art-direction §4 spends colour in five places
          and an enemy is not one of them, so what carries a drone's STATE is
          brightness and motion — see the `DRONE_STATE` branch in
          `useGameFrame.ts`. Four instanced meshes, four draw calls, however
          many drones there are. */}
      {/* Metalness stays LOW, and that is not a style choice. There is no
          environment map in this scene — §11's SSR and planar reflections were
          both cut — so a metallic surface has almost nothing to reflect and
          renders as a black slab under three lights. At 0.45 the hull was
          exactly that: a silhouette-shaped hole with a lamp in it, which is
          what "the bots look bad" describes. `#9a968c` props next to it read as
          objects at 0.08, so the drones do too. */}
      <instancedMesh ref={drones} args={[undefined, undefined, MAX_DRONES]} frustumCulled={false}>
        <boxGeometry args={[0.46, 0.2, 0.62]} />
        <meshStandardMaterial color="#8d8d94" roughness={0.55} metalness={0.1} flatShading />
      </instancedMesh>
      {/* The booms. One mesh, two instances per drone, crossed — so a drone
          costs two instances here and reads as a quadrotor from any angle.
          Darker than the hull, so the cross reads as a separate part rather
          than as the hull having grown a fin. */}
      <instancedMesh ref={droneBooms} args={[undefined, undefined, MAX_DRONES * 2]} frustumCulled={false}>
        <boxGeometry args={[0.98, 0.04, 0.08]} />
        <meshStandardMaterial color="#6a6a70" roughness={0.65} metalness={0.08} flatShading />
      </instancedMesh>
      {/* The sensor head — the ×3 crit zone in the hitbox config, drawn as its
          own object so aiming for it is a choice the player can SEE rather than
          a number in a config file. */}
      <instancedMesh
        ref={droneCores}
        args={[undefined, undefined, MAX_DRONES]}
        frustumCulled={false}
      >
        <sphereGeometry args={[0.115, 10, 8]} />
        <meshStandardMaterial
          color="#c9c7bf"
          emissive={new Color("#2a2a2e")}
          roughness={0.28}
          metalness={0.15}
        />
      </instancedMesh>
      {/* The lamp. Unlit and bright, so it survives the grade and the dither
          and reads at forty metres — which is the entire job. Its BRIGHTNESS is
          the drone's state: dim on patrol, hard while it winds up to shoot,
          driven per instance through `setColorAt`.

          `DoubleSide` on purpose. §29.1 cost this project every full billboard
          in the game to one swapped argument pair, and a 13 cm plate is not
          worth a second chance to get a facing sign wrong — from behind, the
          sensor head it is mounted on occludes it anyway, which is the same
          answer single-sidedness would have given. */}
      <instancedMesh ref={droneLamps} args={[undefined, undefined, MAX_DRONES]} frustumCulled={false}>
        <planeGeometry args={[0.13, 0.055]} />
        <meshBasicMaterial color="#ffffff" side={DoubleSide} depthWrite={false} toneMapped={false} />
      </instancedMesh>

      {/* Dev-room shooting dummies. Player-shaped and player-sized, because the
          whole point is that what you learn on them transfers — a target with
          its own dimensions would teach you the wrong lead. */}
      <instancedMesh ref={targets} args={[undefined, undefined, MAX_TARGETS]} frustumCulled={false}>
        <capsuleGeometry args={[MOVE.hullRadius, MOVE.hullHeight - MOVE.hullRadius * 2, 4, 8]} />
        <meshStandardMaterial color="#b4b0a4" roughness={0.85} metalness={0.02} />
      </instancedMesh>

      {/* Pickups. Shape is the whole channel — art-direction §4 spends colour in
          five places and a supply crate is not one of them, so ammunition is a
          flat wide box and a health pack is a tall narrow one. Both are lifted
          one step off the ramp's floor and slightly emissive so they read
          against `void` at range without spending any of the accent budget. */}
      <instancedMesh
        ref={ammoPickups}
        args={[undefined, undefined, MAX_PICKUPS]}
        frustumCulled={false}
      >
        <boxGeometry args={[0.34, 0.16, 0.24]} />
        <meshStandardMaterial
          color={RAMP.steel}
          emissive={new Color(RAMP.iron)}
          roughness={0.55}
          metalness={0.3}
        />
      </instancedMesh>
      <instancedMesh
        ref={healthPickups}
        args={[undefined, undefined, MAX_PICKUPS]}
        frustumCulled={false}
      >
        <boxGeometry args={[0.18, 0.34, 0.18]} />
        <meshStandardMaterial
          color={RAMP.bone}
          emissive={new Color(RAMP.gunmetal)}
          roughness={0.4}
          metalness={0.1}
        />
      </instancedMesh>

      {/* Vaults, and the cores inside them.

          The vault BODY is luminance, like everything else in the world. The
          glow is `ACCENT.coreGreen`, and this is the one place in the whole
          renderer where that token is legal: art-direction's fifth colour is
          data cores, and these are data cores. It sits on `ACCENT_LAYER`, which
          is what makes it a colour at all — the grade is a pure function of
          luminance, so an accent left in the main buffer comes out grey.

          It is also the ONE thing on the map that draws you across open ground,
          which is the entire reason the palette reserved a colour for it. An
          emptied vault stops drawing its glow, so a cracked one reads as spent
          from the far side of the atrium. */}
      <instancedMesh ref={vaults} args={[undefined, undefined, MAX_CONTAINERS]} frustumCulled={false}>
        <boxGeometry args={[1.1, 1.3, 0.7]} />
        <meshStandardMaterial color={RAMP.gunmetal} roughness={0.65} metalness={0.45} />
      </instancedMesh>
      <instancedMesh
        ref={vaultCores}
        args={[undefined, undefined, MAX_CONTAINERS]}
        frustumCulled={false}
      >
        <boxGeometry args={[0.5, 0.12, 0.06]} />
        <meshBasicMaterial color={new Color(ACCENT.coreGreen)} toneMapped={false} />
      </instancedMesh>

      {/* Somebody's kit, on the floor where they fell.

          Deliberately NOT a corpse mesh. A body lying on the ground is a
          silhouette a player has to distinguish from a living one at range,
          under a monochrome grade, which is precisely the thing CLAUDE.md says
          the palette cannot help with. A low crate with a lid reads as a
          container from any angle and never reads as a threat. */}
      <instancedMesh ref={bodies} args={[undefined, undefined, MAX_CONTAINERS]} frustumCulled={false}>
        <boxGeometry args={[0.8, 0.34, 0.55]} />
        <meshStandardMaterial
          color={RAMP.steel}
          emissive={new Color(RAMP.iron)}
          roughness={0.75}
          metalness={0.2}
        />
      </instancedMesh>

      {/* Thrown devices — FOUR bodies, one per kind.

          All four were one box, which was fine while the behaviour was the
          content and the mesh was a placeholder. It stopped being fine the
          moment a player carried all four: a frag, a swarm canister, a mine
          and a smoke pot do completely different things to the next ten
          seconds, and telling them apart on a dark floor was reading a lump.

          The palette will not spend a hue on a grenade — art-direction
          reserves colour for five things and this is none of them — so the
          separation has to be SILHOUETTE, and silhouette is what these are:
          faceted ball, hex canister, flat puck, tall can. Legible at the
          320×180 internal target, which is where a 16 cm object lives or dies.

          Four instanced draws against a budget of 200. See `DEVICE` for the
          order, which is the array order `useGameFrame` indexes. */}
      {/* M-4 SPLIT — a faceted ball. The one that is unmistakably a grenade. */}
      <instancedMesh
        ref={fragBodies}
        args={[undefined, undefined, MAX_THROWABLES]}
        frustumCulled={false}
      >
        <icosahedronGeometry args={[THROWABLE_HALF * 1.05, 0]} />
        <meshStandardMaterial
          color={RAMP.gunmetal}
          emissive={new Color(RAMP.iron)}
          roughness={0.5}
          metalness={0.45}
        />
      </instancedMesh>
      {/* HK-2 SWARM — a hex canister, wider than it is tall. It is a container
          for seven other things and it should look like one. */}
      <instancedMesh
        ref={swarmBodies}
        args={[undefined, undefined, MAX_THROWABLES]}
        frustumCulled={false}
      >
        <cylinderGeometry args={[THROWABLE_HALF, THROWABLE_HALF, THROWABLE_HALF * 2.1, 6]} />
        <meshStandardMaterial
          color={RAMP.steel}
          emissive={new Color(RAMP.iron)}
          roughness={0.35}
          metalness={0.6}
        />
      </instancedMesh>
      {/* TW-1 PICKET — a flat puck, and the geometry does real work here: a
          cylinder's axis is +Y and `alignYTo` puts the body's +Y on the
          surface normal, so it lies flat on a floor, a wall or a ceiling with
          no extra rotation anywhere. Wider than the others because a mine is a
          thing you are meant to spot before you cross it. */}
      <instancedMesh
        ref={mineBodies}
        args={[undefined, undefined, MAX_THROWABLES]}
        frustumCulled={false}
      >
        <cylinderGeometry args={[THROWABLE_HALF * 1.5, THROWABLE_HALF * 1.15, THROWABLE_HALF * 0.7, 8]} />
        <meshStandardMaterial
          color={RAMP.gunmetal}
          emissive={new Color(RAMP.iron)}
          roughness={0.4}
          metalness={0.55}
        />
      </instancedMesh>
      {/* VL-9 CURTAIN — a tall thin can, the classic smoke pot. It outlives
          its own pop now (`THROWABLE_STATE.Spent`) and lies on the floor
          venting for the whole life of the cloud. */}
      <instancedMesh
        ref={smokeBodies}
        args={[undefined, undefined, MAX_THROWABLES]}
        frustumCulled={false}
      >
        <cylinderGeometry args={[THROWABLE_HALF * 0.62, THROWABLE_HALF * 0.62, THROWABLE_HALF * 2.9, 8]} />
        <meshStandardMaterial
          color={RAMP.iron}
          emissive={new Color(RAMP.gunmetal)}
          roughness={0.6}
          metalness={0.3}
        />
      </instancedMesh>

      {/* The status lamp. One mesh for every kind, because "is this live" is
          the same question whatever the device is — and on a dark floor it is
          THE question. Blinks faster as a fuse runs down; steady on a canister
          that is already venting.

          LUMINANCE, not accent. art-direction's five places do not include a
          grenade, and this is a bright dot rather than a hue. `toneMapped` off
          so it survives the grade at the value it was authored at. */}
      <instancedMesh
        ref={deviceLamps}
        args={[undefined, undefined, MAX_THROWABLES]}
        frustumCulled={false}
      >
        <sphereGeometry args={[1, 6, 4]} />
        <meshBasicMaterial color={RAMP.bone} toneMapped={false} />
      </instancedMesh>

      {/* Swarm seekers. Deliberately SMALLER than the thing that spawned them
          and slightly emissive, because the one question a player has about a
          seeker is "where is it" and the answer has to survive a 320×180
          internal target. */}
      <instancedMesh ref={seekers} args={[undefined, undefined, MAX_SEEKERS]} frustumCulled={false}>
        <sphereGeometry args={[0.075, 8, 6]} />
        <meshStandardMaterial
          color={RAMP.steel}
          emissive={new Color(RAMP.bone)}
          emissiveIntensity={0.6}
          roughness={0.3}
          metalness={0.4}
        />
      </instancedMesh>

      {/* Explosive barrels. The same body as a crate — same cube, same mass, so
          the movement solver and Rapier cannot tell them apart — and a
          different mesh, because a hazard you are meant to shoot has to be
          legible as one before it goes off. Shape and material do that work;
          art-direction spends no colour here. */}
      <instancedMesh ref={barrels} args={[undefined, undefined, MAX_PROPS]} frustumCulled={false}>
        <cylinderGeometry args={[PROP_HALF * 0.92, PROP_HALF * 0.92, PROP_HALF * 2, 12]} />
        <meshStandardMaterial
          color={RAMP.iron}
          emissive={new Color(RAMP.gunmetal)}
          emissiveIntensity={0.35}
          roughness={0.4}
          metalness={0.6}
        />
      </instancedMesh>

      {/* The weapon viewmodel — one of M1's two blocked assets, now supplied.
          Every kick, sway, reload and heal system already wrote to this group;
          `Viewmodel` only changes what is inside it, and falls back to M1's
          placeholder box if the model fails to load.

          The model's emissive map renders on the BASE layer, so the grade turns
          it grey like every other surface. That is deliberate and it is also an
          open question: `ACCENT_LAYER` would keep its hue, but art-direction §4
          spends colour in five places and a gun's indicator lights are not one
          of them. Putting it there would not make it brighter, it would make it
          a sixth colour. */}
      <Viewmodel groupRef={viewmodel} />

      {/* The muzzle flash as a real light. No shadows — see the config note on
          why M1 refused one and why it is affordable now. Colour is `flare`
          rather than an accent: this lights the WORLD, which is graded to
          luminance, so a hue here would be thrown away and would only risk
          being mistaken for a sixth colour. */}
      <pointLight
        ref={muzzleLight}
        intensity={0}
        distance={16}
        decay={2}
        color={RAMP.flare}
        castShadow={false}
      />
    </group>
  );
}

/**
 * The lighting rig — art-direction §6, and it is a rig rather than three
 * `<light>` tags because §6's rules are about separation, not illumination.
 *
 *   "Silhouette first ... Rim light is the separation mechanism, not fill.
 *    Hard, narrow, high-contrast ... Few lights, all motivated. The press kit
 *    runs three practical sources for the whole shot."
 *
 * Three sources: a key and two rims, with the hemisphere fill kept deliberately
 * low. The temptation with a crushed dark end is to lift the ambient until the
 * corners are visible; §2 proves that cannot work, because `void`, `pitch` and
 * `slate` are within 1.3:1 of each other and stay indistinguishable however
 * bright they get. Brightness is not the missing channel — edges are.
 *
 * The angles and intensities are live in the look lab, which is the point:
 * "one image that would be accepted as the target frame" is still missing, so
 * every number here is a starting position rather than a decision.
 */
function Rig() {
  const ambient = useRef<HemisphereLight>(null);
  const key = useRef<DirectionalLight>(null);
  const rim = useRef<DirectionalLight>(null);
  const backRim = useRef<DirectionalLight>(null);

  // Priority 0, so it runs BEFORE useGameFrame draws — R3F runs callbacks in
  // ascending priority order and the draw is at 1. Eight float compares and a
  // couple of `setFromSphericalCoords` when the lab actually moves something;
  // no allocation, no setState, nothing per-frame in the common case.
  useFrame(() => {
    const l = look.lights;
    if (ambient.current !== null && ambient.current.intensity !== l.ambient) {
      ambient.current.intensity = l.ambient;
    }
    applyLight(key.current, l.key, l.keyAzimuth, l.keyElevation);
    applyLight(rim.current, l.rim, l.rimAzimuth, l.rimElevation);
    // The back rim opposes the key exactly. It is the one that separates a
    // figure from the wall behind it, so it is placed by the key rather than
    // given its own angles — two independent rims is two things to keep aimed.
    applyLight(backRim.current, l.backRim, l.keyAzimuth + 180, l.rimElevation);
  }, 0);

  return (
    <>
      <hemisphereLight ref={ambient} args={["#c2c6cc", "#26262b", 0.28]} />
      <directionalLight ref={key} />
      <directionalLight ref={rim} />
      <directionalLight ref={backRim} />
    </>
  );
}

const lightDir = new Vector3();

/** Place a directional light from azimuth/elevation in degrees. */
function applyLight(
  light: DirectionalLight | null,
  intensity: number,
  azimuthDeg: number,
  elevationDeg: number,
): void {
  if (light === null) return;
  if (light.intensity !== intensity) light.intensity = intensity;
  const az = azimuthDeg * DEG;
  const el = elevationDeg * DEG;
  // A directional light points from its position at the origin, so the
  // distance is arbitrary; 30 keeps it clear of any map geometry that might
  // one day cast into it.
  lightDir.set(
    Math.cos(el) * Math.sin(az),
    Math.sin(el),
    Math.cos(el) * Math.cos(az),
  ).multiplyScalar(30);
  if (!light.position.equals(lightDir)) light.position.copy(lightDir);
}

const DEG = Math.PI / 180;

export function Scene({ mapId }: { mapId: number }) {
  const map = mapById(mapId);
  return (
    <>
      {/*
        The background is `void` and there is NO scene fog.

        M0 and M1 used three's fog for depth. M2 removes it because haze now
        happens in the composite (art-direction §6, "atmospheric perspective is
        the primary depth cue"), and it has to happen there rather than here:
        scene fog is mixed into the base pass BEFORE the grade, so it would be
        desaturated and split-toned along with everything else and its density
        would fight the black point. Post-haze is applied to the graded image
        and tinted to match, which is the only order that reads correctly.

        Running both would be two hazes, and the one you tuned would be fighting
        the one you forgot about.
      */}
      <color attach="background" args={[new Color(RAMP.void)]} />
      <Rig />
      <Greybox boxes={map.boxes} />
      <RemotesAndProps />
      {/* Dev-room armoury. Built from map data, so a map without racks renders
          nothing and costs nothing. */}
      <WeaponRacks mapId={mapId} />
      <ExtractZones mapId={mapId} />
      <Combat />
      <PostStack />
      {PERF && <Perf position="bottom-left" />}
    </>
  );
}
