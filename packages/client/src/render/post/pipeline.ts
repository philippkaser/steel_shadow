/**
 * The post stack — M2's "full post stack, low-res target, GTAO, colour-pop
 * composite, bloom, dither, grain".
 *
 * Plain three.js, no React, no per-frame allocation. It is driven from
 * `useGameFrame`, which has owned `gl.render` since M0 precisely so that this
 * could arrive without a restructure.
 *
 * ── The shape of a frame ────────────────────────────────────────────────────
 *
 *   1. base      — scene on layer 0 → baseRT (+ depth)
 *   2. ao        — depth → aoRT, spatial only, fixed rotation
 *   3. accent    — scene on layer 1 → accentRT, sharing base's depth
 *   4. bloom     — accentRT → prefilter → blur H → blur V
 *   5. composite — grade(base × ao) + haze + accent + bloom → compositeRT
 *   6. final     — CA + grain + dither + vignette, NEAREST upscale → canvas
 *
 * Six passes plus the two scene renders. Everything from step 2 on runs at the
 * internal resolution, which at the 1440p target and a divisor of 4 is 640×360.
 *
 * ── Why the accent layer exists ─────────────────────────────────────────────
 *
 * art-direction §4: the accents "bypass the desaturate and are composited from
 * the colour target". That is not a shader trick, it is a separate render pass,
 * because the grade in step 5 is a pure function of luminance and would turn a
 * muzzle flash grey if the flash were in the buffer being graded.
 *
 * Splitting them with a camera layer rather than with multiple render targets
 * is deliberate: MRT would mean a custom material on every object in the game
 * to write the second attachment, and the accent objects are two InstancedMeshes.
 * The layer costs one extra scene traversal over ~2 meshes.
 *
 * It also makes the colour budget measurable for free, which is the thing
 * art-direction §5 asks for and calls "impossible to retrofit once there are
 * three weapons and two enemy types".
 */

import { accentShare } from "@steel/shared";
import {
  AlwaysDepth,
  type Camera,
  ClampToEdgeWrapping,
  Color,
  DepthTexture,
  GLSL3,
  HalfFloatType,
  LinearFilter,
  Mesh,
  NearestFilter,
  NoBlending,
  OrthographicCamera,
  type PerspectiveCamera,
  PlaneGeometry,
  Scene,
  ShaderMaterial,
  type Texture,
  UnsignedByteType,
  UnsignedIntType,
  Vector2,
  Vector3,
  type WebGLRenderer,
  WebGLRenderTarget,
} from "three";
import { look } from "../../feel/look.ts";
import { AO_FRAG, BLOOM_FRAG, COMPOSITE_FRAG, FINAL_FRAG, FULLSCREEN_VERT } from "./shaders.ts";
import { postStats } from "./stats.ts";

/**
 * The layer accent-coloured objects live on.
 *
 * Anything on this layer is composited AFTER the grade and is the only thing
 * that can bloom. Putting a grey object here does not make it brighter, it
 * makes it exempt from the look — so the list of things on layer 1 is the list
 * in art-direction §4 and nothing else.
 */
export const ACCENT_LAYER = 1;

/**
 * What the browser will actually give us.
 *
 * CLAUDE.md's settled decision #1: "the pass stack goes behind a capability
 * probe and anything Safari forces us to drop gets flagged rather than silently
 * disabled everywhere." `notes` is that flag — the dev HUD prints it, so a
 * frame that looks wrong on one browser says why instead of being a mystery.
 */
export interface PostCapabilities {
  /** Rendering to a half-float target. Safari has historically lacked this. */
  halfFloatTargets: boolean;
  /** The type the HDR-ish targets actually got. */
  hdrTypeName: string;
  notes: string[];
}

