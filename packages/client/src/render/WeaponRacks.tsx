/**
 * The dev room's armoury: one rack per weapon, walk up and press F.
 *
 * ── Built from the MAP, not from replication ────────────────────────────────
 *
 * A rack never moves, never runs out and never disappears, so both sides
 * already have everything they need the moment `S_WELCOME` names the map. That
 * makes the whole feature free on the wire — see `MapWeaponRack` for the
 * argument, and for why ammunition and health packs are the other case.
 *
 * It also means this component builds its scene graph ONCE, from data, and
 * never touches it again. There is no per-frame work here at all: the models
 * are placed on load and left alone.
 *
 * ── What this costs ─────────────────────────────────────────────────────────
 *
 * Five weapons at 12–15 MB is 65 MB of glb, fetched in the background when the
 * dev room mounts. That is a real number and it is worth paying HERE and
 * nowhere else: the dev room is a measuring instrument that ships with no
 * build, and the fetch doubles as a warm cache — every model the racks pull
 * down is one the viewmodel does not stall on later (`loadModel` shares one
 * promise per asset). A raid map has no racks and pays none of it.
 *
 * The plinths appear immediately and each weapon pops in when its own file
 * arrives, so nothing blocks a frame.
 */

import { RAMP, mapById, weaponByKey } from "@steel/shared";
import { useEffect, useState } from "react";
import type { Object3D } from "three";
import { Color } from "three";
import { fitModel } from "./fitModel.ts";
import { loadModel } from "./Viewmodel.tsx";

/** How the weapon sits above its plinth, metres. Shoulder height, roughly. */
const DISPLAY_HEIGHT = 1.15;
/** How long a displayed weapon is drawn, metres. Its true length, not the
 *  viewmodel's — a rack shows you the object, so it shows it at scale. */
const DISPLAY_LENGTH = 1;
const PLINTH_HEIGHT = 0.95;
const PLINTH_HALF = 0.22;

export function WeaponRacks({ mapId }: { mapId: number }) {
  const racks = mapById(mapId).weaponRacks ?? [];
  if (racks.length === 0) return null;
  return (
    <group>
      {racks.map((r, i) => (
        <Rack key={`${r.weapon}-${i}`} x={r.x} y={r.y} z={r.z} yaw={r.yaw} weapon={r.weapon} />
      ))}
    </group>
  );
}

function Rack({
  x,
  y,
  z,
  yaw,
  weapon,
}: {
  x: number;
  y: number;
  z: number;
  yaw: number;
  weapon: string;
}) {
  const [model, setModel] = useState<Object3D | null>(null);
  const cfg = weaponByKey(weapon);

  const asset = cfg.assets.viewmodel;

  useEffect(() => {
    if (asset === undefined) return;
    let cancelled = false;
    loadModel(asset)
      .then((scene) => {
        if (cancelled) return;
        const clone = scene.clone(true);
        // Laid along the rack's facing rather than in the viewmodel's pose:
        // this is the object on a stand, not the object in your hands. Rolled
        // a little so the sight faces up and the thing reads as a gun rather
        // than as a silhouette.
        clone.rotation.set(0, Math.PI / 2, 0);
        fitModel(clone, DISPLAY_LENGTH);
        setModel(clone);
      })
      .catch((err: unknown) => {
        // The plinth stays. A rack you cannot see the weapon on still works,
        // and the prompt names it.
        console.warn(`[racks] ${weapon}: ${String(err)}`);
      });
    return () => {
      cancelled = true;
    };
  }, [asset, weapon]);

  return (
    <group position={[x, y, z]} rotation={[0, yaw, 0]}>
      {/* The plinth. Luminance only — art-direction §4 spends colour in five
          places and a weapon stand is not one of them, so what separates it
          from the floor is its silhouette and a step up the ramp. */}
      <mesh position={[0, PLINTH_HEIGHT / 2, 0]}>
        <boxGeometry args={[PLINTH_HALF * 2, PLINTH_HEIGHT, PLINTH_HALF * 2]} />
        <meshStandardMaterial color={RAMP.gunmetal} roughness={0.8} metalness={0.15} />
      </mesh>
      {/* A lip at the top, so the weapon reads as resting ON something rather
          than floating above a post. */}
      <mesh position={[0, PLINTH_HEIGHT + 0.03, 0]}>
        <boxGeometry args={[PLINTH_HALF * 2.4, 0.06, PLINTH_HALF * 2.4]} />
        <meshStandardMaterial
          color={RAMP.steel}
          emissive={new Color(RAMP.slate)}
          roughness={0.5}
          metalness={0.3}
        />
      </mesh>
      {model !== null && <primitive object={model} position={[0, DISPLAY_HEIGHT, 0]} />}
    </group>
  );
}
