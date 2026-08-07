# M2 — "The look": review, gaps, and proposed changes

**Status:** review of the M2 milestone as specified across `instructions.md`,
`docs/architecture.md` and `docs/art-direction.md`. Nothing is built — `main` and
this branch contain three documents and six reference images. This is a list of
what I would change, add, or settle **before** M2 code exists, in the same spirit
as `architecture.md` §10–12: argue now, don't rewrite later.

Where I computed something it says so. Where I invented a value it is marked
**PROPOSED**. Where I'm not confident about a browser/library fact it says
**VERIFY**.

---

## 0. First, the sequencing problem

M2 as written cannot start, and not only because M0 and M1 don't exist.

| M2 deliverable | Blocked on |
|---|---|
| Full post stack | Nothing. Buildable today. |
| "Greybox map lit properly" | A greybox map. **No document describes the map.** |
| Palette/colour-budget audit | Nothing. Buildable today. |
| The grade, signed off | `architecture.md` §12.8 — the target frame. Unanswered. |
| HUD in the post stack | §12.6 — font licence. Unanswered, and see §3.1 below. |
| Lightmaps | A map that has stopped changing. By definition not M2. |
| "Does the budget hold?" | GPU timer queries — **Chrome/Edge only** (§2.6). Ties to §12.1. |

Half of M2 is blocked on the three asks nobody has answered; the other half is
blocked on nothing at all and is the thing that makes M1 evaluable. So:

**Recommendation 0 — split M2.**

- **M2a — the pipeline.** G-buffer, low-res target, composite, upscale, bloom,
  dither, perf + palette instrumentation, shader warmup, the look lab. No art
  input required, no map required, no font decision required. This is
  `architecture.md` §11.3's "pull a minimal composite into M1", scoped properly
  and given a name. It should land **during M0/M1, not after**.
- **M2b — the look.** GTAO, planar reflections, haze, the graded greybox,
  lightmaps. Blocked on the map and the target frame, and honest about it.

This also fixes a trap in the current order, which is §1.1.

---

## 1. Findings that change the pipeline architecture

These are the ones that are cheap now and structural later. They are ordered by
cost-to-fix-late, matching `architecture.md` §10.

### 1.1 The gun gets signed off at the wrong resolution

`instructions.md` M1: *"don't leave it until I say the gun feels right."*
`instructions.md` M2: the 640×360 internal target arrives.

If M1 runs at native resolution and M2 drops the world to 360p, **the gun that
was signed off is not the gun that ships.** A first-person viewmodel occupying
~30% of screen height gets ~110 vertical pixels at 640×360. That is the entire
fidelity budget for the object the player looks at 100% of the time, and it
changes muzzle-flash readability, shell-casing visibility, sight-picture
legibility and the perceived weight of viewmodel kick — every one of which is an
M1 acceptance criterion.

**Change: the internal-resolution target is an M0 decision, not an M2 one.** Render
at 640×360 with NEAREST upscale from the first grey capsule onward, even with no
post stack at all. It is ~30 lines and it makes every subsequent feel judgement
real. This is a stronger version of `architecture.md` §11.3 and I think it matters
more than the composite does.

### 1.2 One geometry pass with MRT, not two camera passes

The brief's colour-pop pipeline says: render the world to a low-res target, then
render colour-pop objects *on a dedicated camera layer to a second target*.

Two scene traversals has three problems:

1. **Depth.** The second pass must depth-test against the first pass's depth or
   accents will draw through walls. That means sharing a depth attachment across
   two framebuffers and not clearing it — doable in WebGL2, fiddly, and exactly
   the kind of thing that works until someone adds a pass in between.
2. **Draw calls.** A second traversal costs a second set of draws against a ≤200
   budget that currently doesn't say whether post passes count (§4.1).
3. **It doesn't survive contact with GTAO.** AO needs view-space normals, which
   needs a normal buffer, which is a third target anyway.

**Change: define a G-buffer and render opaques once.** PROPOSED layout:

| Attachment | Format | Contents | Bytes @640×360 |
|---|---|---|---|
| RT0 | `RGBA16F` | base lit colour, linear HDR, pre-grade | 1.84 MB |
| RT1 | `RGBA16F` | accent colour (the colour-pop layer), pre-multiplied | 1.84 MB |
| RT2 | `RGBA8` | octahedral view normal (RG) + roughness (B) + material id (A) | 0.92 MB |
| depth | `DEPTH24` texture | sampled by AO, fog, decals, planar clip | 0.92 MB |

**5.5 MB total.** Nothing. WebGL2 guarantees ≥4 draw buffers, so this fits inside
the guaranteed minimum with no fallback path.

The material-authoring convention that follows is the actual deliverable, and it
is why this belongs in M2a and not later: **every material declares which
attachments it writes.** A wall writes RT0+RT2. A muzzle flash writes RT1 only. A
nameplate writes RT1 only. Getting this wrong on material #3 is a five-minute fix;
getting it wrong on material #40 is a week.

Note three categories, not two — the third is the reason the "one pass" rule needs
an exception written down now:

- **Base** — depth-tested, writes RT0+RT2.
- **Accent, depth-tested** — muzzle flash, blood, gear stripes. RT1, tested against
  the shared depth.
- **Accent, depth-ignoring** — the through-wall data-core glow. Deliberately fails
  depth. This *must* be a separate forward pass after the G-buffer, because it is
  the one thing in the game that violates the depth buffer on purpose.

*(three.js API note: this was `WebGLMultipleRenderTargets`; in recent versions it's
`new WebGLRenderTarget(w, h, { count: 4 })`. **VERIFY** against whichever version
gets pinned — this API moved.)*

### 1.3 Blood needs roughness-writing decals, which the renderer doesn't have

`art-direction.md` §4 is emphatic and correct: blood is 1.13:1 against `gunmetal`,
it has no value contrast, and therefore **"spray decals write roughness (dropping
it to ~0.08) as well as colour. The specular highlight is what the eye catches."**

That is a hard renderer requirement and nothing in `architecture.md` accounts for
it. A decal that modifies roughness must be applied to the G-buffer *before*
lighting. In a pure forward renderer that is impossible — you can only do mesh
decals (clipped geometry conforming to surfaces), which are expensive to author,
expensive to update at runtime, and terrible for hundreds of impact marks.

So an art-direction requirement implies a renderer topology, and the two documents
never meet.

**Change: hybrid deferred.** PROPOSED:

```
1. G-buffer pass        opaques → RT0(albedo·ao) RT1(accent) RT2(normal/rough/matid) + depth
2. Decal pass           projected boxes, depth-read, blend into RT2 roughness + RT0
3. AO pass              from depth + RT2 normals
4. Lighting/composite   deferred: few lights, all motivated, + lightmap term
5. Forward pass         transparents, haze, sprites, accents, x-ray cores
6. Post                 grade → fog → dither (internal res) → upscale → grain → CA
```