export function probeCapabilities(gl: WebGLRenderer): PostCapabilities {
  const ctx = gl.getContext();
  const notes: string[] = [];

  // WebGL2 exposes half-float RENDERING through these; the texture format
  // itself is core. Rendering to it is the part that is not guaranteed.
  const half =
    ctx.getExtension("EXT_color_buffer_half_float") !== null ||
    ctx.getExtension("EXT_color_buffer_float") !== null;

  if (!half) {
    notes.push(
      "no EXT_color_buffer_half_float — HDR targets fell back to 8-bit. " +
        "Accents clamp at 1.0, so bloom loses its headroom and a bright flash " +
        "blooms less than it should. This is the Safari case in CLAUDE.md's " +
        "settled decision 1: flagged, not silently disabled everywhere.",
    );
  }

  return { halfFloatTargets: half, hdrTypeName: half ? "HalfFloat" : "UnsignedByte", notes };
}

interface Pass {
  material: ShaderMaterial;
  mesh: Mesh;
}

function makePass(fragmentShader: string, uniforms: Record<string, { value: unknown }>): Pass {
  const material = new ShaderMaterial({
    vertexShader: FULLSCREEN_VERT,
    fragmentShader,
    uniforms,
    glslVersion: GLSL3,
    depthTest: false,
    depthWrite: false,
    blending: NoBlending,
  });
  // A 2×2 plane spans clip space exactly, which is what FULLSCREEN_VERT assumes.
  return { material, mesh: new Mesh(new PlaneGeometry(2, 2), material) };
}

export class PostPipeline {
  readonly capabilities: PostCapabilities;

  private width = 1;
  private height = 1;
  private outWidth = 1;
  private outHeight = 1;
  private divisor = 0;
  /** False when the output is not an exact multiple — art-direction §7. */
  exactDivision = true;

  private readonly depth: DepthTexture;
  /**
   * The accent target's own depth, filled from `depth` by one fullscreen pass.
   *
   * Its own, and not a second reference to `depth`, for the reason on the
   * accent target's construction: in three r180 a depth texture belongs to
   * exactly one render target.
   */
  private readonly accentDepth: DepthTexture;
  private readonly baseRT: WebGLRenderTarget;
  private readonly accentRT: WebGLRenderTarget;
  private readonly aoRT: WebGLRenderTarget;
  private readonly bloomA: WebGLRenderTarget;
  private readonly bloomB: WebGLRenderTarget;
  /**
   * The composite is deliberately 8-bit, and it holds sRGB, not linear.
   *
   * The composite pass is where the linear→sRGB transfer happens (see
   * COMPOSITE_FRAG), so by the time pixels land here they are display values.
   * Both halves of that matter:
   *
   *  - 8-bit is enough because these are display values. An 8-bit target
   *    holding LINEAR light bands visibly in the shadows, which is where this
   *    look lives.
   *  - The colour-budget meter reads this target back, and `accentShare` is
   *    defined on the 8-bit sRGB integers art-direction §5's thresholds were
   *    measured on. A half-float linear readback would need converting before
   *    it could be measured, which is a second place for the metric to
   *    disagree with itself.
   */
  private readonly compositeRT: WebGLRenderTarget;

  private readonly aoPass: Pass;
  private readonly bloomPass: Pass;
  private readonly compositePass: Pass;
  private readonly finalPass: Pass;

  /** Held only so `dispose` can give back the `info.autoReset` it took. */
  private readonly renderer: WebGLRenderer;
  private readonly previousClear = new Color();
  private readonly quadCamera = new OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly quadScene = new Scene();

  /** True when the depth copy could not find a framebuffer. See `copyDepthInto`. */
  depthCopyFailed = false;
  private frame = 0;
  private readbackBuffer: Uint8Array | null = null;
  /** Last measured accent share, or null if the meter has never run. */
  lastAccentShare: number | null = null;

