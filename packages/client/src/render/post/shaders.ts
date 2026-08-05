/**
 * The post stack's GLSL.
 *
 * Four fragment shaders and one shared vertex shader. Everything they read is a
 * uniform fed from `feel/look.ts` — there are no numbers in here that are not
 * either a mathematical constant or a sample-pattern offset.
 *
 * `GRADE_GLSL` is a transliteration of `grade()` in `shared/src/art/grade.ts`,
 * which is the CPU reference the tests assert against. They are the same six
 * numbers and the same crossover; if one is edited the other has to be, and
 * `art.test.ts` is what notices. The alternative — a grade that only exists in
 * a shader — cannot be tested at all, and the split-tone is one of the eight
 * changes to the brief that has not been accepted yet, so it needs to stay
 * cheap to argue about.
 */

/** Fullscreen triangle. No attributes, no matrices — gl_VertexID arithmetic. */
export const FULLSCREEN_VERT = /* glsl */ `
out vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

/**
 * The grade — art-direction §3, and `shared/src/art/grade.ts` on the CPU.
 *
 * `chromaRetain` is the one addition over the reference: at 0 the output is a
 * pure function of luminance, which is what §3 specifies and what makes albedo
 * worthless. It exists as a slider because "how monochrome" is precisely the
 * kind of question the missing target frame would answer, and hardcoding zero
 * would make the answer a code change.
 */
export const GRADE_GLSL = /* glsl */ `
vec3 steelGrade(vec3 linearColor, vec3 shadowTint, vec3 highTint,
                float exposure, float blackPoint, float chromaRetain) {
  vec3 c = linearColor * exposure;
  float luma = dot(c, vec3(0.2126, 0.7152, 0.0722));

  // The black point is subtracted and the range renormalised, rather than the
  // result being clamped: clamping crushes to black but leaves everything above
  // it where it was, which lifts contrast in the mids as a side effect nobody
  // asked for.
  luma = max(0.0, luma - blackPoint) / max(1e-5, 1.0 - blackPoint);

  // pow(luma, 1/2.2) puts the crossover where the eye thinks the midpoint is.
  // In linear space almost the whole visible range sits at the bottom of the
  // curve and the warm tint would only ever land on speculars.
  float t = clamp(pow(luma, 1.0 / 2.2), 0.0, 1.0);
  t = t * t * (3.0 - 2.0 * t);

  vec3 graded = luma * mix(shadowTint, highTint, t);

  // Chroma is DISCARDED at chromaRetain = 0. art-direction §3: "albedo is
  // thrown away here" — which is why the accent layer bypasses this entirely
  // instead of being painted brighter and hoping.
  vec3 chroma = c - vec3(luma);
  return graded + chroma * chromaRetain;
}
`;

/**
 * Ground-truth-ish ambient occlusion, spatial only, with a FIXED rotation.
 *
 * architecture §10.1 and §11.2. The brief asks for GTAO at high quality and
 * bans TAA; those are in conflict, because GTAO is normally cleaned up by
 * temporal accumulation. The resolution is to make the noise STATIC:
 *
 *   "A fixed pattern with no temporal jitter means the noise is *static*, which
 *    reads as texture rather than shimmer, and at 360p with dither on top it
 *    disappears."
 *
 * So the sample rotation is derived from gl_FragCoord alone and never from
 * time or frame index. This is the whole trick and it is one line — `noise()`
 * below takes screen position and nothing else. If anyone ever adds a frame
 * counter to it to "improve" the quality, the AO will start to crawl under
 * rotation and it will read as a bug rather than as grain.
 *
 * Normals are reconstructed from depth rather than written to a G-buffer. At
 * 640×360 the reconstruction is more than accurate enough, and the alternative
 * is multiple render targets and a custom material on every object in the game.
 */
export const AO_FRAG = /* glsl */ `
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D tDepth;
uniform vec2 uResolution;
uniform mat4 uProjectionInverse;
uniform mat4 uProjection;
uniform float uRadius;
uniform float uIntensity;
uniform float uPower;
uniform float uBias;
uniform int uSamples;
uniform float uNear;
uniform float uFar;

