/**
 * The weapon viewmodel.
 *
 * This is one of the two assets `CLAUDE.md` listed as blocking M1 sign-off —
 * "the M1 weapon viewmodel ... cannot be generated here". It has now been
 * supplied (`assets/pistol.glb`), so the placeholder boxes are gone and the
 * kick, sway, reload and heal systems that were driving them are driving a real
 * model instead. None of those systems changed: they were always writing to a
 * `Group`, and this replaces what is inside it.
 *
 * ── What the grade does to this model ───────────────────────────────────────
 *
 * The glb ships four textures: base colour, normal, metallic-roughness and
 * emissive. Under this pipeline **the base colour is dead weight**, and that is
 * not a criticism of the asset — art-direction §3 says so in advance:
 *
 *   "albedo is thrown away here. Author flat mid-grey albedos and put the
 *    budget in normal and roughness ... A texture artist who spends a week on
 *    albedo variation has wasted a week — the grade will delete it."
 *
 * The composite grades the base pass to a pure function of luminance, so every
 * hue in that JPEG arrives as the grey of its own brightness. Normal and
 * roughness are doing all the visible work. The base colour is kept bound
 * because its LUMINANCE is still real information — it is where the model says
 * which parts are dark — but a future pass over this asset should spend its
 * bytes on the other two maps.
 *
 * The emissive map is a live question rather than a settled one: emissive on
 * the base layer is graded grey like everything else, and putting it on
 * `ACCENT_LAYER` would make it a sixth colour (CLAUDE.md is explicit that
 * putting a grey object on that layer does not make it brighter, it makes it a
 * bug). It renders as luminance for now — see the note in `Scene.tsx`.
 */

import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Group, Object3D } from "three";
import { Box3, Vector3 } from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { feel } from "../feel/config.ts";

/** Where the dev server puts binary assets. */
const MODEL_URL = "/assets/pistol.glb";

/**
 * Load the model once per session and share it.
 *
 * A module-level promise rather than a hook with a cache: the viewmodel mounts
 * once, but a map change remounts the scene graph, and re-downloading 13 MB
 * because the player pressed `M` would be a visible stall for no reason.
 */
let modelPromise: Promise<Object3D> | null = null;

function loadModel(): Promise<Object3D> {
  if (modelPromise === null) {
    modelPromise = new Promise((resolve, reject) => {
      new GLTFLoader().load(
        MODEL_URL,
        (gltf) => resolve(gltf.scene),
        undefined,
        (err) => reject(err),
      );
    });
  }
  return modelPromise;
}

/**
 * Normalise the model to a known size and origin.
 *
 * The asset arrives in whatever units and at whatever origin it was authored
 * in, and a viewmodel has to sit a fixed distance from the eye. Rather than
 * asking someone to guess a scale factor, this measures the bounding box and
 * scales the longest axis to `vmModelLengthMetres` — a config number with an
 * honest unit, "how long is the gun". The model is then recentred on its own
 * bounds so the rest pose means the same thing whatever gets dropped in next.
 */
function fitModel(object: Object3D, lengthMetres: number): void {
  const box = new Box3().setFromObject(object);
  const size = box.getSize(new Vector3());
  const longest = Math.max(size.x, size.y, size.z);
  if (longest > 0) {
    const scale = lengthMetres / longest;
    object.scale.setScalar(scale);
  }
  // Recentre AFTER scaling, using the scaled bounds.
  const scaled = new Box3().setFromObject(object);
  const centre = scaled.getCenter(new Vector3());
  object.position.sub(centre);
}

export function Viewmodel({ groupRef }: { groupRef: React.RefObject<Group | null> }) {
  const [model, setModel] = useState<Object3D | null>(null);
  const failed = useRef(false);

  useLayoutEffect(() => {
    let cancelled = false;
    loadModel()
      .then((scene) => {
        if (!cancelled) setModel(scene.clone(true));
      })
      .catch((err: unknown) => {
        // A missing model must not take the frame with it. The placeholder is
        // still here precisely so a failed load degrades to M1's box rather
        // than to an empty hand and a console error nobody reads.
        failed.current = true;
        console.warn("[viewmodel] falling back to the placeholder:", err);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const fitted = useMemo(() => {
    if (model === null) return null;
    fitModel(model, feel.view.vmModelLengthMetres);
    return model;
  }, [model]);

  return (
    <group ref={groupRef}>
      {fitted === null ? (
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
          object={fitted}
          rotation={[
            feel.view.vmModelPitchDeg * DEG,
            feel.view.vmModelYawDeg * DEG,
            feel.view.vmModelRollDeg * DEG,
          ]}
        />
      )}
    </group>
  );
}

const DEG = Math.PI / 180;