  constructor(gl: WebGLRenderer) {
    this.renderer = gl;
    this.capabilities = probeCapabilities(gl);

    // Three resets `info.render` at the start of EVERY `render()` call, and a
    // frame here is eight of them — two scene renders and six fullscreen
    // quads. Left alone, the draw-call readout reports whatever the last blit
    // cost, which is 1, forever, against a budget of 200. Taking ownership of
    // the reset is what makes the number the frame's total.
    gl.info.autoReset = false;
    const hdr = this.capabilities.halfFloatTargets ? HalfFloatType : UnsignedByteType;

    this.depth = new DepthTexture(1, 1);
    this.depth.type = UnsignedIntType;

    // NEAREST on the base and accent targets: they are only ever sampled 1:1 by
    // the composite, and a linear filter there would be a free half-texel blur
    // on a pipeline whose entire point is that pixels stay pixels.
    this.baseRT = new WebGLRenderTarget(1, 1, {
      type: hdr,
      minFilter: NearestFilter,
      magFilter: NearestFilter,
      wrapS: ClampToEdgeWrapping,
      wrapT: ClampToEdgeWrapping,
      depthBuffer: true,
      depthTexture: this.depth,
    });
    // The accent pass depth-tests against the geometry the base pass drew, so a
    // tracer behind a wall is hidden by the wall. It gets its OWN depth, which
    // `DEPTH_COPY_FRAG` fills from the base pass's each frame.
    //
    // SHARING one `DepthTexture` between the two targets is the obvious
    // implementation, it is what shipped, and in three r180 it silently does
    // nothing: a `DepthTexture` carries a single `renderTarget` back-reference
    // and attaching it to a second target reassigns it, so the base target
    // quietly stops owning the depth it writes. The accent pass then tested
    // against a buffer nothing had written and every accent in the game drew
    // straight through walls — muzzle flashes, tracers, beams, mine tripwires
    // and, most visibly, the vault core glows.
    //
    // It measured as 16 green pixels of a vault glow sitting on a wall with the
    // vault nine metres above and behind it, and as ZERO with `look.bypass` on
    // — the same scene through an ordinary depth buffer. That gap was the whole
    // bug: the geometry was right and the attachment was not.
    this.accentDepth = new DepthTexture(1, 1);
    this.accentDepth.type = UnsignedIntType;
    this.accentRT = new WebGLRenderTarget(1, 1, {
      type: hdr,
      minFilter: NearestFilter,
      magFilter: NearestFilter,
      depthBuffer: true,
      depthTexture: this.accentDepth,
    });

    this.aoRT = new WebGLRenderTarget(1, 1, {
      type: UnsignedByteType,
      minFilter: LinearFilter,
      magFilter: LinearFilter,
      depthBuffer: false,
    });
    // The bloom targets ARE linearly filtered — they are a blur, and the whole
    // point of a blur is that it is not pixel-exact.
    this.bloomA = new WebGLRenderTarget(1, 1, {
      type: hdr,
      minFilter: LinearFilter,
      magFilter: LinearFilter,
      depthBuffer: false,
    });
    this.bloomB = new WebGLRenderTarget(1, 1, {
      type: hdr,
      minFilter: LinearFilter,
      magFilter: LinearFilter,
      depthBuffer: false,
    });
    this.compositeRT = new WebGLRenderTarget(1, 1, {
      type: UnsignedByteType,
      minFilter: NearestFilter,
      magFilter: NearestFilter,
      depthBuffer: false,
    });

    this.aoPass = makePass(AO_FRAG, {
      tDepth: { value: null as Texture | null },
      uResolution: { value: new Vector2() },
      uProjection: { value: null },
      uProjectionInverse: { value: null },
      uRadius: { value: 0 },
      uIntensity: { value: 0 },
      uPower: { value: 1 },
      uBias: { value: 0 },
      uSamples: { value: 8 },
      uNear: { value: 0.1 },
      uFar: { value: 100 },
    });

    this.bloomPass = makePass(BLOOM_FRAG, {
      tSource: { value: null as Texture | null },
      uTexel: { value: new Vector2() },
      uDirection: { value: new Vector2() },
      uThreshold: { value: 0 },
      uPrefilter: { value: 0 },
    });

    this.compositePass = makePass(COMPOSITE_FRAG, {
      tBase: { value: null as Texture | null },
      tAccent: { value: null as Texture | null },
      tBloom: { value: null as Texture | null },
      tAo: { value: null as Texture | null },
      tDepth: { value: null as Texture | null },
      uShadowTint: { value: new Vector3() },
      uHighTint: { value: new Vector3() },
      uExposure: { value: 1 },
      uBlackPoint: { value: 0 },
      uChromaRetain: { value: 0 },
      uAoEnabled: { value: 1 },
      uBloomEnabled: { value: 1 },
      uBloomStrength: { value: 1 },
      uHazeEnabled: { value: 1 },
      uHazeNear: { value: 0 },
      uHazeFar: { value: 1 },
      uHazeMax: { value: 0 },
      uHazeColor: { value: new Vector3() },
      uNear: { value: 0.1 },
      uFar: { value: 100 },
    });

    this.finalPass = makePass(FINAL_FRAG, {
      tComposite: { value: null as Texture | null },
      uInternalRes: { value: new Vector2() },
      uGrainAmount: { value: 0 },
      uDitherSteps: { value: 0 },
      uVignette: { value: 0 },
      uTime: { value: 0 },
    });
  }