/** Depth buffer value to view-space position. */
vec3 viewPos(vec2 uv) {
  float d = texture(tDepth, uv).r;
  vec4 clip = vec4(uv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0);
  vec4 view = uProjectionInverse * clip;
  return view.xyz / view.w;
}

/**
 * Static screen-space hash. Takes gl_FragCoord and NOTHING else — see the note
 * above about why a time term here would be a bug rather than an improvement.
 */
float noise(vec2 p) {
  return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453);
}

void main() {
  float depth = texture(tDepth, vUv).r;
  // The far plane carries no geometry; skipping it stops the skybox from
  // occluding itself into a grey haze.
  if (depth >= 1.0) { fragColor = vec4(1.0); return; }

  vec3 p = viewPos(vUv);
  // Reconstructing the normal from screen-space derivatives of view position:
  // exact for a flat surface, and at 360p the error on a curved one is smaller
  // than a texel.
  vec3 n = normalize(cross(dFdx(p), dFdy(p)));

  float rot = noise(gl_FragCoord.xy) * 6.2831853;
  float occlusion = 0.0;

  for (int i = 0; i < 32; i++) {
    if (i >= uSamples) break;
    float fi = float(i);
    // A golden-angle spiral: even coverage for any sample count, unlike a
    // fixed kernel that has to be re-authored when the count changes.
    float ang = rot + fi * 2.399963;
    float rad = uRadius * sqrt((fi + 0.5) / float(uSamples));

    vec3 sampleView = p + vec3(cos(ang), sin(ang), 0.0) * rad;
    // Push the sample along the normal so a flat surface does not occlude
    // itself — the classic SSAO grey-everything failure.
    sampleView += n * uBias;

    vec4 clip = uProjection * vec4(sampleView, 1.0);
    vec2 sampleUv = (clip.xy / clip.w) * 0.5 + 0.5;
    if (sampleUv.x < 0.0 || sampleUv.x > 1.0 || sampleUv.y < 0.0 || sampleUv.y > 1.0) continue;

    vec3 q = viewPos(sampleUv);
    vec3 diff = q - p;
    float dist = length(diff);
    if (dist < 1e-4) continue;

    float cosine = max(0.0, dot(n, diff / dist));
    // Range check: a sample far in front of the surface is a different object,
    // not an occluder. Without it every silhouette edge gets a dark halo.
    float falloff = uRadius / max(uRadius, dist);
    occlusion += cosine * falloff;
  }

  occlusion /= float(uSamples);
  float ao = pow(clamp(1.0 - occlusion * uIntensity, 0.0, 1.0), uPower);
  fragColor = vec4(ao, ao, ao, 1.0);
}
`;

/**
 * Bloom prefilter and separable blur, run only on the ACCENT target.
 *
 * The brief: "bloom reads only from the colour target's emissive channel." The
 * pipeline enforces that structurally by never binding the base pass here, so a
 * bright grey wall physically cannot bloom. That is the difference between a
 * muzzle flash that throws light and a frame that glows.
 */
export const BLOOM_FRAG = /* glsl */ `
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D tSource;
uniform vec2 uTexel;
uniform vec2 uDirection;
uniform float uThreshold;
uniform int uPrefilter;

