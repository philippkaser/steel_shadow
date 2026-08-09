import { Canvas } from "@react-three/fiber";
import { ALL_MAPS, WELCOME_FLAG } from "@steel/shared";
import { useEffect, useRef, useState } from "react";
import { feel } from "../feel/config.ts";
import { GameClient } from "../game/loop.ts";
import { gameState } from "../game/state.ts";
import { raidHttpOrigin, resolveRaidUrl } from "../net/raidUrl.ts";
import { Scene } from "../render/Scene.tsx";
import { DevPanel } from "./DevPanel.tsx";
import { FeelLab } from "./FeelLab.tsx";
import { CombatHud } from "./hud/CombatHud.tsx";
import { DeathScreen } from "./hud/DeathScreen.tsx";
import { LookHud } from "./hud/LookHud.tsx";
import { NetHud } from "./hud/NetHud.tsx";
import { LookLab } from "./LookLab.tsx";

/**
 * Dev is two processes on two ports; a built bundle is one process on one port
 * and therefore same-origin. `net/raidUrl.ts` carries the reasoning and the
 * tests. `process.env.NODE_ENV` is inlined by the bundler, so this is a
 * compile-time branch and not a runtime guess.
 */
const RAID_URL = resolveRaidUrl(location, process.env.NODE_ENV !== "production");

/** Dev-only outgoing input loss, so packet loss is a routine case, not a surprise. */
const INPUT_LOSS = Number(new URLSearchParams(location.search).get("loss") ?? "0.02");

/**
 * `?lab=1` opens the feel lab. See ui/FeelLab.tsx.
 *
 * Deliberately NOT driven by the server the way the dev panel is: the lab's
 * view half — camera kick, viewmodel, shake, tracers — is client-only and
 * works against any server at all, so hiding it where the authoritative half
 * is unavailable would hide something that works. The lab probes for the
 * endpoint itself and says which mode it is in.
 */
const FEEL_LAB = new URLSearchParams(location.search).get("lab") === "1";

/**
 * `?dev=` forces the dev panel on or off.
 *
 * Normally it is neither: the server says in `S_WELCOME` whether it accepts
 * `C_DEV`, and the panel appears if and only if it will do anything. A query
 * parameter was the client GUESSING — `?dev=1` against a production server
 * produced a panel whose every button was silently dropped. The override
 * remains so a dev server can be made to look like a plain one without
 * restarting it, which is how you check the real HUD.
 */
const DEV_OVERRIDE = ((v) => (v === null ? undefined : v === "1"))(
  new URLSearchParams(location.search).get("dev"),
);

/**
 * `?hud=0` — draw the world and nothing else.
 *
 * The HUD is DOM on glass in front of the frame (art-direction §9), which means
 * a screenshot of the page is a picture of the world AND the interface. That is
 * fine to look at and useless to measure: `tools/measure-frame.mjs` checks the
 * colour budget against what the world renders, and the HUD's own ink would
 * count toward it. Element screenshots do not help — an overlay above the
 * canvas is still composited into them.
 *
 * The click-to-capture layer stays, because pointer lock is what makes firing
 * possible and the measurement needs a frame with the gun going off. It just
 * goes transparent and loses its text.
 */
const SHOW_HUD = new URLSearchParams(location.search).get("hud") !== "0";

/**
 * `?look=1` — the post stack's own readout.
 *
 * art-direction §5 asks for the colour-budget coverage to be on the perf HUD,
 * and CLAUDE.md asks for the perf HUD to be checked after any rendering change.
 * It is opt-in rather than always-on for one reason: the budget METER stalls
 * the pipeline to read the frame back, so a readout that were always visible
 * would invite leaving the meter on, and the meter is not free. The panel is
 * shown by `?look=1` and follows the dev panel otherwise — a dev server is
 * already a server where you are looking at numbers.
 */
const LOOK_HUD_OVERRIDE = ((v) => (v === null ? undefined : v === "1"))(
  new URLSearchParams(location.search).get("look"),
);