  /**
   * Resize to an output size and a divisor.
   *
   * `exactDivision` records whether §7's integer-divisor rule actually held.
   * The pipeline does not refuse a non-exact divisor — a browser window is
   * whatever size the user dragged it to — but it does not pretend either: the
   * dev HUD shows the flag, and the divisor list in the look lab only offers
   * whole numbers so the common case stays exact.
   */
  setSize(outWidth: number, outHeight: number, divisor: number): void {
    this.outWidth = outWidth;
    this.outHeight = outHeight;
    this.divisor = divisor;
    const width = Math.max(1, Math.floor(outWidth / divisor));
    const height = Math.max(1, Math.floor(outHeight / divisor));
    this.exactDivision = outWidth % divisor === 0 && outHeight % divisor === 0;
    if (width === this.width && height === this.height) return;

    this.width = width;
    this.height = height;
    this.baseRT.setSize(width, height);
    this.accentRT.setSize(width, height);
    this.aoRT.setSize(width, height);
    this.compositeRT.setSize(width, height);
    // Bloom at half the internal resolution. It is a blur; the resolution it is
    // computed at is invisible and it is a quarter of the fill cost.
    this.bloomA.setSize(Math.max(1, width >> 1), Math.max(1, height >> 1));
    this.bloomB.setSize(Math.max(1, width >> 1), Math.max(1, height >> 1));
    this.readbackBuffer = null;
  }

  get internalWidth(): number {
    return this.width;
  }
  get internalHeight(): number {
    return this.height;
  }

  /**
   * Re-derive the internal size if the divisor moved.
   *
   * Called from the frame rather than from an effect because the divisor is a
   * live slider in the look lab, and a `leva` control writing a plain object
   * fires no React update by design — that is the whole reason `look` is a
   * mutable store. Cheap when nothing changed, which is every frame but one.
   */
  syncDivisor(divisor: number): void {
    if (divisor === this.divisor) return;
    this.setSize(this.outWidth, this.outHeight, divisor);
  }

