/**
 * What the post stack cost, and what it measured.
 *
 * A plain mutable object written once per frame by the pipeline and read by the
 * HUD through a rAF loop. The same discipline as `gameState.net`: no React
 * state, no subscription, no allocation. CLAUDE.md's "never `setState` at 60Hz"
 * applies to a perf readout exactly as much as to the game, and more so — a
 * readout that costs a React render per frame is measuring itself.
 *
 * Nothing here imports three, so `ui/` can read it without the boundary check
 * having an opinion.
 */

export interface PostStats {
  /** Internal render resolution, before the upscale. */
  internalWidth: number;
  internalHeight: number;
  /** False when the output is not an exact multiple — art-direction §7. */
  exactDivision: boolean;
  /** Which target type the capability probe actually got. */
  hdrType: string;
  /** Anything the probe had to flag. Empty on a browser that gave us everything. */
  notes: readonly string[];

  /** Draw calls for the WHOLE frame, post stack included. Budget is 200. */
  drawCalls: number;
  triangles: number;
  /** Shader programs compiled so far. A number that climbs mid-session is a stall. */
  programs: number;

  /**
   * Milliseconds of CPU time inside the pipeline's own render call.
   *
   * This is the cost of the post stack specifically, not the frame — it is what
   * "check the perf HUD after any rendering or particle change" needs, because
   * the whole-frame number cannot tell you whether a change landed in the scene
   * or in the passes. It is CPU submission time, not GPU time: WebGL gives no
   * portable timer query, so a pass that is expensive on the GPU and cheap to
   * submit will not show up here. `?perf=1` and a browser profiler are the
   * honest tools for that.
   */
  postCpuMs: number;

  /**
   * Share of the last measured frame that is saturated colour, or null when the
   * meter is off (art-direction §5's ≤3% budget, 5% hard fail).
   */
  accentShare: number | null;
}

export const postStats: PostStats = {
  internalWidth: 0,
  internalHeight: 0,
  exactDivision: true,
  hdrType: "—",
  notes: [],
  drawCalls: 0,
  triangles: 0,
  programs: 0,
  postCpuMs: 0,
  accentShare: null,
};
