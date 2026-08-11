/**
 * The feel lab.
 *
 * The brief: "The **feel lab** dev route with `leva` sliders for every
 * constant." CLAUDE.md: "Every gun-feel constant is a `leva`-exposed value in
 * the feel lab. **Never hardcode a feel number.**"
 *
 * Open with `?lab=1`. Every control here writes into `feel/config.ts`, which is
 * the store the recoil, shake and effect systems read — so a slider moves the
 * gun on the next frame, with no reload and no rebuild.
 *
 * ── Why the sim sliders POST to the server ───────────────────────────────────
 *
 * Rate of fire, cone and damage are AUTHORITATIVE. Changing them on the client
 * alone does not change the game; it changes what the client predicts, and the
 * server then disagrees on every shot. The lab would be measuring its own
 * desync rather than the weapon — and it would do it silently, which is worse
 * than not having the slider.
 *
 * So the sim group is disabled unless the raid server was started with
 * `STEEL_FEEL_LAB=1`, and when it is enabled every change is pushed to
 * `POST /dev/feel` before it is applied locally. The panel probes for the
 * endpoint on mount and says which mode it is in rather than leaving the user
 * to guess why a slider did nothing.
 *
 * This file is under `ui/` because it is the one place besides `render/` that
 * is allowed to import React — see the boundary check in tools/.
 */

import { button, folder, Leva, useControls } from "leva";
import type { Schema } from "leva/dist/declarations/src/types";
import { useEffect, useRef, useState } from "react";
import { exportFeelJson, feel, feelWeapon, resetFeel } from "../feel/config.ts";

export interface FeelLabProps {
  /** Base HTTP URL of the raid server, derived from the websocket URL. */
  raidHttpUrl: string;
}

type LabMode = "probing" | "sim-live" | "view-only" | "offline";