  render(gl: WebGLRenderer, scene: Scene, camera: Camera): void {
    const startedAt = performance.now();
    gl.info.reset();
    const previousAutoClear = gl.autoClear;
    this.syncDivisor(look.resolutionDivisor);

    if (look.bypass) {
      camera.layers.enableAll();
      gl.autoClear = true;
      gl.setRenderTarget(null);
      gl.render(scene, camera);
      gl.autoClear = previousAutoClear;
      this.publishStats(gl, performance.now() - startedAt);
      return;
    }

    const perspective = camera as PerspectiveCamera;
    const near = perspective.near ?? 0.1;
    const far = perspective.far ?? 200;

    // ── 1. base ────────────────────────────────────────────────────────────
    camera.layers.set(0);
    gl.autoClear = true;
    gl.setRenderTarget(this.baseRT);
    gl.render(scene, camera);

    // ── 2. ambient occlusion ───────────────────────────────────────────────
    if (look.ao.enabled) {
      const u = this.aoPass.material.uniforms;
      u.tDepth!.value = this.depth;
      (u.uResolution!.value as Vector2).set(this.width, this.height);
      u.uProjection!.value = camera.projectionMatrix;
      u.uProjectionInverse!.value = camera.projectionMatrixInverse;
      u.uRadius!.value = look.ao.radiusMetres;
      u.uIntensity!.value = look.ao.intensity;
      u.uPower!.value = look.ao.power;
      u.uBias!.value = look.ao.biasMetres;
      u.uSamples!.value = Math.min(32, Math.max(1, Math.round(look.ao.samples)));
      u.uNear!.value = near;
      u.uFar!.value = far;
      this.blit(gl, this.aoPass, this.aoRT);
    }

    // ── 3. accents ─────────────────────────────────────────────────────────
    // Colour AND depth are cleared, then the base pass's depth is COPIED in, so
    // the accent render below is an ordinary depth-tested one and a tracer
    // behind a wall is hidden by the wall. Its materials write no depth, so the
    // copied depth survives for anything downstream that wants it.
    gl.autoClear = false;
    gl.setRenderTarget(this.accentRT);
    // Cleared to BLACK, explicitly, and the renderer's own clear colour put
    // back afterwards.
    //
    // Without this the accent target inherits whatever the renderer is clearing
    // the world to — which is `void`, the scene background. The composite ADDS
    // this buffer, so every pixel in the frame was getting a free `void` of
    // extra light: a black-point lift applied after the black point, on a look
    // whose entire dark end lives inside 1.3:1. It measured as the accent
    // buffer having no zero in it anywhere.
    gl.getClearColor(this.previousClear);
    const previousClearAlpha = gl.getClearAlpha();
    gl.setClearColor(BLACK, 0);
    gl.clear(true, true, false);
    this.copyDepthInto(gl, this.accentRT);
    camera.layers.set(ACCENT_LAYER);
    gl.render(scene, camera);
    gl.setClearColor(this.previousClear, previousClearAlpha);
    camera.layers.enableAll();

    // ── 4. bloom, from the accent target and nothing else ──────────────────
    if (look.bloom.enabled) {
      const u = this.bloomPass.material.uniforms;
      const texel = u.uTexel!.value as Vector2;
      const dir = u.uDirection!.value as Vector2;
      const bw = this.bloomA.width;
      const bh = this.bloomA.height;

      u.uThreshold!.value = look.bloom.threshold;
      u.uPrefilter!.value = 1;
      u.tSource!.value = this.accentRT.texture;
      this.blit(gl, this.bloomPass, this.bloomA);

      u.uPrefilter!.value = 0;
      texel.set(look.bloom.radiusPixels / bw, look.bloom.radiusPixels / bh);

      u.tSource!.value = this.bloomA.texture;
      dir.set(1, 0);
      this.blit(gl, this.bloomPass, this.bloomB);

      u.tSource!.value = this.bloomB.texture;
      dir.set(0, 1);
      this.blit(gl, this.bloomPass, this.bloomA);
    }

    // ── 5. composite ───────────────────────────────────────────────────────
    {
      const u = this.compositePass.material.uniforms;
      u.tBase!.value = this.baseRT.texture;
      u.tAccent!.value = this.accentRT.texture;
      u.tBloom!.value = this.bloomA.texture;
      u.tAo!.value = this.aoRT.texture;
      u.tDepth!.value = this.depth;
      (u.uShadowTint!.value as Vector3).fromArray(look.grade.shadowTint);
      (u.uHighTint!.value as Vector3).fromArray(look.grade.highTint);
      u.uExposure!.value = look.grade.exposure;
      u.uBlackPoint!.value = look.grade.blackPoint;
      u.uChromaRetain!.value = look.grade.chromaRetain;
      u.uAoEnabled!.value = look.ao.enabled ? 1 : 0;
      u.uBloomEnabled!.value = look.bloom.enabled ? 1 : 0;
      u.uBloomStrength!.value = look.bloom.strength;
      u.uHazeEnabled!.value = look.haze.enabled ? 1 : 0;
      u.uHazeNear!.value = look.haze.nearMetres;
      u.uHazeFar!.value = look.haze.farMetres;
      u.uHazeMax!.value = look.haze.maxDensity;
      // Haze is graded scene content, so it takes the same shadow tint the
      // grade would give a surface at that luminance. A neutral grey haze over
      // a split-toned image reads as a bug in the grade.
      (u.uHazeColor!.value as Vector3).set(
        look.grade.shadowTint[0] * HAZE_LUMINANCE,
        look.grade.shadowTint[1] * HAZE_LUMINANCE,
        look.grade.shadowTint[2] * HAZE_LUMINANCE,
      );
      u.uNear!.value = near;
      u.uFar!.value = far;
      this.blit(gl, this.compositePass, this.compositeRT);
    }

    // ── 6. film and upscale ────────────────────────────────────────────────
    {
      const u = this.finalPass.material.uniforms;
      u.tComposite!.value = this.compositeRT.texture;
      (u.uInternalRes!.value as Vector2).set(this.width, this.height);
      u.uGrainAmount!.value = look.film.grainAmount;
      u.uDitherSteps!.value = look.film.ditherSteps;
      u.uVignette!.value = look.film.vignette;
      // Grain is resampled at a RATE, not per frame: at 144fps a per-frame
      // reseed is a 144Hz flicker nobody asked for, and it would also mean the
      // grain looked different on different hardware. Quantising time to the
      // configured Hz is what makes the rate mean something.
      u.uTime!.value =
        look.film.grainHz > 0 ? Math.floor((performance.now() / 1000) * look.film.grainHz) : 0;
      this.blit(gl, this.finalPass, null);
    }

    gl.autoClear = previousAutoClear;

    // Stats BEFORE the meter, deliberately. `measureBudget` blocks on a GPU
    // readback, and folding that stall into `postCpuMs` would make the post
    // stack look ten times more expensive whenever someone switched the meter
    // on — which is precisely when they are looking at the number.
    this.publishStats(gl, performance.now() - startedAt);

    this.frame++;
    if (look.budget.enabled) this.measureBudget(gl);
    else this.lastAccentShare = null;
    postStats.accentShare = this.lastAccentShare;
  }

