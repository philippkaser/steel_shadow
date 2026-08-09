/**
 * The weapon viewmodel.
 *
 * Which model is on screen is a function of the LOADOUT, not a constant: the
 * weapon's own config names its asset (`assets.viewmodel`) and this loads it.
 * That is the last place the "a weapon is data" claim was still a promise —
 * adding the four M5 weapons touched their JSON, their models, and nothing in
 * this file except the removal of the hardcoded path that used to be here.
 *
 * ── What the grade does to these models ──────────────────────────────────────
 *
 * Each glb ships four textures: base colour, normal, metallic-roughness and
 * emissive. Under this pipeline **the base colour is dead weight**, and that is
 * not a criticism of the assets — art-direction §3 says so in advance:
 *
 *   "albedo is thrown away here. Author flat mid-grey albedos and put the
 *    budget in normal and roughness ... A texture artist who spends a week on
 *    albedo variation has wasted a week — the grade will delete it."
 *
 * The composite grades the base pass to a pure function of luminance, so every
 * hue in those JPEGs arrives as the grey of its own brightness. Normal and
 * roughness are doing all the visible work. The base colour is kept bound
 * because its LUMINANCE is still real information — it is where the model says
 * which parts are dark — but a future pass over these assets should spend its
 * bytes on the other two maps.
 *
 * The emissive map is a live question rather than a settled one: emissive on
 * the base layer is graded grey like everything else, and putting it on
 * `ACCENT_LAYER` would make it a sixth colour (CLAUDE.md is explicit that
 * putting a grey object on that layer does not make it brighter, it makes it a
 * bug). It renders as luminance for now — see the note in `Scene.tsx`.
 *
 * ── Why the models are cached and never evicted ──────────────────────────────
 *
 * Five weapons at 12–15 MB each is 65 MB of glb. Loading one costs a visible
 * hitch, so a swap must never trigger one: every model a player is carrying is
 * fetched when the loadout arrives and kept for the session. Evicting on swap
 * would mean paying that hitch every time somebody switched to their sidearm
 * and back, which is the most common thing a player does with this mechanic.
 */

import { useFrame } from "@react-three/fiber";
import { useEffect, useRef, useState } from "react";
import type { Group, Object3D } from "three";
import { Box3, Vector3 } from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { feel } from "../feel/config.ts";
import { gameState } from "../game/state.ts";

/** Where the dev server puts binary assets. */
const ASSET_BASE = "/assets/";

/**
 * Load each model once per session and share it.
 *
 * A module-level cache rather than a hook with state: the viewmodel mounts
 * once, but a map change remounts the scene graph, and re-downloading 13 MB
 * because the player pressed `M` would be a visible stall for no reason.
 */
const modelCache = new Map<string, Promise<Object3D>>();

function loadModel(asset: string): Promise<Object3D> {
  let promise = modelCache.get(asset);
  if (promise === undefined) {
    promise = new Promise<Object3D>((resolve, reject) => {
      new GLTFLoader().load(
        ASSET_BASE + asset,
        (gltf) => resolve(gltf.scene),
        undefined,
        (err) => reject(err),
      );
    });
    modelCache.set(asset, promise);
  }
  return promise;
}

/**
 * Normalise the model to a known size and origin.
 *
 * The asset arrives in whatever units and at whatever origin it was authored
 * in, and a viewmodel has to sit a fixed distance from the eye. Rather than
 * asking someone to guess a scale factor, this measures the bounding box and
 * scales the longest axis to the weapon's own `lengthMetres` — a config number
 * with an honest unit, "how long is the gun". The model is then recentred on
 * its own bounds so the rest pose means the same thing whatever gets dropped in
 * next, and so a 1.12 m railgun and a 20 cm pistol both hang off the same
 * offsets.
 */
function fitModel(object: Object3D, lengthMetres: number): void {
  object.scale.setScalar(1);
  object.position.set(0, 0, 0);
  const box = new Box3().setFromObject(object);
  const size = box.getSize(new Vector3());
  const longest = Math.max(size.x, size.y, size.z);
  if (longest > 0) object.scale.setScalar(lengthMetres / longest);
  // Recentre AFTER scaling, using the scaled bounds.
  const scaled = new Box3().setFromObject(object);
  const centre = scaled.getCenter(new Vector3());
  object.position.sub(centre);
}

const DEG = Math.PI / 180;

