# M2 audit — what the shipped look stack actually does

A read of every file M2 added, plus measurements taken from frames the game
rendered. Nothing here is an adjective: each finding is either a grep result or
a number off the GPU, and the method is at the bottom so it can be re-run.

M2's own `docs/architecture.md` §21.6–21.7 already flags no-SSR, no-lightmaps,
no shader warmup, depth-reconstructed normals, and the three blocked assets.
None of that is repeated here. This is what those sections do **not** cover.

Baseline: 500 tests pass, `bun run check` clean, `check:palette` verifies
against `reference/`, `check:frame` runs and reports every frame inside budget.
The apparatus works. The findings are about what it is measuring.

---

## 1. The colour budget cannot register anything the game renders

`check:frame` prints `✓ every captured frame is inside the colour budget`. It
will print that whatever happens, because no pixel the renderer currently
produces can be counted.

Measured, over ten frames of sustained fire at the dev room's range station:

| | |
|---|---|
| Pixels with `S>0.45 ∧ V>0.45` (the §5 metric) | **0**, in all 16 captures |
| Most saturated pixel with `V>0.45`, whole burst | **S = 0.085** |
| Pixels with `S>0.45` | 92k–239k — **all of them `V<0.45`**, i.e. dither noise in near-black |

The threshold is 0.45. The frame's ceiling is 0.085. It is not close, and it is
not a tuning problem — it is structural, in two places:

- **The muzzle core is near-white by design.** art-direction §4 requires it
  ("a single-colour flash is the most common way this look fails"), and
  `#FFF6DC` is `S = 0.137` at source. The mid stop `#FFCE5B` is `S = 0.643` and
  would count — but it never arrives at that saturation, see below.
- **Additive compositing desaturates on contact.** `#FFDF8C` (the tracer) is
  `S = 0.451` at source — it clears `s > 0.45` by one thousandth. The composite
  is `graded + accent + bloom`, so any lit grey surface underneath raises the
  minimum channel and collapses saturation. Measured result: 0.085.

So `budget.ts`, `measure_reference.py`, the live meter, `budget-reference.test.ts`
and `measure-frame.mjs` — one metric, four callers, all correct and pinned to
each other — are measuring a quantity this renderer cannot emit. §5's thresholds
were derived from marketing stills with large flat saturated areas; the game's
accents are a white-hot core and a thin additive streak.

Three ways out, and they are not equivalent:

1. **Measure the accent buffer's contribution, not the composite's saturation.**
   Weight each accent-buffer pixel by how much it actually moved the composite.
   This answers "how much of the frame is accent" without asking the frame to be
   saturated after it has been added to grey.
2. **Re-derive §5's thresholds against this renderer** rather than against
   `reference/`. Honest, but it retires the reference table as the anchor.
3. **Keep the metric, add the frames it was written for** — team indicators,
   data cores and blood on a player are all still M3/M4. Then the budget starts
   reading non-zero and the current 0.00% is a true statement about M2's
   content rather than about the metric.