  /**
   * Hand the frame's cost to the HUD.
   *
   * Read from `gl.info` AFTER the passes, so the draw-call count is the whole
   * frame including the six fullscreen quads. That is the number the 200-call
   * budget is about — a post stack that is free in the scene and costs eight
   * calls of its own has still spent eight calls.
   */
  private publishStats(gl: WebGLRenderer, cpuMs: number): void {
    postStats.internalWidth = this.width;
    postStats.internalHeight = this.height;
    postStats.exactDivision = this.exactDivision;
    postStats.hdrType = this.capabilities.hdrTypeName;
    postStats.notes = this.capabilities.notes;
    postStats.drawCalls = gl.info.render.calls;
    postStats.triangles = gl.info.render.triangles;
    postStats.programs = gl.info.programs?.length ?? 0;
    postStats.postCpuMs = cpuMs;
    postStats.accentShare = this.lastAccentShare;
  }

  /**
   * Read the composited frame back and measure its accent coverage.
   *
   * This is a STALL — `readRenderTargetPixels` blocks until the GPU has caught
   * up — and it is why the meter is off by default and rate-limited. At the
   * internal resolution the buffer is 640×360×4 ≈ 900 KB, which is a real cost
   * once every `everyFrames` frames and an unthinkable one every frame.
   *
   * It reads the composite rather than the accent target on purpose. The
   * question art-direction §5 asks is what share of the FRAME is saturated
   * colour, and an accent pixel that landed on a bright wall is less saturated
   * in the final image than it was in isolation. Measuring the accent buffer
   * would measure the intent; measuring the composite measures the frame.
   */
  private measureBudget(gl: WebGLRenderer): void {
    const every = Math.max(1, Math.round(look.budget.everyFrames));
    if (this.frame % every !== 0) return;

    const needed = this.width * this.height * 4;
    if (this.readbackBuffer === null || this.readbackBuffer.length !== needed) {
      this.readbackBuffer = new Uint8Array(needed);
    }
    gl.readRenderTargetPixels(this.compositeRT, 0, 0, this.width, this.height, this.readbackBuffer);
    this.lastAccentShare = accentShare(this.readbackBuffer, 4);
  }