/**
 * How far below the rest pose the gun starts a raise, metres, and how far it
 * rolls doing it.
 *
 * Body numbers rather than weapon numbers: how a gun is BROUGHT UP is a
 * property of the hands, and a player whose draw angle changed with their
 * weapon would read as two different people. What the weapon owns is how LONG
 * it takes (`raiseTicks`), which is the part that says "this thing is heavy".
 */
const RAISE_DROP_METRES = 0.42;
const RAISE_ROLL_DEG = 34;

export function Viewmodel({ groupRef }: { groupRef: React.RefObject<Group | null> }) {
  const [model, setModel] = useState<Object3D | null>(null);
  /** Which asset `model` is. Compared per frame; the load is not. */
  const loadedAsset = useRef("");
  const inner = useRef<Group>(null);

  /**
   * Watch the loadout for a different weapon, and load its model.
   *
   * A `useFrame` at priority 0 rather than a subscription, because the loadout
   * is a plain object by design (see `game/state.ts`) — and the check is a
   * string compare, which is not a per-frame cost worth avoiding with
   * machinery that would put React back in the game loop.
   */
  useFrame(() => {
    const l = gameState.loadout;
    const asset = l.slots[l.activeSlot]?.viewmodelAsset ?? "";
    if (asset === "" || asset === loadedAsset.current) {
      applyRaise(inner.current);
      return;
    }
    loadedAsset.current = asset;
    loadModel(asset)
      .then((scene) => {
        // Guard against a slow load landing after the player has swapped again.
        if (loadedAsset.current !== asset) return;
        setModel(scene.clone(true));
      })
      .catch((err: unknown) => {
        // A missing model must not take the frame with it. The placeholder is
        // still here precisely so a failed load degrades to M1's box rather
        // than to an empty hand and a console error nobody reads.
        console.warn(`[viewmodel] falling back to the placeholder for ${asset}:`, err);
        loadedAsset.current = "";
        setModel(null);
      });
    applyRaise(inner.current);
  }, 0);

  // Refit whenever the model or its weapon's length changes. `lengthMetres` is
  // a live slider in the feel lab, so this cannot be done once at load.
  const length = feel.view.vmModelLengthMetres;
  useEffect(() => {
    if (model !== null) fitModel(model, length);
  }, [model, length]);

  return (
    <group ref={groupRef}>
      <group ref={inner}>
        {model === null ? (
          /* M1's placeholder. Still the fallback path — see the catch above. */
          <>
            <mesh position={[0, 0, -0.16]}>
              <boxGeometry args={[0.07, 0.09, 0.42]} />
              <meshStandardMaterial color="#5d5d61" roughness={0.5} metalness={0.4} />
            </mesh>
            <mesh position={[0, -0.07, -0.02]}>
              <boxGeometry args={[0.055, 0.13, 0.08]} />
              <meshStandardMaterial color="#4a4a4e" roughness={0.6} metalness={0.3} />
            </mesh>
          </>
        ) : (
          /* The model's own forward axis is not the camera's, so the orientation
             is a config value rather than a guess baked into the file. */
          <primitive
            object={model}
            rotation={[
              feel.view.vmModelPitchDeg * DEG,
              feel.view.vmModelYawDeg * DEG,
              feel.view.vmModelRollDeg * DEG,
            ]}
          />
        )}
      </group>
    </group>
  );
}

/**
 * The raise, applied to an inner group so it composes with everything else.
 *
 * Deliberately NOT summed into `gameState.viewmodel` alongside the kick, the
 * pose and the locomotion. Those four all describe a gun that is IN THE
 * PLAYER'S HANDS and they sum because each owns a different cause
 * (architecture §22). A raise is the gun arriving, which is a different kind of
 * thing: it has to be able to put the model entirely below frame, and anything
 * that can dominate the others belongs outside their sum rather than as a
 * fifth, much larger term inside it.
 *
 * `raiseProgress` runs 0→1 over the weapon's own `raiseTicks` and sits at 1
 * otherwise, so this is exactly zero whenever nothing is being raised.
 */
function applyRaise(group: Group | null): void {
  if (group === null) return;
  const t = gameState.local.raiseProgress;
  if (t >= 1) {
    if (group.position.y !== 0) {
      group.position.set(0, 0, 0);
      group.rotation.set(0, 0, 0);
    }
    return;
  }
  // Ease out: the gun comes up fast and settles, rather than travelling at a
  // constant speed and stopping dead. `(1-t)²` is the same curve the muzzle
  // flash and the impact burst collapse on.
  const remaining = (1 - t) * (1 - t);
  group.position.set(0, -RAISE_DROP_METRES * remaining, 0);
  group.rotation.set(0, 0, RAISE_ROLL_DEG * DEG * remaining);
}