/** The raid server's HTTP origin, for /health and the feel-lab endpoint. */
const RAID_HTTP = raidHttpOrigin(RAID_URL);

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
  // The real id arrives in S_WELCOME; this is only what the scene graph is built
  // from for the frames before the handshake lands. `onMapChange` fires on the
  // first welcome regardless, because `gameState.mapId` starts at 0.
  const [mapId, setMapId] = useState(ALL_MAPS[0]!.id);
  // Held in state as well as a ref so the dev panel gets one render after the
  // client exists. Nothing per-frame reads either of these.
  const [client, setClient] = useState<GameClient | null>(null);
  // What the server said it will honour. Zero until the handshake lands, so
  // the dev panel is never on screen against a server that would ignore it.
  const [serverFlags, setServerFlags] = useState(0);
  const clientRef = useRef<GameClient | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  const serverHonoursDev = (serverFlags & WELCOME_FLAG.Dev) !== 0;
  const showDev = DEV_OVERRIDE ?? serverHonoursDev;

  useEffect(() => {
    const client = new GameClient(
      {
        url: RAID_URL,
        name: randomName(),
        inputLossRate: INPUT_LOSS,
        onStatus: setStatus,
        onMapChange: setMapId,
        onCapabilities: setServerFlags,
      },
      () => rootRef.current?.querySelector("canvas") ?? null,
    );
    clientRef.current = client;
    setClient(client);
    client.start();

    // `?debug=1` exposes the live game state so smoothness can be measured from
    // outside the page (see the browser check in the README). Off by default so
    // nothing ships a global handle to the sim.
    if (new URLSearchParams(location.search).get("debug") === "1") {
      const w = window as unknown as { __steel?: unknown; __steelFeel?: unknown };
      w.__steel = gameState;
      // The feel store too. `__steelPost` already exposes the look config for
      // the frame check; this is the same argument for the effect layer, and it
      // is what makes an automated capture able to say "render the decal at 40
      // cm so a human can see whether the texture is right" without a rebuild.
      w.__steelFeel = feel;
    }

    const onLockChange = () => setLocked(document.pointerLockElement !== null);
    document.addEventListener("pointerlockchange", onLockChange);
    return () => {
      document.removeEventListener("pointerlockchange", onLockChange);
      client.stop();
      clientRef.current = null;
      setClient(null);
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
        <Scene mapId={mapId} />
      </Canvas>

      {SHOW_HUD && <NetHud />}
      {SHOW_HUD && <CombatHud />}
      {SHOW_HUD && <DeathScreen />}
      {SHOW_HUD && (LOOK_HUD_OVERRIDE ?? showDev) && <LookHud />}
      {SHOW_HUD && FEEL_LAB && <FeelLab raidHttpUrl={RAID_HTTP} />}
      {/* The look lab shares the feel lab's leva panel — leva merges
          `useControls` across components into one store, and the gun and the
          frame get judged in the same sitting. */}
      {SHOW_HUD && FEEL_LAB && <LookLab />}
      {showDev && (
        <DevPanel
          client={client}
          mapId={mapId}
          honoured={serverHonoursDev}
          hidden={!SHOW_HUD}
        />
      )}

      {!locked && (
        <div
          onClick={() => clientRef.current?.requestPointerLock()}
          style={{
            position: "absolute",
            inset: 0,
            display: "grid",
            placeContent: "center",
            textAlign: "center",
            background: SHOW_HUD ? "rgba(10,10,11,0.82)" : "transparent",
            cursor: "pointer",
            letterSpacing: "0.08em",
          }}
        >
          {!SHOW_HUD ? null : <>
          <div style={{ fontSize: 22, marginBottom: 10 }}>STEEL SHADOW — M1</div>
          <div style={{ color: "#6f6f74", fontSize: 12, lineHeight: 2 }}>
            click to capture mouse
            <br />
            WASD move · SPACE jump · CTRL crouch · SHIFT sprint
            <br />
            LMB fire · RMB aim · R reload · ESC release
            <br />
            <span style={{ color: "#8d8d88" }}>{status}</span>
            {FEEL_LAB && <span style={{ color: "#8d8d88" }}> · feel lab</span>}
            {showDev && <span style={{ color: "#8d8d88" }}> · dev</span>}
          </div>
          </>}
        </div>
      )}
    </div>
  );
}