  /**
   * Copy the base pass's DEPTH into another target's depth attachment.
   *
   * `glBlitFramebuffer` with `DEPTH_BUFFER_BIT` — the operation WebGL2 provides
   * for exactly this and the only one that does it without a shader, a readback
   * or a second scene render.
   *
   * ── Why this is not "just share the depth texture" ──────────────────────────
   *
   * Sharing is what shipped and in three r180 it silently does nothing: a
   * `DepthTexture` holds ONE `renderTarget` back-reference, so attaching it to a
   * second target reassigns it and the base target quietly stops owning the
   * depth it writes. The accent pass then tested against a buffer nothing had
   * written, and every accent in the game drew through walls — muzzle flashes,
   * tracers, beams, mine tripwires and, most visibly, the vault core glows.
   *
   * A fullscreen `gl_FragDepth` pass was tried second and is the tidier idea on
   * paper. It is not used because it could not be made to write anything at all
   * through three's material path, and a fix whose mechanism cannot be observed
   * is not a fix.
   *
   * ── The cost of reaching into `properties` ──────────────────────────────────
   *
   * `__webglFramebuffer` is three's internal handle and this is the only place
   * in the codebase that touches one. It is guarded: if either handle is missing
   * the copy is skipped, which degrades to the OLD behaviour (accents through
   * walls) rather than to a crash or a black frame. `postStats` reports it so
   * the failure is visible rather than silent, which is the property the
   * original bug did not have.
   */
  private copyDepthInto(gl: WebGLRenderer, target: WebGLRenderTarget): void {
    const ctx = gl.getContext() as WebGL2RenderingContext;
    const props = (gl as unknown as {
      properties: { get: (o: object) => { __webglFramebuffer?: WebGLFramebuffer | null } };
    }).properties;
    const src = props.get(this.baseRT).__webglFramebuffer;
    const dst = props.get(target).__webglFramebuffer;
    if (src === undefined || src === null || dst === undefined || dst === null) {
      this.depthCopyFailed = true;
      return;
    }
    this.depthCopyFailed = false;
    const prevRead = ctx.getParameter(ctx.READ_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    ctx.bindFramebuffer(ctx.READ_FRAMEBUFFER, src);
    ctx.bindFramebuffer(ctx.DRAW_FRAMEBUFFER, dst);
    ctx.blitFramebuffer(
      0, 0, this.width, this.height,
      0, 0, this.width, this.height,
      ctx.DEPTH_BUFFER_BIT,
      ctx.NEAREST,
    );
    ctx.bindFramebuffer(ctx.READ_FRAMEBUFFER, prevRead);
    // Hand the binding back to three, which caches which target it thinks is
    // bound and would otherwise draw the accent pass into the base buffer.
    gl.setRenderTarget(target);
  }

  private blit(gl: WebGLRenderer, pass: Pass, target: WebGLRenderTarget | null): void {
    if (this.quadScene.children[0] !== pass.mesh) {
      this.quadScene.clear();
      this.quadScene.add(pass.mesh);
    }
    gl.autoClear = false;
    gl.setRenderTarget(target);
    gl.render(this.quadScene, this.quadCamera);
  }

  dispose(): void {
    // Hand `info.autoReset` back, or a later forward render accumulates draw
    // calls across every frame of the session and the readout only climbs.
    this.renderer.info.autoReset = true;
    for (const rt of [
      this.baseRT,
      this.accentRT,
      this.aoRT,
      this.bloomA,
      this.bloomB,
      this.compositeRT,
    ]) {
      rt.dispose();
    }
    this.depth.dispose();
    this.accentDepth.dispose();
    for (const pass of [this.aoPass, this.bloomPass, this.compositePass, this.finalPass]) {
      pass.material.dispose();
      pass.mesh.geometry.dispose();
    }
    this.quadScene.clear();
  }
}

/**
 * Luminance the haze converges to, in linear light.
 *
 * Not a feel slider: this is the luminance of `pitch`-to-`slate`, the band
 * art-direction §2 says everything distant belongs in, and the tunable part of
 * haze is where it starts and how strong it gets — both of which are in
 * `look.haze`. A brightness control here would be a second way to say the same
 * thing and the two would drift.
 */
const HAZE_LUMINANCE = 0.05;

/** The accent target's clear colour. Additive buffers clear to nothing. */
const BLACK = new Color(0, 0, 0);
