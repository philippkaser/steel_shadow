/**
 * The one place the frame decides how it gets drawn.
 *
 * `useGameFrame` has owned `gl.render` since M0. It calls `renderFrame` here
 * instead of calling the renderer directly, so that installing or removing the
 * post stack is a registration rather than a change to the frame callback —
 * and so that the fallback is explicit: no pipeline means a plain forward
 * render, which is what `?post=0` and a failed context both land on.
 *
 * A module-level mutable rather than React context on purpose. `useGameFrame`
 * runs at 60–144Hz and must not read from a context, and the pipeline changes
 * at most twice a session.
 */

import type { Camera, Scene, WebGLRenderer } from "three";
import type { PostPipeline } from "./pipeline.ts";

let active: PostPipeline | null = null;

export function setActivePipeline(pipeline: PostPipeline | null): void {
  active = pipeline;
}

export function getActivePipeline(): PostPipeline | null {
  return active;
}

/**
 * Draw the frame.
 *
 * Without a pipeline this is M0's `gl.render`, unchanged — which matters
 * because it is the thing to fall back to when the post stack is the suspect.
 * `camera.layers.enableAll()` is not optional in that path: the pipeline
 * leaves the camera on whichever layer it rendered last, and a forward render
 * that inherited layer 1 would draw the muzzle flashes and nothing else.
 */
export function renderFrame(gl: WebGLRenderer, scene: Scene, camera: Camera): void {
  if (active !== null) {
    active.render(gl, scene, camera);
    return;
  }
  camera.layers.enableAll();
  gl.setRenderTarget(null);
  gl.render(scene, camera);
}