The deferred base is *unusually* cheap for this game, because the lighting model is
almost trivially simple: monochrome, few lights, mostly baked. And we don't want
MSAA (§1.6 of the brief bans TAA; we're keeping aliasing on purpose), which removes
the main argument against deferred.

I'd rather have this argument now than discover it when the first blood decal
lands on a wall and is invisible.

### 1.4 Lightmaps are one channel, not three

`architecture.md` §10.6 correctly flags lightmap baking as an unbudgeted content
pipeline. It's worse than that in one way and much better in another.

Better: **the world is monochrome and albedo is discarded by the grade
(`art-direction.md` §3). The lightmap is therefore a single-channel irradiance
map, not RGB.** R8 or R16F. That is a 3× texture-memory saving, a much faster
Blender bake (no colour bleed to resolve — you're baking a greyscale AO+bounce
term), and it removes the entire class of "the bake has a colour cast" bug,
because the tint comes from the grade downstream and nowhere else.

Worse: baking requires geometry that has stopped moving, and M2's greybox is by
definition still moving.

**Change:** build the bake tool in M2 but run it on **one frozen "lighting test"
room**, not the whole map. Dynamic AO everywhere else until M3. This gets the tool,
the second-UV-set convention and the glTF export path proven without re-baking
after every greybox iteration.

### 1.5 The dither is in the wrong place in the pipeline

`instructions.md`: *"NEAREST upscale to screen, then dither + grain + subtle
chromatic aberration at the edges."*

Dither after a NEAREST upscale is a bug. At 1440p each internal pixel becomes a 4×4
block; dithering at output resolution stipples a pattern **inside** each chunky
pixel, which is precisely the pixel grid the whole design exists to protect.

**Change:**

| Effect | Where | Why |
|---|---|---|
| Dither | **Internal res, immediately before quantise** | It's a quantisation tool. It has no meaning anywhere else. |
| Grain | Internal res (default), toggle for output res | Grain on-grid reads as part of the image; grain at 1440p reads as a filter over it. Make it a `leva` toggle and look at both. |
| Chromatic aberration | **Output res** | It's a lens artifact. It belongs to the glass, not the world. |
| Vignette / scanline, if any | Output res | Same reason. |

### 1.6 There is no stated quantisation step, so "dither" currently dithers to nothing

Related and more fundamental. `art-direction.md` §2 defines a nine-step luminance
ladder. §3 defines a continuous grade. **Nothing anywhere says the frame is
posterised to that ladder.** If it isn't, the ramp is a UI palette and nothing
more, an 8-bit framebuffer barely bands, and there is nothing for the dither to do.

This is a load-bearing, unanswered look question:

- **Posterised**, e.g. to 16–32 luminance steps with ordered/blue-noise dither: hard
  ink-drawing look, matches `ghost in the shell bot.jpg`'s two-tone character,
  dither becomes essential and load-bearing.
- **Continuous**: photographic, smoother, dither becomes a mild anti-banding
  measure and stops being a stylistic feature.

I lean posterised — `ghost in the shell bot.jpg` measures 46.6% above V=0.85 and
28.5% below V=0.10 with nearly empty midtones, which *is* a posterised tone curve —
but this is the target-frame question (§12.8) in a specific, answerable form.
**Ask it that way and it may be easier to answer than "which grade do you want".**

One consequence, computed: on a posterised base, walls snap to exact ramp values
and lose the local variation that would otherwise give the eye an edge to catch.
`blood.fresh` (L=0.0812) then sits **1.123:1** from the nearest ramp step
(`gunmetal`, L=0.0668) on a perfectly flat field. That is the worst case for blood
that exists. It doesn't change the conclusion in `art-direction.md` §4 — it makes
it more urgent.

### 1.7 The HUD has no home in the pipeline, and 640×360 kills the typography

Nobody has said whether the HUD renders at internal resolution or at output
resolution. Both answers are bad as stated. Computed cap heights at 640×360:

| Element | % of height | Cap height @640×360 |
|---|---|---|
| Small tracked caption (per `ui.jpg`) | 1.4% | **5.0 px** |
| Medium face | 2.2% | **7.9 px** |
| Large number (ammo, timer) | 4.5% | **16.2 px** |

Latin caps read down to ~5px. **Japanese glyphs need a 10–12px cell minimum** — the
established JP bitmap fonts sit at 8px (Misaki), 10–12px (k12x10, PixelMplus). So
at internal resolution the reference's JP typography is not merely expensive, it is
*geometrically impossible* at caption size and marginal at heading size.

At output resolution, you get crisp vector text sitting on chunky pixel art, which
is a different game's UI.

**Change (PROPOSED): render the HUD at output resolution using a bitmap font
integer-upscaled by the world scale factor S.** S = 4 at 1440p, 3 at 1080p, 2 at
720p. Author glyphs once at 6px and 12px cells; they render at 24/48px at 1440p and
18/36px at 1080p. Always on-grid, always crisp, never resampled, works at every
output resolution, and the artist works in world pixels. Stroke widths and frame
geometry quantise to S as well, which is what makes `ui.jpg`'s "everything shares
one stroke width" vocabulary survive.

**This changes the blocking ask in `architecture.md` §12.6.** The request is no
longer "a condensed technical face at two weights, licensed for web embedding, with
a JP glyph set" — a genuinely expensive and awkward thing to source. It is **a
pixel/bitmap font at two cell sizes**, where permissively licensed JP options
already exist. That is a much smaller ask and it may unblock M2b outright. I'd
still want the licences checked rather than assumed (**VERIFY**), but this is the
one finding here that removes a blocker rather than adding one.

---

## 2. Bugs and gaps in the M2 spec as written

### 2.1 Haze is called mandatory and is absent from M2

`art-direction.md` §6: *"Haze is mandatory, not decoration. With no colour and a
compressed dark end, atmospheric perspective is the primary depth cue. Budget for
it as a feature, not a polish item."*

`instructions.md` M2: *"low-res target, GTAO, SSR, colour-pop composite, bloom,
dither, grain."* No fog. No haze. No god rays.

The document that decides the look says atmospheric perspective is *the* primary
depth cue given the crushed dark end (§2: bottom three ramp steps are within
1.3:1), and the milestone that builds the look omits it. This is the largest plain
omission in M2.

**Change: add to M2.** Analytic exponential height fog costs essentially nothing —
you already have depth, and it folds into the fused composite shader (§4.1) as a
handful of instructions. God rays are the expensive part; do them as a screen-space
radial blur gated to a small set of designated shaft emitters, not a general
froxel volume. Budget the radial pass, not the volumetric.

### 2.2 The colour budget as written will fail on the game's most important frame

`art-direction.md` §5: *"Budget: accent pixels ≤3.0% of frame. Fail the frame above
5%."*

The reference measurements (2.61% for the trailer, 7.62% for the counterexample)
were taken on **final frames** — post-bloom, post-everything. So the audit must
measure the final frame too. Which means **bloom radius and intensity are colour-
budget parameters**, not merely aesthetic ones: an additive bloom halo around a
muzzle flash creates accent-classified pixels that didn't exist in the accent
target.

And then: a two-frame muzzle flash filling the screen with hot amber *should*
exceed 5%. That's the muzzle event working. A per-frame hard fail turns the best
frame in the game into a CI failure, and a CI check that fails on correct behaviour
gets disabled within a week.

**Change (PROPOSED):**

| Rule | Threshold | Measured over |
|---|---|---|
| Sustained coverage | ≤3.0% | mean over a fixed camera sweep |
| Peak coverage | ≤5.0% | **95th percentile**, not max |
| Transient allowance | up to 12% | permitted for ≤3 consecutive frames |
| Absolute ceiling | 15% | any single frame, hard fail |

Numbers are PROPOSED and want a tuning pass against the first real gunfight — but
the *shape* (percentile + transient allowance, not per-frame max) is the point.

Second-order: grain applied after the composite pushes borderline pixels across the
S>0.45 ∧ V>0.45 threshold and makes the measurement jitter frame to frame. Measure
before grain, or give the threshold hysteresis. A flaky metric is a discarded
metric.

### 2.3 Measure coverage on the GPU, and read it back asynchronously

The obvious implementation of the coverage counter — `readPixels` on the accent
target — stalls the pipeline and will cost more than several of the effects it is
measuring.

**PROPOSED:** threshold the accent target to a 1/0 mask, generate mips, read the
1×1 level (which *is* the mean coverage), and fetch it with a fence +
`getBufferSubData` one frame late. One readback every 30 frames. Cost is
indistinguishable from zero and it never blocks.

Then the important bit, which is the project's own "one implementation" rule
applied here: **the CI check and the perf-HUD readout must call the same function.**
Otherwise the number in the HUD and the number in CI disagree and nobody trusts
either.

### 2.4 The CI palette audit needs a renderer, and Playwright is the answer

`art-direction.md` §5 asks for a CI check that renders the greybox from fixed
camera positions and asserts the budget. Bun has no WebGL2. Headless-gl is WebGL1
and unmaintained.

**PROPOSED:** Playwright + Chromium, which this environment already has installed.
Load the client at a `/audit` route, drive it through a committed
`tools/cameras.json`, screenshot, and run the same TS measurement module the HUD
uses. Roughly the same harness that `architecture.md` §8's "adding a weapon touches
only config" test is for — a cheap check that enforces a rule nobody can enforce by
discipline.

**Addition, nearly free once that exists:** the same harness gives you **golden-image
regression tests for the grade**. Six hex constants (§3) define the entire look; a
tolerance-based image diff catches "someone nudged `SHADOW_TINT`" the same day
rather than three weeks later. For a project whose whole thesis is palette
discipline, this is worth more than it sounds.

### 2.5 M2 has a perf acceptance test and no look acceptance test

*"This is where we find out if the budget holds"* is a performance criterion. There
is no stated way to know whether the **look** is achieved, which makes M2 the only
milestone with no pass condition — and it's the milestone about subjective quality.

**Addition:** the references already contain one, for free. `ghost in the shell
bot.jpg` measures 46.6% of pixels above V=0.85 and 28.5% below V=0.10 with nearly
empty midtones. That's a tone-distribution fingerprint.

**PROPOSED M2 look acceptance test:** from the fixed camera set, the frame's
luminance histogram must fall within a stated tolerance of a target distribution,
and accent coverage must satisfy §2.2. Publish the histogram in the look lab
(§3.1) as a live overlay against the reference curve.

This is *not* a claim that a matching histogram means it looks good. It's a claim
that a badly mismatched histogram means it doesn't, which is a useful thing to
catch automatically — and it turns "which of two defensible grades do you want"
(§12.8) into a question the reference images can partly answer themselves.

### 2.6 The GPU frame budget is only measurable on Chrome

`instructions.md` sets ≤8ms GPU frame. Measuring GPU time in WebGL2 requires
`EXT_disjoint_timer_query_webgl2`. Chrome/Edge expose it; Firefox has it disabled
by default for side-channel reasons; Safari does not implement it. (**VERIFY** —
this has moved before and may move again.)

So "does the budget hold?" is answerable on Chrome and *inferable* elsewhere from
frame time alone. That's fine, but it should be stated, and it is another concrete
input to the still-unanswered browser-matrix question (§12.1). The rest of that
cost list, for whoever answers it:

| Feature | Chrome | Safari | Notes |
|---|---|---|---|
| GPU timer queries | yes | no | the ≤8ms budget becomes unverifiable |
| MRT + `RGBA16F` + depth texture | fine | **VERIFY** | Metal-backed WebGL2 has had bugs in this combination |
| `OES_texture_float_linear` (tier-3 particles) | yes | **VERIFY** | half-float linear is core in WebGL2; *full* float linear is not |
| `KHR_parallel_shader_compile` | yes | **VERIFY** | affects §2.7 only, not correctness |
| WebAudio `latencyHint` behaviour | predictable | differs | M1 concern, listed for completeness |

None of this is a reason to pick Chrome-only. It's the actual bill, which is what
was asked for.

### 2.7 Shader warmup needs an enforcement mechanism, not just a warmup pass

`architecture.md` §10.2 is right that the first muzzle flash of a session hitches
100–400ms and that it will happen mid-gunfight. The fix as stated ("a warmup pass
during map load") is necessary and insufficient, because the permutations that
matter are the ones that don't exist at load time — the muzzle flash with its
specific defines, the impact decal, the blood material.

**Addition (the cheap half):** in dev builds, log a warning whenever a program is
compiled after the loading screen is dismissed. Three lines around the compile
call. That converts "we remembered to add it to the warmup list" from a convention
into a thing that tells you. Same pattern as the §8 weapon test and the §10.10
transform assertion — this project already believes in this and should apply it
here.

`renderer.compileAsync(scene, camera)` covers the load-time half.

### 2.8 There is no universal quality step up from 640×360

`art-direction.md` §7 says 512×288 is "the only other integer option at 1440p". I
computed the full ladder against all four common outputs (`w % iw == 0`,
`h % ih == 0`, and equal scale factors):

| Internal | 720p | 1080p | 1440p | 2160p |
|---|---|---|---|---|
| 768×432 | — | — | — | 5× |
| **640×360** | **2×** | **3×** | **4×** | **6×** |
| 512×288 | — | — | 5× | — |
| 480×270 | — | 4× | — | 8× |
| 384×216 | — | 5× | — | 10× |
| **320×180** | **4×** | **6×** | **8×** | **12×** |

640×360 and 320×180 are the only rungs exact everywhere (mathematically: internal
width must divide gcd(1280,1920,2560,3840) = 640, at 16:9). **512×288 is exact at
1440p and at nothing else** — including 1080p, which is where most players are.

So the `leva` control "that only offers integer divisors" (§7) can offer exactly
one step down and **no step up**. If a higher-fidelity mode is ever wanted, it
requires accepting non-integer scaling at some resolutions, or rendering at
640×360 and cropping. Worth knowing before someone promises a quality slider.

---

## 3. Additions I'd make

### 3.1 The look lab — `/look`, sibling to `/feel`

The single highest-value addition, and the most obviously missing one. M1 gets a
feel lab with `leva` on every gun constant, on the correct principle that you
cannot tune what you cannot see changing. M2 has strictly more constants than M1
and no equivalent.

**PROPOSED contents:**

- `leva` on every post constant: `SHADOW_TINT`, `HIGH_TINT`, crossover curve,
  posterisation step count, dither pattern + strength, bloom threshold/radius/
  intensity per source, fog density + height falloff, AO radius/intensity/sample
  count, grain, CA, internal resolution (integer divisors only, per §2.8).
- **Camera bookmarks** — the same `tools/cameras.json` the CI audit uses, so what
  you tune is what CI measures.
- **Live accent-coverage meter** with the §2.2 thresholds drawn on it.
- **Live luminance histogram** against the reference curve (§2.5).
- **Split-screen A/B against a reference image**, with a wipe. The moment §12.8's
  target frame arrives, this is where it gets used.
- **Pass isolation** — view any single G-buffer attachment or intermediate target
  full-screen. You will spend more time in this than in all the sliders combined.
- **Export current settings as JSON**, so a tuning session ends in a commit rather
  than in a screenshot of some sliders.

The project's stated working style is "when a number can be measured, measure it."
This is that principle applied to the half of the game that currently has no
instrument.

### 3.2 `docs/render-pipeline.md`

`architecture.md` gave the network protocol byte-level treatment because it's a
coupling point. **The G-buffer layout and pass order are the coupling point for
every piece of art content in the game** and currently have two paragraphs across
two documents.

Same treatment: pass order, target formats, what each material is allowed to write,
where the grade sits relative to tonemapping, the exact composite equation, and the
resolution of every intermediate. Write it in M2a, before there are forty materials
whose conventions have to be reverse-engineered.

### 3.3 `docs/map-language.md`

M2 says "greybox map lit properly". No document describes the map, and the lighting
rules in `art-direction.md` §6 are **constraints on level geometry**, not just on
lights. You cannot light a greybox properly if it wasn't built to be lit that way.

At minimum:

- Every readable figure needs a value-separated backdrop → **backdrop planes at
  `slate` or below**, as a geometry rule, not a lighting note.
- Rim light is the only separation channel (§2) → **every combat space needs a light
  source behind the likely approach vector**. That is a layout constraint.
- Planar reflections need one dominant floor plane per space (§3.4) → **wet floors
  are a designed feature at designed heights**, not a material anyone can apply.
- Sightline lengths are a **network** budget (`architecture.md` §10.9), so the map's
  long lines are constrained by KB/s and not only by design taste.
- Vertical density + the 12-minute timer implies a traversal-time budget between
  extraction zones that nobody has computed.

The map is the single largest unspecified asset in the project, it lands across
M2/M3, and it is the most likely schedule surprise.

### 3.4 Planar reflection rules, before wet floors spread

`architecture.md` §11.1's swap of SSR → planar reflections is right (SSR without
temporal accumulation at 360p will boil, and can't reflect off-screen geometry in
tight interiors, which is most of this map). But planar has its own failure mode:
**each reflective plane is another full scene traversal.**

**PROPOSED constraints:**

- **One active reflection plane per view**, selected as the largest visible planar
  surface. Not per-material, not per-object.
- Reflection pass at **320×180** (half internal), rendering only a designated
  `reflection` layer with coarse LOD.
- The reflection **must be graded with the identical shader** as the main pass, or
  reflections read as a different material and the illusion dies instantly.
- Floors at multiple heights in one space break it → that's a map rule (§3.3),
  which is why these two sections need to be written together.
- Fallback when no plane qualifies: blurred cubemap. Decide now; don't discover it.

### 3.5 Aggressive LOD, because 360p pays for it

Nothing anywhere mentions LOD, instancing conventions, or occlusion culling, and
the map is described as "dense" and "vertical" against a ≤200 draw call budget.

The unexploited saving: **at 640×360, geometric detail below ~2 output pixels is
invisible, so LOD transitions can happen roughly 2× closer than instinct says.**
Nobody will take that saving unless it's written down as a rule with a number.

Also: a vertical map of connected rooms is close to ideal for **portal/cell
visibility**, and the cell graph can be shared with the network AoI culling in
`architecture.md` §5.3 — which is already required and is already the only
anti-wallhack the client gets. One spatial structure, two consumers, both of them
mandatory. That's worth designing once rather than twice.

### 3.6 A "worst case frame" scene

Both budgets (perf and colour) need a defined worst case or they're measuring
whatever the tester happened to be looking at: 8 players firing simultaneously,
particle cap saturated, in the map's longest sightline, with the reflection plane
visible. Commit it as a scene, point CI at it, and both numbers become meaningful.

### 3.7 Commit the measurement scripts

`art-direction.md` §10 offers: *"Scripts are reproducible; say the word and I'll
commit them under `tools/`."* Say the word. §2.3's HUD readout and §2.4's CI check
both need to reproduce those numbers exactly, and right now the only copy of the
method is a paragraph of prose.

---

## 4. Perf budget amendments

### 4.1 Post passes need their own budget line

≤200 draw calls doesn't say whether post passes count. Count the naive stack:
G-buffer (N), decals (M), reflection traversal (K), AO, AO blur, lighting,
composite, bloom downsample ×6, bloom upsample ×6, dither, upscale, grain, CA ≈
**20 fullscreen draws before any geometry**.

At 640×360 the fill cost of that is trivial. The cost is CPU: 20 framebuffer binds
and state changes per frame, against a ≤4ms CPU budget that also has to run the
sim, prediction, reconciliation and interpolation.

**PROPOSED additions to the budget:**

| Budget | Value | Rationale |
|---|---|---|
| Post passes | **≤10** | fuse grade + fog + posterise + dither into one shader; Kawase/dual-filter bloom instead of a full mip chain |
| Post GPU time | **≤2.5ms of the 8ms** | leaves 5.5ms for geometry, which is where it should go |
| Draw calls | ≤200, **excluding post** | state it either way, but state it |
| Live particles | hard cap, HUD-visible | already in `instructions.md`; needs an actual number |

`postprocessing`'s whole selling point is merging effects into a single shader,
which is exactly right for the fused composite. But it assumes it owns the render
target chain and defaults to full resolution. **Use it for the effect merge; own
the G-buffer and the low-res target yourself.** Don't try to make `EffectComposer`
drive the base pass. And pin the version — it moves.

### 4.2 Two small implementation traps

**Pixel snapping.** `art-direction.md` §7 correctly describes it as projection-matrix
jitter. The obvious wrong implementation is `camera.position.round()`, which
quantises the camera transform and therefore quantises *aim* — at 640×360 that's a
visible step in where your shots go. Snap the projection, never the camera. Worth
one sentence in the code comment, because the wrong version is the one that occurs
to you first.

**Tonemapping and the grade.** I checked the §3 grade shader against the §2 ramp
and **it reproduces every step within ±2/255** — the documents are consistent, which
is worth stating since most of this review is complaints. The R channel first
exceeds 1.0 at linear luma ≈0.94, so the whole ramp including `flare` (0.912) is
safe. The clipping domain is therefore emissive-only: muzzle flash, tracers, cores.

Two rules follow: **apply the split-tone before the tonemap** (grade a clipped value
and the warm highlight quietly becomes neutral), and **do not use ACES** — it
applies its own hue shifts and will fight six hand-measured constants. Exposure +
Reinhard, or exposure + clamp. Convert to sRGB exactly once, at the very end.

---

## 5. Revised M2 scope

### M2a — the pipeline (no art input required; land it around M0/M1)

1. 640×360 internal target + NEAREST upscale, integer-divisor `leva` control (§1.1, §2.8)
2. MRT G-buffer + the material-writes convention (§1.2)
3. Composite: grade → fog → posterise+dither, fused, one shader (§1.5, §1.6, §2.1)
4. Bloom, dual-filter, thresholded from accent + high-luma base (§4.1)
5. Accent-coverage counter, GPU-side, async readback (§2.3)
6. Luminance histogram readout (§2.5)
7. `r3f-perf` + project-specific counters (§2.6)
8. Shader warmup + the post-load compile warning (§2.7)
9. The look lab (§3.1)
10. Playwright audit harness + `cameras.json` + golden images (§2.4)
11. `docs/render-pipeline.md` (§3.2)

### M2b — the look (blocked; say so out loud)

12. GTAO, fixed sample rotation keyed to the pixel grid (`architecture.md` §11.2)
13. Planar reflections under §3.4's constraints
14. Decal pass with roughness writes (§1.3)
15. Lightmap bake tool, proven on one frozen room (§1.4)
16. God rays / light shafts (§2.1)
17. The greybox, lit — needs `docs/map-language.md` (§3.3)
18. HUD in the pipeline — needs the font decision (§1.7)
19. Grade sign-off — needs the target frame (§12.8)

### M2 exit criteria (PROPOSED — currently there are none)

- Worst-case scene holds ≤8ms GPU / ≤4ms CPU at 1440p on the reference GPU
- Accent coverage passes §2.2 across the full camera sweep
- Luminance histogram within tolerance of the target distribution (§2.5)
- Zero shader compiles after the loading screen (§2.7)
- Golden images committed and diffing clean (§2.4)
- The gun still feels right at 640×360 — i.e. M1's sign-off survives contact with
  M2. If §1.1 is adopted this is free, because it never happened at any other
  resolution.

---

## 6. What this adds to the blocking list

`architecture.md` §12 has three unanswered M2 asks. Two of them change shape:

| §12 ask | Status after this review |
|---|---|
| 6. Font licence | **Reduced.** With §1.7's bitmap-font-at-2-cell-sizes approach the ask becomes far smaller and permissively licensed JP pixel fonts exist. Needs a licence check, not a licence purchase. |
| 7. Data-core reference | Unchanged. Still the one accent with no grounding. |
| 8. The target frame | **Sharper.** §1.6 turns part of it into a yes/no: *is the base posterised or continuous?* That may be answerable without an image. |

New questions, all M2a-blocking and none of which need an asset:

1. **Posterised or continuous?** (§1.6) The single biggest look decision still open.
2. **Deferred-hybrid, or forward + mesh decals?** (§1.3) Blood's readability depends
   on roughness-writing decals; the answer determines the renderer topology.
3. **HUD at output resolution with an upscaled bitmap font?** (§1.7) Changes the
   font ask.
4. **Does ≤200 draw calls include post passes?** (§4.1)
5. **Is the 640×360 target adopted for M0/M1, not M2?** (§1.1) I think this one
   matters most and it costs the least.

---

## 7. What I'd push back on hardest, if you only read one thing

Three items, in order:

1. **§1.1 — move 640×360 to M0.** Cheapest change in this document and it protects
   the milestone the brief itself calls the most important one. Every other finding
   here can be deferred; this one has a deadline, and the deadline is M1 sign-off.
2. **§1.3 — blood needs roughness-writing decals, and the renderer as designed can't
   do them.** An art-direction requirement that implies a renderer topology, in a
   place where the two documents never meet. Cheap now, structural later.
3. **§2.5 — M2 has no look acceptance test.** It is the milestone about subjective
   quality and it is the only one with no pass condition. The references hand you a
   partial one for free; take it.