void main() {
  if (uPrefilter == 1) {
    vec3 c = texture(tSource, vUv).rgb;
    float luma = dot(c, vec3(0.2126, 0.7152, 0.0722));
    // Soft knee rather than a hard cut: a hard threshold makes the flash pop
    // in and out of bloom across one frame as it fades, which reads as a flicker.
    float knee = max(1e-4, uThreshold * 0.5);
    float contribution = clamp((luma - uThreshold + knee) / (2.0 * knee), 0.0, 1.0);
    fragColor = vec4(c * contribution, 1.0);
    return;
  }

  // Nine-tap Gaussian, separable. Weights are a normalised binomial — a
  // mathematical constant, not a feel number; the tunable is the radius, which
  // scales the offsets below.
  vec3 sum = texture(tSource, vUv).rgb * 0.2270270270;
  vec2 o1 = uDirection * uTexel * 1.3846153846;
  vec2 o2 = uDirection * uTexel * 3.2307692308;
  sum += (texture(tSource, vUv + o1).rgb + texture(tSource, vUv - o1).rgb) * 0.3162162162;
  sum += (texture(tSource, vUv + o2).rgb + texture(tSource, vUv - o2).rgb) * 0.0702702703;
  fragColor = vec4(sum, 1.0);
}
`;

/**
 * The composite: grade the base, add the accents, add the bloom.
 *
 * The ORDER is the whole point and it is not interchangeable. The base pass is
 * graded — desaturated to luminance and split-toned — and the accent layer is
 * added AFTERWARDS, so it never passes through the desaturate. That is what
 * "these bypass the desaturate and are composited from the colour target"
 * (art-direction §4) means mechanically. Grading a frame that already had the
 * muzzle flash in it would produce a grey muzzle flash.
 */
export const COMPOSITE_FRAG = /* glsl */ `
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D tBase;
uniform sampler2D tAccent;
uniform sampler2D tBloom;
uniform sampler2D tAo;
uniform sampler2D tDepth;

uniform vec3 uShadowTint;
uniform vec3 uHighTint;
uniform float uExposure;
uniform float uBlackPoint;
uniform float uChromaRetain;

uniform float uAoEnabled;
uniform float uBloomEnabled;
uniform float uBloomStrength;

uniform float uHazeEnabled;
uniform float uHazeNear;
uniform float uHazeFar;
uniform float uHazeMax;
uniform vec3 uHazeColor;
uniform float uNear;
uniform float uFar;

${GRADE_GLSL}

// The sRGB transfer function. The inverse of srgbToLinear() in palette.ts.
vec3 linearToSrgb(vec3 c) {
  c = clamp(c, 0.0, 1.0);
  vec3 lo = c * 12.92;
  vec3 hi = 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055;
  return mix(lo, hi, step(vec3(0.0031308), c));
}

/** Depth buffer value to metres in front of the eye. */
float linearDepth(float d) {
  float z = d * 2.0 - 1.0;
  return (2.0 * uNear * uFar) / (uFar + uNear - z * (uFar - uNear));
}

