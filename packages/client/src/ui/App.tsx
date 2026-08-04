import { Canvas } from "@react-three/fiber";
import { useEffect, useRef, useState } from "react";
import { GameClient } from "../game/loop.ts";
import { gameState } from "../game/state.ts";
import { Scene } from "../render/Scene.tsx";
import { FeelLab } from "./FeelLab.tsx";
import { CombatHud } from "./hud/CombatHud.tsx";
import { NetHud } from "./hud/NetHud.tsx";

const RAID_URL =
  new URLSearchParams(location.search).get("raid") ??
  `ws://${location.hostname}:8080/ws`;

/** Dev-only outgoing input loss, so packet loss is a routine case, not a surprise. */
const INPUT_LOSS = Number(new URLSearchParams(location.search).get("loss") ?? "0.02");

/** `?lab=1` opens the feel lab. See ui/FeelLab.tsx. */
const FEEL_LAB = new URLSearchParams(location.search).get("lab") === "1";

/** The raid server's HTTP origin, for /health and the feel-lab endpoint. */
const RAID_HTTP = RAID_URL.replace(/^ws/, "http").replace(/\/ws$/, "");

function randomName(): string {
  const saved = localStorage.getItem("steel.name");
  if (saved !== null) return saved;
  const name = `op-${Math.floor(Math.random() * 9000 + 1000)}`;
  localStorage.setItem("steel.name", name);
  return name;
}

export function App() {
  // React state here is fine: connection status changes a handful of times per
  // session. Nothing that changes per frame ever touches this.
  const [status, setStatus] = useState("connecting");
  const [locked, setLocked] = useState(false);
  const clientRef = useRef<GameClient | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const client = new GameClient(
      {
        url: RAID_URL,
        name: randomName(),
        inputLossRate: INPUT_LOSS,
        onStatus: setStatus,
      },
      () => rootRef.current?.querySelector("canvas") ?? null,
    );
    clientRef.current = client;
    client.start();

    // `?debug=1` exposes the live game state so smoothness can be measured from
    // outside the page (see the browser check in the README). Off by default so
    // nothing ships a global handle to the sim.
    if (new URLSearchParams(location.search).get("debug") === "1") {
      (window as unknown as { __steel?: unknown }).__steel = gameState;
    }

    const onLockChange = () => setLocked(document.pointerLockElement !== null);
    document.addEventListener("pointerlockchange", onLockChange);
    return () => {
      document.removeEventListener("pointerlockchange", onLockChange);
      client.stop();
      clientRef.current = null;
    };
  }, []);

  return (
    <div ref={rootRef} style={{ position: "relative", width: "100%", height: "100%" }}>
      <Canvas
        // No TAA, no antialias: this is pixel art's frame budget, and the
        // dithered low-res composite arrives in M2.
        gl={{ antialias: false, powerPreference: "high-performance" }}
        // FOV is driven per frame by the ADS lerp in useGameFrame; this is only
        // the value the camera is constructed with.
        camera={{ fov: 90, near: 0.05, far: 200 }}
        dpr={1}
      >
        <Scene />
      </Canvas>

      <NetHud />
      <CombatHud />
      {FEEL_LAB && <FeelLab raidHttpUrl={RAID_HTTP} />}

      {!locked && (
        <div
          onClick={() => clientRef.current?.requestPointerLock()}
          style={{
            position: "absolute",
            inset: 0,
            display: "grid",
            placeContent: "center",
            textAlign: "center",
            background: "rgba(10,10,11,0.82)",
            cursor: "pointer",
            letterSpacing: "0.08em",
          }}
        >
          <div style={{ fontSize: 22, marginBottom: 10 }}>STEEL SHADOW — M1</div>
          <div style={{ color: "#6f6f74", fontSize: 12, lineHeight: 2 }}>
            click to capture mouse
            <br />
            WASD move · SPACE jump · CTRL crouch · SHIFT sprint · E shove
            <br />
            LMB fire · RMB aim · R reload · ESC release
            <br />
            <span style={{ color: "#8d8d88" }}>{status}</span>
            {FEEL_LAB && <span style={{ color: "#8d8d88" }}> · feel lab</span>}
          </div>
        </div>
      )}
    </div>
  );
}
