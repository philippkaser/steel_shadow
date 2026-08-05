/**
 * Installs the post stack into the frame.
 *
 * A component with no scene graph of its own: it creates the pipeline, keeps it
 * sized to the canvas, registers it with `active.ts`, and tears it down on
 * unmount. Everything it does happens in effects — it renders `null` and never
 * re-renders per frame, which is the React rule for this project applied to a
 * thing that is entirely about rendering.
 *
 * `?post=0` skips installation entirely. That is the honest bypass: `look.bypass`
 * still runs the pipeline and takes its forward-render branch, which is the
 * right thing when comparing the look, but the wrong thing when the pipeline
 * itself is the suspect. One of the two has to not allocate a render target.
 */

import { useThree } from "@react-three/fiber";
import { useEffect } from "react";
import { look } from "../../feel/look.ts";
import { getActivePipeline, setActivePipeline } from "./active.ts";
import { PostPipeline } from "./pipeline.ts";

export const POST_ENABLED = new URLSearchParams(location.search).get("post") !== "0";
const DEBUG = new URLSearchParams(location.search).get("debug") === "1";

export function PostStack(): null {
  const gl = useThree((s) => s.gl);
  const scene = useThree((s) => s.scene);
  const size = useThree((s) => s.size);
  const dpr = useThree((s) => s.viewport.dpr);

  useEffect(() => {
    if (!POST_ENABLED) return;
    const pipeline = new PostPipeline(gl);
    setActivePipeline(pipeline);
    for (const note of pipeline.capabilities.notes) console.warn(`[post] ${note}`);

    // `?debug=1` exposes the pipeline and the look store the same way it
    // exposes `gameState`, and for the same reason: the colour budget is
    // measured from OUTSIDE the page (see tools/measure_frame.mjs), because a
    // readout the game draws on top of the frame it is measuring is a readout
    // that has changed the measurement.
    if (DEBUG) {
      (window as unknown as { __steelPost?: unknown }).__steelPost = { pipeline, look, gl, scene };
    }

    return () => {
      setActivePipeline(null);
      pipeline.dispose();
      if (DEBUG) delete (window as unknown as { __steelPost?: unknown }).__steelPost;
    };
  }, [gl, scene]);

  // Sizing is its own effect keyed on the canvas size, not part of the frame
  // callback: resizing a render target reallocates it, and doing that per frame
  // would allocate six textures at 60Hz. `look.resolutionDivisor` is polled in
  // the frame instead — see `useGameFrame`, which calls `setSize` only when the
  // divisor has actually moved.
  useEffect(() => {
    if (!POST_ENABLED) return;
    // The renderer's DRAWING BUFFER is the output the divisor divides, not the
    // CSS size. Dividing the CSS size would make the internal resolution wrong
    // by the device pixel ratio — which is exactly the non-integer scale §7
    // forbids, arrived at without anyone choosing it.
    getActivePipeline()?.setSize(
      Math.round(size.width * dpr),
      Math.round(size.height * dpr),
      look.resolutionDivisor,
    );
  }, [gl, size, dpr]);

  return null;
}