void main() {
  vec3 base = texture(tBase, vUv).rgb;
  float ao = mix(1.0, texture(tAo, vUv).r, uAoEnabled);

  vec3 graded = steelGrade(base * ao, uShadowTint, uHighTint,
                           uExposure, uBlackPoint, uChromaRetain);

  // Haze goes on the GRADED base and before the accents, which is the only
  // order that reads correctly: it is atmosphere between the eye and the
  // geometry, so it must dim distant walls (art-direction §6, "atmospheric
  // perspective is the primary depth cue") without dimming a muzzle flash that
  // is one metre from the camera.
  float depth = texture(tDepth, vUv).r;
  if (uHazeEnabled > 0.5 && depth < 1.0) {
    float metres = linearDepth(depth);
    float t = clamp((metres - uHazeNear) / max(1e-3, uHazeFar - uHazeNear), 0.0, 1.0);
    graded = mix(graded, uHazeColor, t * uHazeMax);
  }

  // Additive, not alpha-blended. An accent is light being emitted, and light
  // adds; alpha-blending it would let a bright flash DARKEN a bright wall.
  vec3 accent = texture(tAccent, vUv).rgb;
  vec3 bloom = texture(tBloom, vUv).rgb * uBloomStrength * uBloomEnabled;

  // Everything above this line is LINEAR light; everything after it is display
  // space. The transfer happens here, at the end of the last pass that does
  // physics, and it is not optional in two separate ways:
  //
  //  1. This pipeline owns gl.render, so three's own output encoding — which it
  //     applies only when rendering to the default framebuffer — never runs.
  //     Without this line the canvas receives linear values and the whole frame
  //     is about two stops too dark. That is exactly how it first looked.
  //  2. The colour-budget meter reads this target back, and art-direction §5's
  //     S>0.45 ∧ V>0.45 thresholds were measured on sRGB images. Measuring
  //     linear values against them would report a fraction of the true share
  //     and the budget would silently always pass.
  //
  // It also buys precision: an 8-bit target holding linear values wastes most
  // of its codes on highlights nobody can see and bands visibly in the shadows,
  // which is the half of the frame this look actually lives in.
  fragColor = vec4(linearToSrgb(graded + accent + bloom), 1.0);
}
`;

/**
 * The final pass: grain, ordered dither, vignette, and the NEAREST upscale to
 * the canvas.
 *
 * ── There is no chromatic aberration, and that is a decision ────────────────
 *
 * There was, briefly. It is gone, and it is worth saying why rather than
 * leaving its absence to be read as an oversight.
 *
 * Neither the brief's M2 list ("low-res target, GTAO, SSR, colour-pop
 * composite, bloom, dither, grain") nor art-direction mentions it — it was
 * added because it is genre-standard, which is not a reason. Measured on a real
 * frame it did two things wrong at once:
 *
 *  1. It manufactures hue. Splitting R and B on a high-contrast edge in an
 *     image that is otherwise a pure function of luminance produces coloured
 *     fringes — visibly, at this internal resolution. "A sixth colour is a bug"
 *     does not have an exception for colour that arrives as an artefact.
 *  2. Its config number could not be honest. The composite is sampled NEAREST,
 *     so a sub-texel offset does not displace by a fraction of a texel — it
 *     displaces by a whole one or by none. "0.35 pixels" actually meant "a full
 *     texel of fringe on about a third of the edges", which is exactly the kind
 *     of disguised constant `feel/look.ts` exists to prevent.
 *
 * Both are fixable. Neither is worth fixing for an effect nobody asked for.
 *
 * All three remaining film effects are computed on the INTERNAL pixel grid even though
 * this pass rasterises at output resolution. That is what `uInternalRes` is
 * for, and it is not a detail: dither computed per output pixel would be four
 * times finer than the image it is dithering at a divisor of 4, which is a
 * shimmering grid rather than a dither. Snapping to the internal grid keeps one
 * dither value per rendered texel, which is what makes it read as texture.
 *
 * No TAA. CLAUDE.md: "It smears pixel art. Accept aliasing; dithering is a
 * feature."
 */
export const FINAL_FRAG = /* glsl */ `
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D tComposite;
uniform vec2 uInternalRes;
uniform float uGrainAmount;
uniform float uDitherSteps;
uniform float uVignette;
uniform float uTime;

/** Bayer 4x4, the classic ordered-dither matrix. Values 0..15 over 16. */
float bayer4(vec2 gridPos) {
  int x = int(mod(gridPos.x, 4.0));
  int y = int(mod(gridPos.y, 4.0));
  int index = x + y * 4;
  // A lookup table written as a branch ladder: WebGL2 GLSL cannot index a
  // const array with a non-constant expression on every driver that matters.
  float m[16];
  m[0]=0.0;  m[1]=8.0;  m[2]=2.0;  m[3]=10.0;
  m[4]=12.0; m[5]=4.0;  m[6]=14.0; m[7]=6.0;
  m[8]=3.0;  m[9]=11.0; m[10]=1.0; m[11]=9.0;
  m[12]=15.0;m[13]=7.0; m[14]=13.0;m[15]=5.0;
  for (int i = 0; i < 16; i++) { if (i == index) return m[i] / 16.0 - 0.5; }
  return 0.0;
}

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

void main() {
  vec2 centred = vUv - 0.5;
  vec3 color = texture(tComposite, vUv).rgb;

  // The internal texel this output pixel belongs to. Everything below is
  // quantised to it — see the header.
  vec2 grid = floor(vUv * uInternalRes);

  // Grain, resampled at uGrainHz via a quantised time term folded into uTime.
  float g = hash(grid + vec2(uTime, uTime * 1.7)) - 0.5;
  color += g * uGrainAmount;

  // Vignette. Squared falloff so the corners go rather than the edges.
  float vig = 1.0 - uVignette * dot(centred, centred) * 2.0;
  color *= clamp(vig, 0.0, 1.0);

  // Ordered dither, applied last and in units of the output's quantisation
  // step. This is what makes the bottom of the ramp inseparable on purpose.
  color += bayer4(grid) * (uDitherSteps / 255.0);

  fragColor = vec4(color, 1.0);
}
`;
