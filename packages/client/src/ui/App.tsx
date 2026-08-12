import { Canvas } from "@react-three/fiber";
import { ALL_MAPS, WELCOME_FLAG } from "@steel/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { feel } from "../feel/config.ts";
import { GameClient } from "../game/loop.ts";
import { gameState } from "../game/state.ts";
import { Scene } from "../render/Scene.tsx";
import { Console, pushDevReply } from "./Console.tsx";
import { FeelLab } from "./FeelLab.tsx";
import { CombatHud } from "./hud/CombatHud.tsx";
import { DeathScreen } from "./hud/DeathScreen.tsx";
import { RaidHud } from "./hud/RaidHud.tsx";
import { RaidResult } from "./hud/RaidResult.tsx";
import { LookHud } from "./hud/LookHud.tsx";
import { NetHud } from "./hud/NetHud.tsx";
import { LookLab } from "./LookLab.tsx";

const RAID_URL =
  new URLSearchParams(location.search).get("raid") ??
  `ws://${location.hostname}:8080/ws`;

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
  // Whether the console is taking input. Two things follow from it: the game's
  // input sampler is switched off (so a typed `w` does not also walk), and the
  // "click to capture" overlay stays away — releasing the pointer is what
  // OPENING the console does, so without that the two fight and the prompt is
  // unreachable.
  const [consoleOpen, setConsoleOpen] = useState(false);
  const onConsoleOpenChange = useCallback((open: boolean) => {
    setConsoleOpen(open);
    clientRef.current?.input.setEnabled(!open);
  }, []);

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
        onDevReply: pushDevReply,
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
      {SHOW_HUD && <RaidHud />}
      {SHOW_HUD && <RaidResult />}
      {SHOW_HUD && (LOOK_HUD_OVERRIDE ?? showDev) && <LookHud />}
      {SHOW_HUD && FEEL_LAB && <FeelLab raidHttpUrl={RAID_HTTP} />}
      {/* The look lab shares the feel lab's leva panel — leva merges
          `useControls` across components into one store, and the gun and the
          frame get judged in the same sitting. */}
      {SHOW_HUD && FEEL_LAB && <LookLab />}
      {/* The console replaces M1's dev panel. It draws a one-line hint when
          closed and nothing else, so a frame can be judged with it on screen —
          which the panel could not manage, because it was a column of buttons
          over the middle of the view and `?hud=0` took its controls away with
          it. It also takes no key bindings: the panel owned `1`–`9`, `M`, `N`,
          `G`, `P`, `0` and `.`, and the digits stopped being free the moment
          weapons had slots.

          NOT gated on `SHOW_HUD`, and that is the point. The console inherited
          the panel's exact bug for two milestones: `?hud=0` is the mode a frame
          is MEASURED in, so gating the console on it meant
          `tools/measure-frame.mjs` typed `tp range` into a page with no console
          on it and captured six copies of the spawn view instead of six
          stations — silently, because keystrokes that land nowhere raise
          nothing. What `?hud=0` takes away is the HINT. */}
      {showDev && (
        <Console
          client={client}
          mapId={mapId}
          honoured={serverHonoursDev}
          onOpenChange={onConsoleOpenChange}
          showHint={SHOW_HUD}
        />
      )}

      {!locked && !consoleOpen && (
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
            1/2 weapon · X or wheel swap · F take · Q health pack
            <br />
            <span style={{ color: "#8d8d88" }}>{status}</span>
            {FEEL_LAB && <span style={{ color: "#8d8d88" }}> · feel lab</span>}
            {showDev && <span style={{ color: "#8d8d88" }}> · dev (` for console)</span>}
          </div>
          </>}
        </div>
      )}
    </div>
  );
}
