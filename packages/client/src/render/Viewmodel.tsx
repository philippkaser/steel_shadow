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
import { useRef, useState } from "react";
import type { Group, Object3D } from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { feel } from "../feel/config.ts";
import { gameState } from "../game/state.ts";
import { fitModel } from "./fitModel.ts";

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

/**
 * Fetch a weapon model, sharing the download with every other caller.
 *
 * Exported because the dev room's weapon racks want the same models the
 * viewmodel does, and a second loader would mean downloading 13 MB twice and
 * holding two copies of every texture. It also means walking past the armoury
 * WARMS the cache: by the time you take a rifle off a rack, its model is
 * already in memory and the swap costs nothing.
 */
export function loadModel(asset: string): Promise<Object3D> {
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
   * What the fit currently describes: WHICH object, and at what pose.
   *
   * Four numbers rather than a React dependency array, because all four are
   * `leva` sliders in the feel lab and the feel store is a plain mutable object
   * by design — nothing re-renders when it changes. Reading them as props meant
   * the orientation sliders moved a number that never reached the model, which
   * is the worst kind of tuning control: one that looks like it works.
   *
   * `object` is in here for a race that the numbers alone cannot see. Marking
   * the pose dirty when a load resolves and then waiting for React to commit
   * the new model leaves a window of one or more frames in which the OLD model
   * is still mounted — that frame fits the old model and records the new pose
   * as done, so the model that actually arrives is never fitted at all. It
   * stays at scale 1, which for these assets is a gun nine times too big with
   * the camera inside it. Keying on identity makes the question "is THIS object
   * fitted to THIS pose", which has no such window.
   */
  const fitted = useRef<{
    object: Object3D | null;
    length: number;
    yaw: number;
    pitch: number;
    roll: number;
  }>({ object: null, length: -1, yaw: 0, pitch: 0, roll: 0 });

  /**
   * Watch the loadout for a different weapon, load its model, and keep it
   * fitted to the current pose.
   *
   * A `useFrame` at priority 0 rather than a subscription, because both things
   * it watches — the loadout and the feel store — are plain mutable objects by
   * design (see `game/state.ts`), and the checks are a string compare and four
   * float compares. That is not a cost worth avoiding with machinery that would
   * put React back in the game loop.
   */
  useFrame(() => {
    const l = gameState.loadout;
    const asset = l.slots[l.activeSlot]?.viewmodelAsset ?? "";
    if (asset !== "" && asset !== loadedAsset.current) {
      loadedAsset.current = asset;
      loadModel(asset)
        .then((scene) => {
          // Guard against a slow load landing after the player has swapped.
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
    }

    // Refit when the model, its length or its ORIENTATION changes. All four
    // move the answer: the recentre happens after rotation, so a yaw change
    // moves the model's centre as surely as a length change does. Four float
    // compares a frame, and a fit only when one of them actually moved.
    const v = feel.view;
    const f = fitted.current;
    if (
      model !== null &&
      (f.object !== model ||
        f.length !== v.vmModelLengthMetres ||
        f.yaw !== v.vmModelYawDeg ||
        f.pitch !== v.vmModelPitchDeg ||
        f.roll !== v.vmModelRollDeg)
    ) {
      f.object = model;
      f.length = v.vmModelLengthMetres;
      f.yaw = v.vmModelYawDeg;
      f.pitch = v.vmModelPitchDeg;
      f.roll = v.vmModelRollDeg;
      // The model's own forward axis is not the camera's, so the orientation is
      // a config value rather than a guess baked into the file — and it is set
      // HERE rather than as a `rotation` prop, because `fitModel` reads it and
      // has to see the pose the model is actually in.
      model.rotation.set(f.pitch * DEG, f.yaw * DEG, f.roll * DEG);
      fitModel(model, f.length);
    }

    applyRaise(inner.current);
  }, 0);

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
          /* Orientation and scale are applied imperatively in the frame
             callback above, not as props — see `fitted`. */
          <primitive object={model} />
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
