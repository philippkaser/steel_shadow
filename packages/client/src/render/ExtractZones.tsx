/**
 * The extraction pads.
 *
 * ── Built from the MAP, like the racks ──────────────────────────────────────
 *
 * Where a zone IS never changes, so both sides have it the moment `S_WELCOME`
 * names the map — see `MapExtractZone` for the argument, and `MapWeaponRack`
 * for the same argument made first. What DOES change is which are open and
 * whether anybody is standing on one, and both of those are one number each,
 * arriving at 1 Hz and on an event respectively.
 *
 * So the scene graph is built once and a single `useFrame` mutates opacity and
 * scale from `gameState`. No React state, no per-frame allocation, four meshes
 * per zone and five zones on the biggest map.
 *
 * ── Why there is no colour here ─────────────────────────────────────────────
 *
 * A door is not one of art-direction's five places colour is allowed to be, and
 * "but it is important" is exactly the argument that turns five colours into
 * seven. What a pad has instead is luminance and MOTION: a closed one is barely
 * a scuff on the floor, an open one is a lit ring, and one somebody is
 * channelling on pulses hard enough to see from the far side of the atrium.
 * Motion is free under a monochrome grade and survives the dither, which is
 * more than can be said for a third grey.
 */

import { RAMP, zonesOf, mapById } from "@steel/shared";
import { useFrame } from "@react-three/fiber";
import { useMemo, useRef } from "react";
import type { Mesh } from "three";
import { gameState } from "../game/state.ts";

/** How far the marker column reaches up from the pad, metres. */
const COLUMN_HEIGHT = 3.2;

export function ExtractZones({ mapId }: { mapId: number }) {
  const zones = useMemo(() => (mapId === 0 ? [] : zonesOf(mapById(mapId))), [mapId]);
  const pads = useRef<(Mesh | null)[]>([]);
  const rings = useRef<(Mesh | null)[]>([]);
  const columns = useRef<(Mesh | null)[]>([]);

  useFrame(() => {
    const raid = gameState.raid;
    const active = gameState.effects.zoneActive;
    const now = performance.now() / 1000;
    for (let i = 0; i < zones.length; i++) {
      const zone = zones[i]!;
      const open = (raid.openZones & (1 << zone.id)) !== 0;
      const busy = active.has(zone.id);

      // Three states, three brightnesses. A closed pad is still DRAWN — knowing
      // where the doors are is half of planning a raid, and the fourth one is
      // supposed to be a place you have already walked past and considered.
      const base = busy ? 0.95 : open ? 0.5 : 0.12;
      // The pulse is on the CHANNEL's clock, not a free-running sine: eight
      // seconds, eight beats, so a pad you can see across the atrium is also a
      // pad you can count.
      const pulse = busy ? 0.72 + 0.28 * Math.abs(Math.sin(now * Math.PI)) : 1;

      const pad = pads.current[i];
      if (pad !== null && pad !== undefined) {
        setOpacity(pad, base * 0.55);
      }
      const ring = rings.current[i];
      if (ring !== null && ring !== undefined) {
        setOpacity(ring, base * pulse);
      }
      const column = columns.current[i];
      if (column !== null && column !== undefined) {
        // The column only exists while the pad is open. A beacon over a door
        // nobody can use is a beacon that has taught the player to ignore
        // beacons.
        column.visible = open;
        if (open) setOpacity(column, 0.10 * pulse * (busy ? 2.6 : 1));
      }
    }
  });

  if (zones.length === 0) return null;

  return (
    <group>
      {zones.map((zone, i) => (
        <group key={zone.id} position={[zone.x, zone.y, zone.z]}>
          {/* The pad itself: a floor plate, one step off the ramp's floor. */}
          <mesh
            ref={(node) => {
              pads.current[i] = node;
            }}
            position={[0, 0.02, 0]}
            rotation={[-Math.PI / 2, 0, 0]}
          >
            <planeGeometry args={[zone.halfX * 2, zone.halfZ * 2]} />
            <meshBasicMaterial color={RAMP.bone} transparent opacity={0.06} depthWrite={false} />
          </mesh>
          {/* A border, so the EDGE of the zone is legible — which matters, because
              stepping over it is what resets the channel. */}
          <mesh
            ref={(node) => {
              rings.current[i] = node;
            }}
            position={[0, 0.05, 0]}
            rotation={[-Math.PI / 2, 0, 0]}
          >
            <ringGeometry args={[Math.min(zone.halfX, zone.halfZ) - 0.22, Math.min(zone.halfX, zone.halfZ), 4, 1]} />
            <meshBasicMaterial color={RAMP.flare} transparent opacity={0.5} depthWrite={false} />
          </mesh>
          {/* A soft column, so an open door is findable from another floor. */}
          <mesh
            ref={(node) => {
              columns.current[i] = node;
            }}
            position={[0, COLUMN_HEIGHT / 2, 0]}
          >
            <cylinderGeometry
              args={[Math.min(zone.halfX, zone.halfZ) * 0.8, Math.min(zone.halfX, zone.halfZ), COLUMN_HEIGHT, 12, 1, true]}
            />
            <meshBasicMaterial
              color={RAMP.bone}
              transparent
              opacity={0.1}
              depthWrite={false}
              side={2}
            />
          </mesh>
        </group>
      ))}
    </group>
  );
}

/** Materials are per-mesh here (no instancing), so this is a direct write. */
function setOpacity(mesh: Mesh, value: number): void {
  const m = mesh.material as { opacity: number };
  if (m.opacity !== value) m.opacity = value;
}
