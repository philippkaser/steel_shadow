/**
 * Map geometry, as two instanced meshes.
 *
 * M0 drew one `<mesh>` per box plus one wireframe overlay per box. With the
 * greybox's 16 boxes that is 32 draw calls and nobody noticed; the dev room has
 * 60, which is 120 against a **200-call budget for the entire frame**. Instanced
 * it is 2, whatever the map does next.
 *
 * Built once per map, from the same box list the sim collides against — so what
 * you see and what you hit cannot drift apart. The `key` on this component is
 * the map id, so a map change remounts it rather than trying to mutate a scene
 * graph in place.
 */

import { useLayoutEffect, useMemo, useRef } from "react";
import type { InstancedMesh } from "three";
import { Matrix4, Quaternion, Vector3 } from "three";
import type { Aabb } from "@steel/shared";

const matrix = new Matrix4();
const position = new Vector3();
const scale = new Vector3();
const identity = new Quaternion();

export function Greybox({ boxes }: { boxes: readonly Aabb[] }) {
  const solid = useRef<InstancedMesh>(null);
  const wire = useRef<InstancedMesh>(null);

  // The transforms are pure geometry, so they are computed once and reused by
  // both meshes rather than recomputed per mesh.
  const transforms = useMemo(
    () =>
      boxes.map((b) => ({
        px: (b.minX + b.maxX) / 2,
        py: (b.minY + b.maxY) / 2,
        pz: (b.minZ + b.maxZ) / 2,
        sx: b.maxX - b.minX,
        sy: b.maxY - b.minY,
        sz: b.maxZ - b.minZ,
      })),
    [boxes],
  );

  // `useLayoutEffect`, not `useFrame`: the map does not move. Writing these
  // every frame would be the same mistake as putting map state in React —
  // wasted work in the hot path for something that changes never.
  useLayoutEffect(() => {
    for (const mesh of [solid.current, wire.current]) {
      if (mesh === null) continue;
      for (let i = 0; i < transforms.length; i++) {
        const t = transforms[i]!;
        matrix.compose(
          position.set(t.px, t.py, t.pz),
          identity,
          scale.set(t.sx, t.sy, t.sz),
        );
        mesh.setMatrixAt(i, matrix);
      }
      mesh.count = transforms.length;
      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingSphere();
    }
  }, [transforms]);

  return (
    <group>
      <instancedMesh ref={solid} args={[undefined, undefined, transforms.length]}>
        <boxGeometry args={[1, 1, 1]} />
        <meshStandardMaterial color="#6e6e73" roughness={0.92} metalness={0.04} />
      </instancedMesh>
      {/* Edges. Until M2's grade exists this is the only thing separating one
          grey surface from the next, and art-direction is explicit that
          void/pitch/slate are under 1.3:1 apart and identical after dither. */}
      <instancedMesh ref={wire} args={[undefined, undefined, transforms.length]}>
        <boxGeometry args={[1, 1, 1]} />
        <meshBasicMaterial color="#101012" wireframe />
      </instancedMesh>
    </group>
  );
}