Whichever is chosen, `check:frame`'s ✓ should not be printable while the metric
is structurally pinned at zero. A floor assertion ("at least one captured frame
must register a non-zero accent share, or this check is not checking") would
have caught this on the day it was written.

## 2. AO costs a full-resolution pass and returns about 1% darkening

Read straight off `aoRT` with the pass at **double** its shipping intensity
(2.0), radius 1.0 m, 16 samples:

```
aoRT: 320x180, min 58, max 255, mean 244.46   →  4.1% mean darkening
```

At the shipping default (`intensity: 0.72`, 8 samples) that is roughly 1.5%.
Frame-level, with film effects off and the camera parked:

| | mean darkening | pixels darkened >4 codes |
|---|---|---|
| `intensity 1` vs `0` | 0.485 / 255 | 4.66% |
| `intensity 2` vs `0` | 0.973 / 255 | 7.73% |

One code out of 255 at double strength. Amplifying the `ao=0` − `ao=2`
difference ×12 shows where the occlusion is going, and it is the wrong places:

- **The viewmodel self-occludes hardest.** It is the brightest object in the
  difference by a wide margin. A 0.75–1.0 m world-space radius covers the whole
  pistol at 0.3 m from the eye; world-space radius is meaningless for a
  hand-held object and the gun gets the strongest AO in the frame.
- **Depth-discontinuity halos** outline the top of the far wall and both door
  frames. The range check is `falloff = uRadius / max(uRadius, dist)`, which
  decays as 1/d and never reaches zero, so a foreground silhouette keeps
  occluding the background behind it.
- **Concentric arcs on the flat floor** — the golden-angle spiral aliasing at
  8–16 samples with no denoise. §11.2's argument is that a fixed rotation makes
  the noise *static*, and "static reads as texture rather than shimmer". That
  argument covers noise. These are structured rings, and structure does not stop
  being structure for being still.
- **Almost nothing at the wall/floor junctions**, which is what AO is for.

Two contributing details in `AO_FRAG`:

- Samples that `continue` (off-screen, or `dist < 1e-4`) are still counted in
  `occlusion /= float(uSamples)`. Occlusion is therefore under-reported toward
  the frame edges, and AO fades out at the border of the screen.
- The sample offset is `p + vec3(cos, sin, 0) * rad` — a disc in the view-space
  XY plane at constant Z, not a hemisphere oriented to the normal. It is a
  defensible cheap estimator, but it is not what "GTAO" implies and the
  cosine-weighted sum has no horizon term.

What I would do: decide whether AO is a look feature or not. If it is, it needs
a bilateral blur and a stronger range check, and the viewmodel needs excluding
or its own radius. If it is not, the pass is currently buying 1% of darkening
for a full-resolution shader with 16 depth fetches per pixel, and the honest
move is to cut it and spend the fill on the haze, which is doing far more for
depth separation.

## 3. The split-tone's shadow half delivers one code

art-direction §3 calls the grade "the entire 'developed slightly wrong' effect",
and §11.8 flags the split-tone as an unaccepted proposal. Measured across the
ablation set (`shadow R−B` is over pixels with `V<40`, `high R−B` over `V>150`):

| variant | shadow R−B | high R−B |
|---|---|---|
| measured tints | **−2.57** | **+5.38** |
| neutral tints (`[1,1,1]` both) | −1.57 | −0.11 |
| pipeline bypassed | −0.84 | −1.10 |

The highlight tint is doing real work: +5.4 codes of warmth over neutral. The
shadow tint contributes **1.0 code out of 255** over a neutral grade — and note
that most of the −2.57 is already present with a neutral grade, coming from the
hemisphere light's sky colour, not from the tint.

This is arithmetic, not tuning. The grade is

```glsl
vec3 graded = luma * mix(shadowTint, highTint, t);
```

The tint is a **multiplier on luma**. Where the shadow tint applies, luma is
near zero, so a 0.82:1.12 ratio is a fraction of nothing. Where luma is large
enough for the ratio to be worth codes, `t → 1` and the highlight tint is what
is being used. The shadow half of a split-tone in this form can never be
visible; that is a property of the formula, not of the numbers in it.

The standard form that does work is lift/gamma/gain — a small **additive**
tinted lift in the toe, which is visible precisely where a multiplier is not.
It costs one `+` and one uniform.

This matters beyond aesthetics: §11.8 asks the brief's author to accept or
reject the split-tone, and right now half of it would be judged on an effect
that is not in the frame. Worth fixing *before* the decision, not after.

## 4. Blood is on the accent layer, so dark blood brightens the frame

`Combat.tsx` is explicit:

> NOT additive: blood is dark (art-direction §4 measures it at 1.13:1 against
> mid-grey), and adding a dark colour to a dark room does nothing at all.

The material is indeed not additive. But the composite is:

```glsl
fragColor = vec4(linearToSrgb(graded + accent + bloom), 1.0);
```

`accent` is added unconditionally. The accent target is cleared to black, so a
non-additive blood sprite writes `bloodColor × alpha` into it, and the composite
adds that to the graded scene. The material choice only changes how *overlapping
blood sprites* combine inside the buffer; the buffer is still added to the frame.
Blood renders as a dark-red glow, not as spatter.

The general shape of it: **the accent layer is add-only. Nothing on it can
darken anything.** That is correct for a flash and a tracer and wrong for the one
accent art-direction §4 measures as *dark*. Either give `accentRT` a meaningful
alpha and `mix` it in the composite before the additive terms, or move blood to
the base pass with an explicit, commented hue exemption from the grade.

## 5. Nothing pins `GRADE_GLSL` to `grade()`

`shaders.ts` states:

> `GRADE_GLSL` is a transliteration of `grade()` in `shared/src/art/grade.ts`,
> which is the CPU reference the tests assert against ... if one is edited the
> other has to be, and `art.test.ts` is what notices.

`art.test.ts` does not notice. It never references `GRADE_GLSL`, `steelGrade`,
`shaders.ts`, or any shader source — grep across `packages/`, `test/` and
`tools/` returns nothing outside `render/post/` itself. It tests the CPU
`grade()` thoroughly (monotonic, chroma-discarding, sign reversal across the
range) and the shader is free to drift.

They are also not the same function today. `steelGrade()` takes `exposure`,
`blackPoint` and `chromaRetain`; `grade()` implements none of the three. Even a
careful hand-comparison cannot pin them, because there is nothing on the CPU
side to compare the black-point renormalisation against.

Cheapest honest fix: bring `exposure`/`blackPoint`/`chromaRetain` into
`grade()`, then assert the two over a luminance sweep — either by parsing the
GLSL's arithmetic in the test, or (simpler and sufficient) by generating both
from one source string and asserting the shader contains the expected
expressions. Second-cheapest: delete the claim from the docstring, because a
comment asserting a test that does not exist is worse than no comment.

## 6. `pixelSnap` is dead

Declared in `LookStore`, defaulted `true`, documented with a §7 quote about
rotation resampling, and serialised by `exportLookJson`. Grep for it:

```
look.ts:205   pixelSnap: boolean;
look.ts:220   pixelSnap: true,
look.ts:282   look.pixelSnap = d.pixelSnap;
look.ts:302   pixelSnap: look.pixelSnap,
```

Four hits, all in the file that declares it. No control in `LookLab`, no read in
`pipeline.ts`. It ships in the exported look JSON, so a session's numbers carry
a setting that means nothing.

`look.ts`'s own header makes the argument against this, about light colour:
"a coloured light would be a control that does nothing — which is worse than no
control." Either implement the snap in `setSize`/the composite, or remove the
field and the doc comment.

## 7. `resetLook()` does not reset the lighting rig

```ts
Object.assign(look.grade, d.grade);
Object.assign(look.ao, d.ao);
Object.assign(look.bloom, d.bloom);
Object.assign(look.film, d.film);
Object.assign(look.haze, d.haze);
Object.assign(look.budget, d.budget);
```

`look.lights` is missing. Eight sliders — the whole §6 rig — survive a revert.

It is masked today only because `LookLab`'s "revert look" button calls
`window.location.reload()` straight afterwards, which re-runs `defaults()` at
module load. That reload is worth a second look on its own: a revert that
reloads the page throws away the leva panel layout, the pointer lock and the
connection the session was built around. With the missing `Object.assign` fixed
and leva's `set` used to push the values back into the panel, revert becomes
instant and non-destructive — which is what a look session actually wants.

---

## Smaller things

- **`measure-frame.mjs` hardcodes a browser path.** `/opt/pw-browsers/chromium-1194/chrome-linux/chrome`
  is this container's layout and a Playwright bump changes the `1194`. Playwright
  resolves its own browser; `executablePath` can go.
- **`measure-frame.mjs` collects page errors and never fails on them.** `errors[]`
  gathers `pageerror` and console errors, writes them to `manifest.json`, and the
  exit status is delegated entirely to the Python measurement. A client throwing
  every frame still prints ✓.
- **`check:palette` has undeclared dependencies.** It needs numpy and Pillow;
  neither is pinned anywhere in the repo. This is the tool that enforces "do not
  substitute your own hex values without re-measuring", so it should not be the
  one that fails with `ModuleNotFoundError` on a clean machine. A
  `tools/requirements.txt` with pinned versions costs two lines.
- **Stale references in `budget.ts`'s header.** It points at
  `client/src/render/post/budgetMeter.ts` and `shared/test/budget.test.ts`. The
  real files are `post/pipeline.ts` and `test/budget-reference.test.ts`.
- **Stale reference in `look.ts`'s header.** It still documents chromatic
  aberration's units ("in INTERNAL PIXELS of displacement at the frame edge")
  after §21.5 removed the effect and explained why.
- **`FULLSCREEN_VERT`'s comment is wrong.** "Fullscreen triangle. No attributes,
  no matrices — `gl_VertexID` arithmetic." It is a `PlaneGeometry(2, 2)` quad
  read through the `position` and `uv` attributes. Making it a real fullscreen
  triangle is free and removes the diagonal seam's double-shaded pixels — six
  passes at 320×180 makes that marginal, but the comment should match the code
  either way.
- **The dither cannot break the composite's banding.** `compositeRT` is
  `UnsignedByteType` and the composite does the linear→sRGB transfer, so pixels
  are quantised to 8 bits *before* `FINAL_FRAG` adds the Bayer offset. The
  dither is therefore a texture effect, not a dither — it cannot recover what
  the composite already lost. Moving the ordered dither into the composite pass,
  applied just before the 8-bit write, makes it do both jobs for the same cost.
  The film grain and vignette are correctly placed where they are.

## Things I would add

- **A frozen-scene capture mode.** Every `check:frame` station currently includes
  a bobbing pickup, a swaying viewmodel and live drones, so consecutive captures
  of the *same* viewpoint differ by ~5 codes mean. That makes a regression
  threshold impossible, which is why the tool prints numbers instead of asserting
  them. A `?freeze=1` that pins the sim clock and the view-model animation turns
  `check:frame` into the CI check §5 asked for.
- **Tonal assertions, not tonal printouts.** `check:frame` prints `>V.85`,
  `<V.10` and `meanV` next to the reference table and asserts nothing. The
  captured frames sit at 0–1.3% `>V.85` against the tonal model's 46.6%, and
  44.8% `<V.10` against its 28.5% — a large, currently unremarked divergence.
  Whether it is wrong is exactly the question the missing target frame answers,
  but the band should be assertable once it is.
- **A debug-view select in the look lab** — render `aoRT`, `accentRT`, the bloom
  chain or linearised depth straight to the canvas. Answering "is the AO doing
  anything" required writing an ablation harness and reading a private field off
  the pipeline. That should be a dropdown.
- **GPU timing.** `postCpuMs` is CPU submission time and `stats.ts` says so
  honestly, but the budget that matters is ≤8 ms GPU.
  `EXT_disjoint_timer_query_webgl2` is available in Chrome and would give per-pass
  GPU milliseconds — which is the number that would have made finding 2 obvious
  from the HUD instead of from a readback.
- **The viewmodel needs a rendering policy.** It is the single object AO affects
  most, it is the brightest thing in every captured frame, and it shares the
  world's near plane and world-space post radii while being 0.3 m from the eye.
  Every effect tuned for the world is mistuned for it.

---

## Method

Everything above is reproducible:

```bash
bun install
bun test                       # 500 pass
bun run check                  # types, boundaries, ids, protocol
pip install numpy pillow
python3 tools/measure_reference.py --verify

bun run dev &                  # then, against the live server:
bun run check:frame            # writes /tmp/steel-frames + manifest.json
```

The AO and grade numbers come from two harnesses driven through the `?debug=1`
hook that `PostStack.tsx` already exposes: one that captures the hub station
with individual passes forced on and off, and one that parks the camera, kills
grain/dither/vignette/bloom/haze, sweeps `ao.intensity` over 0/1/2 and reads
`aoRT` back with `gl.readRenderTargetPixels`. Saturation and tint statistics are
computed from the captured PNGs with the same `S`/`V` definitions as
`shared/src/art/budget.ts`.

The `?debug=1` hook being there is what made all of this cheap. It is the right
call and it should stay.
