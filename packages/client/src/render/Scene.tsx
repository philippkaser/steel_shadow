/**
 * The scene graph, built ONCE.
 *
 * Nothing in here re-renders per frame. Geometry is created from the shared map
 * definition on mount; every per-frame change happens in `useGameFrame`, which
 * mutates Object3D refs directly. If you find yourself adding `useState` to
 * this file, the thing you want is a ref and a line in `useGameFrame`.
 *
 * No art in M0 — that is the point of M0. Flat materials, a grid, capsules.
 */

import { GREYBOX_M0, MOVE } from "@steel/shared";
import { useMemo, useRef } from "react";
import type { InstancedMesh } from "three";
import { Color } from "three";
import { MAX_PROPS, MAX_REMOTES, PROP_HALF, useGameFrame } from "./useGameFrame.ts";

function GreyboxRoom() {
  // Built once, from the same box list the sim collides against — so what you
  // see and what you hit can never drift apart.
  const boxes = useMemo(() => {
    return GREYBOX_M0.boxes.map((b, i) => ({
      key: i,
      position: [
        (b.minX + b.maxX) / 2,
        (b.minY + b.maxY) / 2,
        (b.minZ + b.maxZ) / 2,
      ] as [number, number, number],
      scale: [b.maxX - b.minX, b.maxY - b.minY, b.maxZ - b.minZ] as [number, number, number],
    }));
  }, []);

  return (
    <group>
      {boxes.map((b) => (
        <mesh key={b.key} position={b.position} scale={b.scale}>
          <boxGeometry args={[1, 1, 1]} />
          <meshStandardMaterial color="#6e6e73" roughness={0.92} metalness={0.04} />
        </mesh>
      ))}
      {boxes.map((b) => (
        <mesh key={`w${b.key}`} position={b.position} scale={b.scale}>
          <boxGeometry args={[1, 1, 1]} />
          <meshBasicMaterial color="#101012" wireframe />
        </mesh>
      ))}
    </group>
  );
}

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
  useGameFrame(capsules, facings, props);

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
    </group>
  );
}

export function Scene() {
  return (
    <>
      {/* Lighting is placeholder and deliberately flat. The real look — GTAO,
          the colour-pop composite, the grade — is M2, and the palette in
          docs/art-direction.md is measured, not eyeballed. This is only enough
          to read shape and depth while watching netcode. */}
      <color attach="background" args={[new Color("#0d0d0f")]} />
      <fog attach="fog" args={["#0d0d0f", 30, 95]} />
      <hemisphereLight args={["#c2c6cc", "#26262b", 1.6]} />
      <directionalLight position={[12, 18, 8]} intensity={1.9} color="#e8e4dc" />
      <directionalLight position={[-14, 6, -10]} intensity={0.7} color="#9fb4c4" />
      <GreyboxRoom />
      <RemotesAndProps />
    </>
  );
}