export function FeelLab({ raidHttpUrl }: FeelLabProps) {
  const [mode, setMode] = useState<LabMode>("probing");
  /**
   * The same value, in a ref.
   *
   * `useControls` evaluates its schema once and holds the closures it was given,
   * so a `render: () => mode === "sim-live"` reads whatever `mode` was at mount
   * — which is always "probing", and the sim folder never appears no matter what
   * the probe finds. The ref is read at render time and is therefore current.
   */
  const modeRef = useRef<LabMode>("probing");

  useEffect(() => {
    let cancelled = false;
    // A POST with an empty patch is a no-op override, so probing costs nothing
    // and tells us whether the endpoint exists in one round trip.
    fetch(`${raidHttpUrl}/dev/feel`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    })
      .then((r) => {
        if (cancelled) return;
        const next: LabMode = r.ok ? "sim-live" : "view-only";
        modeRef.current = next;
        setMode(next);
        feel.simEditable = r.ok;
      })
      .catch(() => {
        if (cancelled) return;
        modeRef.current = "offline";
        setMode("offline");
      });
    return () => {
      cancelled = true;
    };
  }, [raidHttpUrl]);

  /**
   * Push a sim change to the server, NAMING the weapon it belongs to.
   *
   * The key used to be hardcoded on the server ("vk9"), which was correct while
   * there was one weapon and is a silent desync generator now that the store
   * follows whatever is in the player's hands: dragging the SMG's rate of fire
   * would have changed the SMG on the client and the sidearm on the server, and
   * the lab would have measured the difference and called it recoil.
   *
   * `feelWeapon()` is the store's own answer to "which gun are these numbers",
   * so there is exactly one place that decides it.
   */
  const pushSim = (patch: Record<string, number>): void => {
    if (modeRef.current !== "sim-live") return;
    void fetch(`${raidHttpUrl}/dev/feel`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...patch, weapon: feelWeapon().key }),
    });
  };

  useControls({
    "camera kick": folder(
      {
        camKickPitch: slider(feel.view.camKickPitch, 0, 6, 0.01, (v) => {
          feel.view.camKickPitch = v;
        }),
        camKickYaw: slider(feel.view.camKickYaw, 0, 3, 0.01, (v) => {
          feel.view.camKickYaw = v;
        }),
        // The brief's "returns to ~70% of origin", made into a number.
        camReturnFrac: slider(feel.view.camReturnFrac, 0, 1, 0.01, (v) => {
          feel.view.camReturnFrac = v;
        }),
        camRisePerSec: slider(feel.view.camRisePerSec, 1, 200, 1, (v) => {
          feel.view.camRisePerSec = v;
        }),
        camReturnPerSec: slider(feel.view.camReturnPerSec, 0.5, 60, 0.5, (v) => {
          feel.view.camReturnPerSec = v;
        }),
        camRecentrePerSec: slider(feel.view.camRecentrePerSec, 1, 200, 1, (v) => {
          feel.view.camRecentrePerSec = v;
        }),
      },
      { collapsed: false },
    ),

    /**
     * Where the model sits and which way it faces.
     *
     * Separate from the kick because these are the numbers you dial in ONCE
     * when an asset lands, and the kick numbers are the ones you argue about
     * forever. `vmModelLengthMetres` scales the glb by measuring it rather than
     * by a raw multiplier — a pistol is about 22 cm and that is checkable.
     */
    "viewmodel pose": folder(
      {
        vmRestX: slider(feel.view.vmRestX, -0.5, 0.5, 0.005, (v) => {
          feel.view.vmRestX = v;
        }),
        vmRestY: slider(feel.view.vmRestY, -0.5, 0.5, 0.005, (v) => {
          feel.view.vmRestY = v;
        }),
        vmRestZ: slider(feel.view.vmRestZ, -1, 0, 0.005, (v) => {
          feel.view.vmRestZ = v;
        }),
        vmModelLengthMetres: slider(feel.view.vmModelLengthMetres, 0.05, 1.2, 0.005, (v) => {
          feel.view.vmModelLengthMetres = v;
        }),
        vmModelYawDeg: slider(feel.view.vmModelYawDeg, -180, 180, 1, (v) => {
          feel.view.vmModelYawDeg = v;
        }),
        vmModelPitchDeg: slider(feel.view.vmModelPitchDeg, -180, 180, 1, (v) => {
          feel.view.vmModelPitchDeg = v;
        }),
        vmModelRollDeg: slider(feel.view.vmModelRollDeg, -180, 180, 1, (v) => {
          feel.view.vmModelRollDeg = v;
        }),
      },
      { collapsed: true },
    ),

    "reload / heal pose": folder(
      {
        reloadDipMetres: slider(feel.view.reloadDipMetres, 0, 0.6, 0.005, (v) => {
          feel.view.reloadDipMetres = v;
        }),
        reloadPullMetres: slider(feel.view.reloadPullMetres, 0, 0.4, 0.005, (v) => {
          feel.view.reloadPullMetres = v;
        }),
        reloadRollDeg: slider(feel.view.reloadRollDeg, 0, 120, 1, (v) => {
          feel.view.reloadRollDeg = v;
        }),
        reloadPitchDeg: slider(feel.view.reloadPitchDeg, 0, 120, 1, (v) => {
          feel.view.reloadPitchDeg = v;
        }),
        reloadDownFrac: slider(feel.view.reloadDownFrac, 0.02, 0.6, 0.01, (v) => {
          feel.view.reloadDownFrac = v;
        }),
        reloadHoldFrac: slider(feel.view.reloadHoldFrac, 0, 0.8, 0.01, (v) => {
          feel.view.reloadHoldFrac = v;
        }),
        healDipMetres: slider(feel.view.healDipMetres, 0, 0.8, 0.005, (v) => {
          feel.view.healDipMetres = v;
        }),
        healRollDeg: slider(feel.view.healRollDeg, 0, 120, 1, (v) => {
          feel.view.healRollDeg = v;
        }),
        healSettleFrac: slider(feel.view.healSettleFrac, 0.02, 0.49, 0.01, (v) => {
          feel.view.healSettleFrac = v;
        }),
      },
      { collapsed: true },
    ),

    /**
     * What the weapon does while you move. A third system alongside the two
     * kick springs — see feel/locomotion.ts on why the phase is a DISTANCE.
     */
    locomotion: folder(
      {
        bobCycleMetres: slider(feel.view.bobCycleMetres, 0.4, 4, 0.05, (v) => {
          feel.view.bobCycleMetres = v;
        }),
        bobSideMetres: slider(feel.view.bobSideMetres, 0, 0.12, 0.001, (v) => {
          feel.view.bobSideMetres = v;
        }),
        bobUpMetres: slider(feel.view.bobUpMetres, 0, 0.12, 0.001, (v) => {
          feel.view.bobUpMetres = v;
        }),
        bobSprintMult: slider(feel.view.bobSprintMult, 0, 4, 0.05, (v) => {
          feel.view.bobSprintMult = v;
        }),
        bobCrouchMult: slider(feel.view.bobCrouchMult, 0, 2, 0.05, (v) => {
          feel.view.bobCrouchMult = v;
        }),
        bobAdsMult: slider(feel.view.bobAdsMult, 0, 1, 0.01, (v) => {
          feel.view.bobAdsMult = v;
        }),
        /* How fast the four multipliers above — plus speed and being airborne —
           take effect. Drag it to the bottom of its range and every one of them
           becomes the step function it used to be, which is the fastest way to
           see what this number buys. */
        strideBlendPerSec: slider(feel.view.strideBlendPerSec, 1, 40, 0.5, (v) => {
          feel.view.strideBlendPerSec = v;
        }),
        leanSideMetres: slider(feel.view.leanSideMetres, 0, 0.15, 0.001, (v) => {
          feel.view.leanSideMetres = v;
        }),
        leanRollDeg: slider(feel.view.leanRollDeg, 0, 20, 0.1, (v) => {
          feel.view.leanRollDeg = v;
        }),
        leanYawDeg: slider(feel.view.leanYawDeg, 0, 15, 0.1, (v) => {
          feel.view.leanYawDeg = v;
        }),
        leanForwardMetres: slider(feel.view.leanForwardMetres, 0, 0.15, 0.001, (v) => {
          feel.view.leanForwardMetres = v;
        }),
        leanApproachPerSec: slider(feel.view.leanApproachPerSec, 1, 30, 0.5, (v) => {
          feel.view.leanApproachPerSec = v;
        }),
        idleSideMetres: slider(feel.view.idleSideMetres, 0, 0.05, 0.0005, (v) => {
          feel.view.idleSideMetres = v;
        }),
        idleUpMetres: slider(feel.view.idleUpMetres, 0, 0.05, 0.0005, (v) => {
          feel.view.idleUpMetres = v;
        }),
        idleYawDeg: slider(feel.view.idleYawDeg, 0, 5, 0.05, (v) => {
          feel.view.idleYawDeg = v;
        }),
        idlePitchDeg: slider(feel.view.idlePitchDeg, 0, 5, 0.05, (v) => {
          feel.view.idlePitchDeg = v;
        }),
        idlePeriodSeconds: slider(feel.view.idlePeriodSeconds, 0.5, 12, 0.1, (v) => {
          feel.view.idlePeriodSeconds = v;
        }),
        idleFadePerSec: slider(feel.view.idleFadePerSec, 0.2, 12, 0.1, (v) => {
          feel.view.idleFadePerSec = v;
        }),
        idleAdsMult: slider(feel.view.idleAdsMult, 0, 1, 0.01, (v) => {
          feel.view.idleAdsMult = v;
        }),
        jumpKickMetres: slider(feel.view.jumpKickMetres, 0, 0.3, 0.005, (v) => {
          feel.view.jumpKickMetres = v;
        }),
        jumpKickPitchDeg: slider(feel.view.jumpKickPitchDeg, 0, 25, 0.5, (v) => {
          feel.view.jumpKickPitchDeg = v;
        }),
        jumpKickDecayPerSec: slider(feel.view.jumpKickDecayPerSec, 0.5, 20, 0.1, (v) => {
          feel.view.jumpKickDecayPerSec = v;
        }),
        airFloatMetres: slider(feel.view.airFloatMetres, 0, 0.25, 0.005, (v) => {
          feel.view.airFloatMetres = v;
        }),
        airFloatPitchDeg: slider(feel.view.airFloatPitchDeg, 0, 25, 0.5, (v) => {
          feel.view.airFloatPitchDeg = v;
        }),
        airFloatReferenceMps: slider(feel.view.airFloatReferenceMps, 1, 20, 0.5, (v) => {
          feel.view.airFloatReferenceMps = v;
        }),
        airFloatApproachPerSec: slider(feel.view.airFloatApproachPerSec, 1, 25, 0.5, (v) => {
          feel.view.airFloatApproachPerSec = v;
        }),
        landingReferenceMetres: slider(feel.view.landingReferenceMetres, 0.5, 10, 0.1, (v) => {
          feel.view.landingReferenceMetres = v;
        }),
        landingDipMetres: slider(feel.view.landingDipMetres, 0, 0.4, 0.005, (v) => {
          feel.view.landingDipMetres = v;
        }),
        landingPitchDeg: slider(feel.view.landingPitchDeg, 0, 30, 0.5, (v) => {
          feel.view.landingPitchDeg = v;
        }),
        landingDecayPerSec: slider(feel.view.landingDecayPerSec, 0.5, 12, 0.1, (v) => {
          feel.view.landingDecayPerSec = v;
        }),
        landingTrauma: slider(feel.view.landingTrauma, 0, 1.5, 0.01, (v) => {
          feel.view.landingTrauma = v;
        }),
        /* The ATTACK on both impacts — takeoff and landing. High is a hit, low
           is a swell. It is deliberately much faster than the decay rates above
           it: an impact should strike and then relax, and reversing that reads
           as the gun anticipating the floor. */
        impactAttackPerSec: slider(feel.view.impactAttackPerSec, 5, 120, 1, (v) => {
          feel.view.impactAttackPerSec = v;
        }),
        fovPunchDeg: slider(feel.view.fovPunchDeg, 0, 20, 0.1, (v) => {
          feel.view.fovPunchDeg = v;
        }),
        fovPunchReturnPerSec: slider(feel.view.fovPunchReturnPerSec, 1, 40, 0.5, (v) => {
          feel.view.fovPunchReturnPerSec = v;
        }),
      },
      { collapsed: true },
    ),

    "health legibility": folder(
      {
        lowHealthFrac: slider(feel.view.lowHealthFrac, 0.05, 1, 0.01, (v) => {
          feel.view.lowHealthFrac = v;
        }),
        criticalHealthFrac: slider(feel.view.criticalHealthFrac, 0.02, 0.6, 0.01, (v) => {
          feel.view.criticalHealthFrac = v;
        }),
        lowHealthPulseHz: slider(feel.view.lowHealthPulseHz, 0.1, 6, 0.1, (v) => {
          feel.view.lowHealthPulseHz = v;
        }),
        criticalHealthPulseHz: slider(feel.view.criticalHealthPulseHz, 0.1, 8, 0.1, (v) => {
          feel.view.criticalHealthPulseHz = v;
        }),
        lowHealthEdge: slider(feel.view.lowHealthEdge, 0, 1, 0.01, (v) => {
          feel.view.lowHealthEdge = v;
        }),
      },
      { collapsed: true },
    ),

    // Deliberately a separate folder from the camera. They are two independent
    // systems and putting them in one group is how they end up coupled.
    viewmodel: folder(
      {
        vmKickBack: slider(feel.view.vmKickBack, 0, 0.3, 0.001, (v) => {
          feel.view.vmKickBack = v;
        }),
        vmKickUp: slider(feel.view.vmKickUp, 0, 0.2, 0.001, (v) => {
          feel.view.vmKickUp = v;
        }),
        vmKickRotDeg: slider(feel.view.vmKickRotDeg, 0, 20, 0.1, (v) => {
          feel.view.vmKickRotDeg = v;
        }),
        vmRisePerSec: slider(feel.view.vmRisePerSec, 1, 300, 1, (v) => {
          feel.view.vmRisePerSec = v;
        }),
        vmReturnPerSec: slider(feel.view.vmReturnPerSec, 1, 60, 0.5, (v) => {
          feel.view.vmReturnPerSec = v;
        }),
        vmSwayPerRadPerSec: slider(feel.view.vmSwayPerRadPerSec, 0, 0.1, 0.001, (v) => {
          feel.view.vmSwayPerRadPerSec = v;
        }),
        vmSwayMax: slider(feel.view.vmSwayMax, 0, 0.2, 0.001, (v) => {
          feel.view.vmSwayMax = v;
        }),
      },
      { collapsed: true },
    ),

    "shake (trauma²)": folder(
      {
        traumaPerShot: slider(feel.view.traumaPerShot, 0, 1, 0.01, (v) => {
          feel.view.traumaPerShot = v;
        }),
        traumaPerHitTaken: slider(feel.view.traumaPerHitTaken, 0, 1, 0.01, (v) => {
          feel.view.traumaPerHitTaken = v;
        }),
        traumaDecayPerSec: slider(feel.view.traumaDecayPerSec, 0.1, 8, 0.05, (v) => {
          feel.view.traumaDecayPerSec = v;
        }),
        shakeMaxDeg: slider(feel.view.shakeMaxDeg, 0, 10, 0.05, (v) => {
          feel.view.shakeMaxDeg = v;
        }),
        shakeMaxOffset: slider(feel.view.shakeMaxOffset, 0, 0.2, 0.001, (v) => {
          feel.view.shakeMaxOffset = v;
        }),
        shakeFrequency: slider(feel.view.shakeFrequency, 1, 40, 0.5, (v) => {
          feel.view.shakeFrequency = v;
        }),
      },
      { collapsed: true },
    ),

    "muzzle / tracers": folder(
      {
        flashSeconds: slider(feel.view.flashSeconds, 0.01, 0.3, 0.005, (v) => {
          feel.view.flashSeconds = v;
        }),
        flashMetres: slider(feel.view.flashMetres, 0.1, 3, 0.05, (v) => {
          feel.view.flashMetres = v;
        }),
        /* Your own gun's flash, in metres. It sits at the WEAPON'S OWN muzzle
           now — `restZ − lengthMetres/2`, so 43 cm out on the VK-9 and 1.34 m
           on the ARC-90 — which means this is the number that decides how much
           of the screen a shot whites out, and therefore whether you can see
           what you just hit. See `render/localMuzzle.ts`. */
        flashLocalMetres: slider(feel.view.flashLocalMetres, 0.05, 1.5, 0.01, (v) => {
          feel.view.flashLocalMetres = v;
        }),
        // Accent-pixel budget: ≤3% of frame, hard-fail at 5%. Tracers are one
        // of the five places colour is allowed to exist, so this slider spends
        // a scarce resource — see docs/art-direction.md.
        tracerFraction: slider(feel.view.tracerFraction, 0, 1, 0.02, (v) => {
          feel.view.tracerFraction = v;
        }),
        tracerSpeed: slider(feel.view.tracerSpeed, 40, 900, 5, (v) => {
          feel.view.tracerSpeed = v;
        }),
        tracerLength: slider(feel.view.tracerLength, 0.5, 20, 0.1, (v) => {
          feel.view.tracerLength = v;
        }),
        tracerWidthMetres: slider(feel.view.tracerWidthMetres, 0.005, 0.3, 0.005, (v) => {
          feel.view.tracerWidthMetres = v;
        }),
      },
      { collapsed: true },
    ),

    /**
     * The ARC-90's discharge.
     *
     * These are the largest accent area the game can produce — a column the
     * whole depth of the map — so every one of them spends art-direction's 3%
     * budget directly. Turn the look HUD's meter on while moving them; that
     * meter is the only thing that can answer whether a value is affordable,
     * and the answer for the shipped set at 28 m is 0.26%.
     */
    "discharge beam": folder(
      {
        beamCoreMetres: slider(feel.view.beamCoreMetres, 0.05, 2, 0.05, (v) => {
          feel.view.beamCoreMetres = v;
        }),
        beamGlowMetres: slider(feel.view.beamGlowMetres, 0.1, 4, 0.05, (v) => {
          feel.view.beamGlowMetres = v;
        }),
        /* The width of the glow where the beam meets a surface. Without one the
           column reads as stopping rather than as arriving, and where it stops
           is the one place the player is looking. */
        beamContactMetres: slider(feel.view.beamContactMetres, 0.1, 4, 0.05, (v) => {
          feel.view.beamContactMetres = v;
        }),
        beamContactPulse: slider(feel.view.beamContactPulse, 0, 0.8, 0.01, (v) => {
          feel.view.beamContactPulse = v;
        }),
        beamContactHz: slider(feel.view.beamContactHz, 1, 30, 0.5, (v) => {
          feel.view.beamContactHz = v;
        }),
        /* The flare on the tick it catches. Three quarters of a second of
           wind-up all pays off in this one frame; a beam that simply appears at
           its steady width has thrown that away. */
        beamFlareSeconds: slider(feel.view.beamFlareSeconds, 0.02, 0.6, 0.01, (v) => {
          feel.view.beamFlareSeconds = v;
        }),
        beamFlareMult: slider(feel.view.beamFlareMult, 1, 6, 0.1, (v) => {
          feel.view.beamFlareMult = v;
        }),
        /* How much of that flare the COLUMN takes. Kept separate and kept low:
           the orbs are billboards and can be as big as they like, while the
           column is a quad in the world, and a 4.3 m wide quad 60 cm from the
           shooter's eye intersects the floor and shows its own silhouette. */
        beamFlareWidthMult: slider(feel.view.beamFlareWidthMult, 1, 4, 0.05, (v) => {
          feel.view.beamFlareWidthMult = v;
        }),
        /* How narrow the column goes when you look straight down it — which is
           where the shooter always is. At 1 the beam is a curtain across your
           own frame; near 0 it collapses into the emitter flare, which is what
           a beam pointed at you actually looks like. */
        beamAxialNarrow: slider(feel.view.beamAxialNarrow, 0.05, 1, 0.01, (v) => {
          feel.view.beamAxialNarrow = v;
        }),
        beamMuzzleMetres: slider(feel.view.beamMuzzleMetres, 0, 2.5, 0.02, (v) => {
          feel.view.beamMuzzleMetres = v;
        }),
        /* How far down the beam the column starts. At 0 the quad begins inside
           the gun and you can see the join; the emitter flare covers the gap. */
        beamStartMetres: slider(feel.view.beamStartMetres, 0, 1, 0.01, (v) => {
          feel.view.beamStartMetres = v;
        }),
        beamMuzzlePulse: slider(feel.view.beamMuzzlePulse, 0, 0.8, 0.01, (v) => {
          feel.view.beamMuzzlePulse = v;
        }),
        /* The arcs, per END of the beam per second. A live beam throws twice
           this many, plus a sparser set off an amp that is winding up. */
        beamArcHz: slider(feel.view.beamArcHz, 0, 80, 1, (v) => {
          feel.view.beamArcHz = v;
        }),
        beamArcSeconds: slider(feel.view.beamArcSeconds, 0.02, 0.4, 0.005, (v) => {
          feel.view.beamArcSeconds = v;
        }),
        beamArcMetres: slider(feel.view.beamArcMetres, 0.05, 2, 0.05, (v) => {
          feel.view.beamArcMetres = v;
        }),
        beamArcWidthMetres: slider(feel.view.beamArcWidthMetres, 0.01, 0.4, 0.005, (v) => {
          feel.view.beamArcWidthMetres = v;
        }),
        beamLightMult: slider(feel.view.beamLightMult, 0, 2, 0.05, (v) => {
          feel.view.beamLightMult = v;
        }),
        /* How long a beam survives without a fresh sample. Comfortably over one
           tick or it flickers, comfortably under the point where it visibly
           trails the amp dying. */
        beamHoldSeconds: slider(feel.view.beamHoldSeconds, 0.04, 0.5, 0.01, (v) => {
          feel.view.beamHoldSeconds = v;
        }),
        /* The wind-up. A core that is small and bright, a ring that CLOSES IN,
           and filaments running inward at a rate that climbs with the charge —
           see `chargeRingMetres` in feel/config.ts for why one growing blob
           could not read as an amp filling. */
        chargeMetres: slider(feel.view.chargeMetres, 0.02, 1.5, 0.01, (v) => {
          feel.view.chargeMetres = v;
        }),
        chargeRingMetres: slider(feel.view.chargeRingMetres, 0, 4, 0.05, (v) => {
          feel.view.chargeRingMetres = v;
        }),
        chargeRingWidth: slider(feel.view.chargeRingWidth, 0, 1, 0.01, (v) => {
          feel.view.chargeRingWidth = v;
        }),
        chargeSpinHz: slider(feel.view.chargeSpinHz, 0, 4, 0.05, (v) => {
          feel.view.chargeSpinHz = v;
        }),
        chargeArcPeak: slider(feel.view.chargeArcPeak, 0, 80, 1, (v) => {
          feel.view.chargeArcPeak = v;
        }),
        chargeFlicker: slider(feel.view.chargeFlicker, 0, 1, 0.01, (v) => {
          feel.view.chargeFlicker = v;
        }),
        chargeFlickerHz: slider(feel.view.chargeFlickerHz, 1, 40, 0.5, (v) => {
          feel.view.chargeFlickerHz = v;
        }),
        chargeFovDeg: slider(feel.view.chargeFovDeg, 0, 20, 0.5, (v) => {
          feel.view.chargeFovDeg = v;
        }),
        chargeTrauma: slider(feel.view.chargeTrauma, 0, 1, 0.01, (v) => {
          feel.view.chargeTrauma = v;
        }),
      },
      { collapsed: true },
    ),

    /**
     * What a round does when it ARRIVES.
     *
     * Four effects, and the material only changes their proportions — there is
     * no impact palette in art-direction because impacts are luminance, so
     * "this is metal" has to be carried entirely by behaviour. Concrete dusts
     * and barely sparks; metal sparks and barely dusts; flesh does neither and
     * sprays the one hue on the list. See `game/effects.ts`.
     */
    impacts: folder(
      {
        impactSeconds: slider(feel.view.impactSeconds, 0.2, 30, 0.1, (v) => {
          feel.view.impactSeconds = v;
        }),
        impactDecalMetres: slider(feel.view.impactDecalMetres, 0.02, 0.5, 0.005, (v) => {
          feel.view.impactDecalMetres = v;
        }),
        impactBurstSeconds: slider(feel.view.impactBurstSeconds, 0.01, 0.4, 0.005, (v) => {
          feel.view.impactBurstSeconds = v;
        }),
        impactBurstScale: slider(feel.view.impactBurstScale, 0.05, 2, 0.05, (v) => {
          feel.view.impactBurstScale = v;
        }),
        impactBurstMetalMult: slider(feel.view.impactBurstMetalMult, 0.2, 3, 0.05, (v) => {
          feel.view.impactBurstMetalMult = v;
        }),
        impactBurstFleshMult: slider(feel.view.impactBurstFleshMult, 0, 2, 0.05, (v) => {
          feel.view.impactBurstFleshMult = v;
        }),
        impactDebrisCount: slider(feel.view.impactDebrisCount, 0, 20, 1, (v) => {
          feel.view.impactDebrisCount = v;
        }),
        impactDebrisMetalMult: slider(feel.view.impactDebrisMetalMult, 0.2, 3, 0.05, (v) => {
          feel.view.impactDebrisMetalMult = v;
        }),
        impactDebrisSpeed: slider(feel.view.impactDebrisSpeed, 0.5, 25, 0.5, (v) => {
          feel.view.impactDebrisSpeed = v;
        }),
        /* 1 is the full hemisphere around the surface normal, 0 is straight
           back along it. Never beyond 1 — that throws material into the wall. */
        impactDebrisSpread: slider(feel.view.impactDebrisSpread, 0, 1, 0.02, (v) => {
          feel.view.impactDebrisSpread = v;
        }),
        impactDebrisGravity: slider(feel.view.impactDebrisGravity, 0, 60, 0.5, (v) => {
          feel.view.impactDebrisGravity = v;
        }),
        impactDebrisDragPerSec: slider(feel.view.impactDebrisDragPerSec, 0, 12, 0.1, (v) => {
          feel.view.impactDebrisDragPerSec = v;
        }),
        impactDebrisSeconds: slider(feel.view.impactDebrisSeconds, 0.05, 2, 0.05, (v) => {
          feel.view.impactDebrisSeconds = v;
        }),
        impactDebrisSize: slider(feel.view.impactDebrisSize, 0.005, 0.2, 0.005, (v) => {
          feel.view.impactDebrisSize = v;
        }),
        /* Seconds of travel to smear a piece over — the cheap motion blur.
           At 0 every spark is a dot; the streak is most of the speed read. */
        impactDebrisStretchSeconds: slider(
          feel.view.impactDebrisStretchSeconds,
          0,
          0.1,
          0.002,
          (v) => {
            feel.view.impactDebrisStretchSeconds = v;
          },
        ),
        impactDustSeconds: slider(feel.view.impactDustSeconds, 0.1, 4, 0.05, (v) => {
          feel.view.impactDustSeconds = v;
        }),
        impactDustScale: slider(feel.view.impactDustScale, 0.05, 1.5, 0.01, (v) => {
          feel.view.impactDustScale = v;
        }),
        impactDustGrowth: slider(feel.view.impactDustGrowth, 0, 8, 0.1, (v) => {
          feel.view.impactDustGrowth = v;
        }),
        impactDustOpacity: slider(feel.view.impactDustOpacity, 0, 1, 0.02, (v) => {
          feel.view.impactDustOpacity = v;
        }),
        impactDustMetalMult: slider(feel.view.impactDustMetalMult, 0, 2, 0.05, (v) => {
          feel.view.impactDustMetalMult = v;
        }),
        /* Blood is accent — one of the five. art-direction §4 measures it at
           1.13:1 against mid-grey, so these numbers control MOTION, which is
           the only channel it has. It is never the only signal for a hit. */
        bloodSprayCountMult: slider(feel.view.bloodSprayCountMult, 0, 4, 0.1, (v) => {
          feel.view.bloodSprayCountMult = v;
        }),
        bloodSpraySpeed: slider(feel.view.bloodSpraySpeed, 0.5, 15, 0.1, (v) => {
          feel.view.bloodSpraySpeed = v;
        }),
        bloodSpraySpread: slider(feel.view.bloodSpraySpread, 0, 1, 0.02, (v) => {
          feel.view.bloodSpraySpread = v;
        }),
        bloodSpraySeconds: slider(feel.view.bloodSpraySeconds, 0.05, 2, 0.05, (v) => {
          feel.view.bloodSpraySeconds = v;
        }),
        bloodSpraySize: slider(feel.view.bloodSpraySize, 0.005, 0.2, 0.005, (v) => {
          feel.view.bloodSpraySize = v;
        }),
        /* What a BURN does differently. Every one is a multiplier on a number
           the bullet impact already has, because material changes an impact's
           proportions and never its palette — a beam does not chip a surface,
           it cooks it, and the whole of that claim is here. */
        burnDecalMult: slider(feel.view.burnDecalMult, 0.5, 4, 0.05, (v) => {
          feel.view.burnDecalMult = v;
        }),
        burnBurstMult: slider(feel.view.burnBurstMult, 0, 2, 0.05, (v) => {
          feel.view.burnBurstMult = v;
        }),
        burnDebrisMult: slider(feel.view.burnDebrisMult, 0, 3, 0.05, (v) => {
          feel.view.burnDebrisMult = v;
        }),
        burnDebrisSpeedMult: slider(feel.view.burnDebrisSpeedMult, 0.1, 2, 0.05, (v) => {
          feel.view.burnDebrisSpeedMult = v;
        }),
        burnSmokeMult: slider(feel.view.burnSmokeMult, 0.5, 4, 0.05, (v) => {
          feel.view.burnSmokeMult = v;
        }),
        burnSmokeSecondsMult: slider(feel.view.burnSmokeSecondsMult, 0.5, 4, 0.05, (v) => {
          feel.view.burnSmokeSecondsMult = v;
        }),
      },
      { collapsed: true },
    ),

    /**
     * Explosions and smoke.
     *
     * Expressed PER METRE of blast radius wherever it makes sense, so a 2.8 m
     * seeker and a 7.5 m barrel are one effect at two sizes rather than two
     * effects that happen to resemble each other. `blastFrontSpeed` is the one
     * that carries that: the front takes radius ÷ speed to arrive, so a wider
     * blast takes longer without anyone writing the duration down twice.
     */
    "explosions / smoke": folder(
      {
        blastTrauma: slider(feel.view.blastTrauma, 0, 2, 0.05, (v) => {
          feel.view.blastTrauma = v;
        }),
        blastShakeReach: slider(feel.view.blastShakeReach, 0.5, 4, 0.1, (v) => {
          feel.view.blastShakeReach = v;
        }),
        blastFrontSpeed: slider(feel.view.blastFrontSpeed, 4, 120, 1, (v) => {
          feel.view.blastFrontSpeed = v;
        }),
        blastFrontWidth: slider(feel.view.blastFrontWidth, 0.05, 1, 0.01, (v) => {
          feel.view.blastFrontWidth = v;
        }),
        blastFrontOpacity: slider(feel.view.blastFrontOpacity, 0, 1, 0.01, (v) => {
          feel.view.blastFrontOpacity = v;
        }),
        blastFlashPerMetre: slider(feel.view.blastFlashPerMetre, 0.1, 3, 0.05, (v) => {
          feel.view.blastFlashPerMetre = v;
        }),
        blastCoreFrac: slider(feel.view.blastCoreFrac, 0.05, 1, 0.01, (v) => {
          feel.view.blastCoreFrac = v;
        }),
        blastCoreSecondsFrac: slider(feel.view.blastCoreSecondsFrac, 0.1, 1, 0.05, (v) => {
          feel.view.blastCoreSecondsFrac = v;
        }),
        blastDebrisPerMetre: slider(feel.view.blastDebrisPerMetre, 0, 30, 1, (v) => {
          feel.view.blastDebrisPerMetre = v;
        }),
        blastDebrisSpeed: slider(feel.view.blastDebrisSpeed, 1, 60, 1, (v) => {
          feel.view.blastDebrisSpeed = v;
        }),
        blastDebrisSeconds: slider(feel.view.blastDebrisSeconds, 0.1, 3, 0.05, (v) => {
          feel.view.blastDebrisSeconds = v;
        }),
        /* Sparks are the same pool as the shrapnel and a different population:
           more, faster, gone sooner. One population reads as gravel. */
        blastSparkPerMetre: slider(feel.view.blastSparkPerMetre, 0, 40, 1, (v) => {
          feel.view.blastSparkPerMetre = v;
        }),
        blastSparkSpeed: slider(feel.view.blastSparkSpeed, 1, 120, 1, (v) => {
          feel.view.blastSparkSpeed = v;
        }),
        blastSparkSeconds: slider(feel.view.blastSparkSeconds, 0.05, 2, 0.01, (v) => {
          feel.view.blastSparkSeconds = v;
        }),
        blastSmokePerMetre: slider(feel.view.blastSmokePerMetre, 0.1, 4, 0.05, (v) => {
          feel.view.blastSmokePerMetre = v;
        }),
        blastSmokeSeconds: slider(feel.view.blastSmokeSeconds, 0.2, 8, 0.1, (v) => {
          feel.view.blastSmokeSeconds = v;
        }),
        blastSmokePuffs: slider(feel.view.blastSmokePuffs, 1, 12, 1, (v) => {
          feel.view.blastSmokePuffs = v;
        }),
        blastSmokeRisePerMetre: slider(feel.view.blastSmokeRisePerMetre, 0, 2, 0.05, (v) => {
          feel.view.blastSmokeRisePerMetre = v;
        }),
        /* The smoke grenade. A cloud is drawn out of the DUST pool, so its
           density is an emission RATE times a puff LIFETIME rather than a
           count — which also means it thickens as it fills and thins as it
           dies without either phase being written down. */
        smokeSeconds: slider(feel.view.smokeSeconds, 2, 40, 0.5, (v) => {
          feel.view.smokeSeconds = v;
        }),
        smokePuffHz: slider(feel.view.smokePuffHz, 1, 80, 1, (v) => {
          feel.view.smokePuffHz = v;
        }),
        smokePuffSeconds: slider(feel.view.smokePuffSeconds, 0.2, 8, 0.1, (v) => {
          feel.view.smokePuffSeconds = v;
        }),
        smokePuffFrac: slider(feel.view.smokePuffFrac, 0.1, 2, 0.02, (v) => {
          feel.view.smokePuffFrac = v;
        }),
        smokeGrowSeconds: slider(feel.view.smokeGrowSeconds, 0.1, 4, 0.05, (v) => {
          feel.view.smokeGrowSeconds = v;
        }),
        smokeRiseMps: slider(feel.view.smokeRiseMps, 0, 1, 0.01, (v) => {
          feel.view.smokeRiseMps = v;
        }),
        /* A cloud you can see through is not smoke — see `Dust.smoke`. These
           two are what separate a smoke SCREEN from a grey tint. */
        smokePuffOpacity: slider(feel.view.smokePuffOpacity, 0.05, 1, 0.01, (v) => {
          feel.view.smokePuffOpacity = v;
        }),
        smokeFadeFrac: slider(feel.view.smokeFadeFrac, 0.05, 1, 0.01, (v) => {
          feel.view.smokeFadeFrac = v;
        }),
      },
      { collapsed: true },
    ),

    /**
     * The mine's tripwire and the swarm's seekers.
     *
     * Both are answers to the same problem: a 16 cm device that has to be
     * legible across a room at a 320×180 internal resolution. The wire is the
     * mine's silhouette and the trail is the seeker's, and neither weapon is
     * readable without them.
     */
    "throwable tells": folder(
      {
        wireWidthMetres: slider(feel.view.wireWidthMetres, 0.005, 0.3, 0.005, (v) => {
          feel.view.wireWidthMetres = v;
        }),
        wireOpacity: slider(feel.view.wireOpacity, 0, 1, 0.01, (v) => {
          feel.view.wireOpacity = v;
        }),
        wireEmitterMetres: slider(feel.view.wireEmitterMetres, 0.02, 1, 0.01, (v) => {
          feel.view.wireEmitterMetres = v;
        }),
        wireEndMetres: slider(feel.view.wireEndMetres, 0.02, 1, 0.01, (v) => {
          feel.view.wireEndMetres = v;
        }),
        wirePulse: slider(feel.view.wirePulse, 0, 1, 0.01, (v) => {
          feel.view.wirePulse = v;
        }),
        wirePulseHz: slider(feel.view.wirePulseHz, 0.1, 12, 0.1, (v) => {
          feel.view.wirePulseHz = v;
        }),
        seekerTrailHz: slider(feel.view.seekerTrailHz, 0, 120, 1, (v) => {
          feel.view.seekerTrailHz = v;
        }),
        seekerTrailSeconds: slider(feel.view.seekerTrailSeconds, 0.05, 2, 0.01, (v) => {
          feel.view.seekerTrailSeconds = v;
        }),
        seekerTrailSize: slider(feel.view.seekerTrailSize, 0.01, 0.4, 0.005, (v) => {
          feel.view.seekerTrailSize = v;
        }),
        seekerTrailSpeed: slider(feel.view.seekerTrailSpeed, 0, 12, 0.1, (v) => {
          feel.view.seekerTrailSpeed = v;
        }),
        seekerPuffHz: slider(feel.view.seekerPuffHz, 0, 40, 1, (v) => {
          feel.view.seekerPuffHz = v;
        }),
        seekerPuffSeconds: slider(feel.view.seekerPuffSeconds, 0.1, 4, 0.05, (v) => {
          feel.view.seekerPuffSeconds = v;
        }),
        seekerPuffSize: slider(feel.view.seekerPuffSize, 0.02, 1, 0.01, (v) => {
          feel.view.seekerPuffSize = v;
        }),
        /* The hunt tell. One multiplier over the whole trail, so a seeker that
           has decided about you reads at a glance instead of needing to be
           looked for. `THROWABLE_STATE.Hunting`. */
        seekerHuntBurn: slider(feel.view.seekerHuntBurn, 1, 6, 0.1, (v) => {
          feel.view.seekerHuntBurn = v;
        }),
        /* Per-kind device animation. Each throwable is a different object and
           moves like one — a frag tumbles, a mine deploys and stops, a spent
           canister vents. */
        deviceLampMetres: slider(feel.view.deviceLampMetres, 0.01, 0.3, 0.005, (v) => {
          feel.view.deviceLampMetres = v;
        }),
        deviceBlinkStartHz: slider(feel.view.deviceBlinkStartHz, 0.2, 8, 0.1, (v) => {
          feel.view.deviceBlinkStartHz = v;
        }),
        deviceBlinkEndHz: slider(feel.view.deviceBlinkEndHz, 1, 30, 0.5, (v) => {
          feel.view.deviceBlinkEndHz = v;
        }),
        deviceTumbleHz: slider(feel.view.deviceTumbleHz, 0, 10, 0.1, (v) => {
          feel.view.deviceTumbleHz = v;
        }),
        mineDeployHz: slider(feel.view.mineDeployHz, 0, 8, 0.1, (v) => {
          feel.view.mineDeployHz = v;
        }),
        ventPuffHz: slider(feel.view.ventPuffHz, 0, 40, 1, (v) => {
          feel.view.ventPuffHz = v;
        }),
        ventPuffSize: slider(feel.view.ventPuffSize, 0.05, 1.5, 0.01, (v) => {
          feel.view.ventPuffSize = v;
        }),
        ventPuffSeconds: slider(feel.view.ventPuffSeconds, 0.1, 4, 0.05, (v) => {
          feel.view.ventPuffSeconds = v;
        }),
      },
      { collapsed: true },
    ),

    feedback: folder(
      {
        hitmarkerSeconds: slider(feel.view.hitmarkerSeconds, 0.02, 1, 0.01, (v) => {
          feel.view.hitmarkerSeconds = v;
        }),
        killmarkerSeconds: slider(feel.view.killmarkerSeconds, 0.05, 2, 0.01, (v) => {
          feel.view.killmarkerSeconds = v;
        }),
        damageIndicatorSeconds: slider(feel.view.damageIndicatorSeconds, 0.1, 4, 0.05, (v) => {
          feel.view.damageIndicatorSeconds = v;
        }),
        hurtFlashSeconds: slider(feel.view.hurtFlashSeconds, 0.05, 2, 0.01, (v) => {
          feel.view.hurtFlashSeconds = v;
        }),
      },
      { collapsed: true },
    ),

    aim: folder(
      {
        fovHip: slider(feel.view.fovHip, 60, 120, 1, (v) => {
          feel.view.fovHip = v;
        }),
        fovAds: slider(feel.view.fovAds, 30, 110, 1, (v) => {
          feel.view.fovAds = v;
        }),
        fovLerpPerSec: slider(feel.view.fovLerpPerSec, 30, 1200, 10, (v) => {
          feel.view.fovLerpPerSec = v;
        }),
        adsSensitivityMult: slider(feel.view.adsSensitivityMult, 0.1, 1.5, 0.01, (v) => {
          feel.view.adsSensitivityMult = v;
        }),
      },
      { collapsed: true },
    ),

    export: button(() => {
      const json = exportFeelJson();
      // Straight to the clipboard, because the point of the lab is that the
      // numbers end up in shared/config/weapons/vk9.json rather than in
      // someone's notes.
      void navigator.clipboard?.writeText(json);
      console.log(json);
    }),
    revert: button(() => {
      resetFeel();
      window.location.reload();
    }),
  });


  /**
   * The authoritative group, in its own hook with `mode` as a dependency.
   *
   * It cannot live in the schema above: `useControls` evaluates a plain object
   * schema ONCE, so a `render` predicate there closes over the mount-time mode
   * and the folder never appears no matter what the probe finds. The function
   * form with a dependency array is the one that re-evaluates.
   */
  useControls(() => {
    if (mode !== "sim-live") return {} as Schema;
    return {
            "sim (authoritative)": folder(
              {
            rpm: slider(feel.sim.rpm, 60, 1400, 5, (v) => {
              feel.sim.rpm = v;
              pushSim({ rpm: v });
            }),
            damage: slider(feel.sim.damage, 1, 120, 1, (v) => {
              feel.sim.damage = v;
              pushSim({ damage: v });
            }),
            magazine: slider(feel.sim.magazine, 1, 120, 1, (v) => {
              feel.sim.magazine = v;
              pushSim({ magazine: v });
            }),
            coneHipDeg: slider(feel.sim.coneHipDeg, 0, 12, 0.05, (v) => {
              feel.sim.coneHipDeg = v;
              pushSim({ coneHipDeg: v });
            }),
            coneAdsDeg: slider(feel.sim.coneAdsDeg, 0, 6, 0.01, (v) => {
              feel.sim.coneAdsDeg = v;
              pushSim({ coneAdsDeg: v });
            }),
            bloomPerShotDeg: slider(feel.sim.bloomPerShotDeg, 0, 2, 0.01, (v) => {
              feel.sim.bloomPerShotDeg = v;
              pushSim({ bloomPerShotDeg: v });
            }),
            bloomDecayDegPerSec: slider(feel.sim.bloomDecayDegPerSec, 0, 20, 0.05, (v) => {
              feel.sim.bloomDecayDegPerSec = v;
              pushSim({ bloomDecayDegPerSec: v });
            }),
            sprayResetTicks: slider(feel.sim.sprayResetTicks, 1, 90, 1, (v) => {
              feel.sim.sprayResetTicks = v;
              pushSim({ sprayResetTicks: v });
            }),
            reloadTacticalTicks: slider(feel.sim.reloadTacticalTicks, 5, 200, 1, (v) => {
              feel.sim.reloadTacticalTicks = v;
              pushSim({ reloadTacticalTicks: v });
            }),
            reloadEmptyTicks: slider(feel.sim.reloadEmptyTicks, 5, 240, 1, (v) => {
              feel.sim.reloadEmptyTicks = v;
              pushSim({ reloadEmptyTicks: v });
            }),
              },
              { collapsed: true },
            ),
    } as Schema;
  }, [mode]);

  return (
    <>
      <Leva collapsed={false} titleBar={{ title: "FEEL LAB — VK-9" }} />
      {/* Below the Leva panel, not beside it — Leva pins itself to the top
          right and anything sharing that corner ends up underneath it. */}
      <div
        style={{
          position: "absolute",
          top: 560,
          right: 12,
          maxWidth: 320,
          padding: "8px 10px",
          background: "rgba(10,10,11,0.82)",
          border: "1px solid #26262a",
          fontSize: 11,
          lineHeight: 1.6,
          color: "#8d8d88",
          pointerEvents: "none",
          zIndex: 1,
        }}
      >
        {mode === "probing" && "probing raid server…"}
        {mode === "sim-live" &&
          "sim sliders are LIVE — pushed to the raid server, so authority and prediction stay in step."}
        {mode === "view-only" && (
          <>
            sim sliders hidden. The raid server was not started with{" "}
            <code style={{ color: "#c8c8c4" }}>STEEL_FEEL_LAB=1</code>, and changing a sim
            number on the client alone desynchronises prediction rather than changing the
            game. View feel is fully live.
          </>
        )}
        {mode === "offline" && "raid server unreachable — view feel only."}
        <div style={{ marginTop: 6, color: "#6f6f74" }}>
          Blocked: audio (transient/body/tail + round-robins, 3–4 IRs) and the viewmodel
          .glb. Timing is tunable now; neither can be generated here.
        </div>
      </div>
    </>
  );
}

/**
 * A leva number control with an onChange that writes straight into the store.
 *
 * Written as a helper because leva's `onChange` fires on mount as well as on
 * change, and the store is the source of truth — assigning the same value back
 * to itself on mount is harmless and keeps every control one line.
 */
function slider(
  value: number,
  min: number,
  max: number,
  step: number,
  onChange: (v: number) => void,
) {
  return { value, min, max, step, onChange };
}
