# Steel Shadow — Art Direction

**Status:** derived from `reference/`, measured not eyeballed. Every hex, ratio and
percentage below was computed from the supplied images (method in §9). Where I had
no reference and had to invent a value it is marked **PROPOSED**.

---

## 1. What the references actually say

I measured all six. They do not all point the same direction, and two of them are
arguing with the brief. Read this table before the palette section.

| Reference | What to take from it | What to ignore |
|---|---|---|
| `ghost in the shell bot.jpg` | **The tonal model.** Saturation is literally 0.000 across every pixel. 46.6% of the image is above V=0.85, 28.5% is below V=0.10, and the midtones are nearly empty. Two-tone ink art with a thin ramp between. | Nothing — this is the purest statement of the look. |
| `ui.jpg` | **The HUD.** Pure `#000000` ground (89.3% of frame), one ink value, 4.6% ink coverage. Ink is `#E8E8D0` — H=60.0°, S=0.078, V=0.93. Frame/bracket vocabulary, mixed JP/EN typography, glyphs built from the same stroke width as the type. | — |
| `marathon-season-2-cinematic-trailer.webp` | **The colour-pop proof.** 70% of the frame below V=0.10, one ember source at H=0–15°, S=0.93. 2.61% of the frame is saturated. This is how much colour is enough. | Its red is an *ember*, not blood. |
| `2026_Marathon_S2_Launch_Press_Kit...jpg` | **The muzzle/hot-emissive ramp**, H=15→60° running `#874413` → `#B3781E` → `#D7BA3B` → peak `#FAE05C`. Silhouette-first staging; the foreground character is a pure black cutout. | Its orange enemy fill is a gameplay-readability hack, not our palette. |
| `138165.webp` | **The shadow cast.** Mids and shadows sit at H=190–195°, and the cool bias is real: R−B = −11 in mids, −46 in highlights. Max luminance in the entire image is 0.458. | Its cyan is the *subject*, not a grade. Don't tint the whole world this hard. |
| `Marathon.webp.fps.shooter.jpg` | **The weapon-as-object language**: chunky pixel readouts physically on the gun, a pixel glyph in the sight, stencilled alphanumerics. Take the viewmodel design, take the pixel-display idea. | **Its colour.** 7.62% of the frame is saturated, split blue/lime. This is the game we are explicitly not making. It is in the folder as a counterexample. |

**The one-line synthesis:** `ghost in the shell bot.jpg` decides the tone curve,
`ui.jpg` decides the HUD, the trailer decides the colour budget, and the press kit
decides what hot things look like. The FPS screenshot decides only what the gun
looks like as an object.

---

## 2. Base palette — the ramp

Not a hue. A **neutral luminance ladder with a split-tone applied**, cool at the
bottom and warm at the top. This is one shader operation, not a set of authored
colours (§3), but these are the values it produces and the values UI should use.

| Token | Hex | Rel. luminance | R−B | Contrast vs `void` |
|---|---|---|---|---|
| `void` | `#040506` | 0.0015 | −2 | 1.00:1 |
| `pitch` | `#0D0F11` | 0.0047 | −4 | 1.06:1 |
| `slate` | `#191C1E` | 0.0112 | −5 | 1.19:1 |
| `iron` | `#2C3033` | 0.0290 | −7 | 1.53:1 |
| `gunmetal` | `#454A4C` | 0.0664 | −7 | 2.26:1 |
| `steel` | `#666B6D` | 0.1447 | −6 | 3.78:1 |
| `ash` | `#929592` | 0.2953 | −0 | 6.71:1 |
| `bone` | `#C9C9BF` | 0.5799 | +11 | 12.24:1 |
| `flare` | `#F8F5E5` | 0.9123 | +19 | 18.69:1 |

`bone` is the ramp step that matches `ui.jpg`'s measured ink (`#E8E8D0`, H=60.0°,
S=0.078) one stop down. `flare` is the ink value itself, reserved for the two
loudest HUD numbers.

### The dark end is not separable — plan around it

| Pair | Contrast |
|---|---|
| `void` → `pitch` | **1.06:1** |
| `pitch` → `slate` | **1.12:1** |
| `slate` → `iron` | **1.29:1** |
| `iron` → `gunmetal` | 1.47:1 |
| `gunmetal` → `steel` | 1.67:1 |
| `steel` → `ash` | 1.77:1 |
| `ash` → `bone` | 1.82:1 |
| `bone` → `flare` | 1.53:1 |

The bottom three steps are within 1.3:1 of each other. After dither and grain they
are the same colour. **Nothing gameplay-relevant may be encoded in the difference
between `void`, `pitch` and `slate`.** This is not a defect to fix — the references
are crushed exactly this way (70% of the trailer is below V=0.10) — but it dictates
the lighting rule in §5: **figures separate from backgrounds by rim light and
silhouette, never by shadow detail.** If you find yourself lifting the black point
so a player can see into a corner, you have broken the look; put a motivated light
there instead.

Working range for readable geometry is `iron` → `flare`, seven steps. Treat
everything below `iron` as silhouette.

---

## 3. The grade, as a shader

Do not author the tint per-asset. The base pass is graded once:

```glsl
// after the desaturate step, before composite
const vec3 SHADOW_TINT = vec3(0.82, 0.98, 1.12);  // cool  — from 138165.webp
const vec3 HIGH_TINT   = vec3(1.06, 1.03, 0.88);  // warm  — from ui.jpg ink

float luma = dot(linearColor, vec3(0.2126, 0.7152, 0.0722));
float t    = smoothstep(0.0, 1.0, pow(luma, 1.0 / 2.2));
vec3  out_ = luma * mix(SHADOW_TINT, HIGH_TINT, t);
```

Two `leva` constants (`SHADOW_TINT`, `HIGH_TINT`), one crossover curve. The entire
"black-and-white photograph developed slightly wrong" effect is these six numbers.
Everything upstream of this is neutral.

Consequence for content: **albedo is thrown away here.** Author flat mid-grey
albedos (`#808080` linear-ish) and put the budget in normal and roughness, as the
brief says. A texture artist who spends a week on albedo variation has wasted a
week — the grade will delete it.

---

## 4. The five accents

Measured from the references and value-matched to the ramp. These bypass the
desaturate and are composited from the colour target.

| Token | Hex | H | S | V | Rel. lum | vs `void` | Source |
|---|---|---|---|---|---|---|---|
| `muzzle.core` | `#FFF6DC` | 45° | 0.14 | 1.00 | 0.923 | 18.91:1 | press-kit peak `#FAE05C`/`#F5D681`, pushed to near-white |
| `muzzle.mid` | `#FFCE5B` | 42° | 0.64 | 1.00 | 0.662 | 13.82:1 | press-kit H30–45 band, S=0.85 V=0.70 |
| `muzzle.outer` | `#B3781E` | 36° | 0.83 | 0.70 | 0.231 | 5.46:1 | press-kit H15–30 mean `#874413` → H30–45 mean `#B3781E` |
| `tracer` | `#FFDF8C` | 43° | 0.45 | 1.00 | 0.759 | 15.72:1 | interpolated core↔mid |
| `blood.fresh` | `#9E1C0B` | 7° | 0.93 | 0.62 | 0.081 | 2.55:1 | trailer H0–15 mean, S=0.93 V=0.62 |
| `blood.pool` | `#4C1510` | 5° | 0.79 | 0.30 | 0.021 | 1.38:1 | trailer dominant pop cluster (57.5% of pop pixels) |
| `team.cyan` | `#48A6B4` | 188° | 0.60 | 0.71 | 0.320 | 7.18:1 | `138165` peak `#487A84`, lifted one stop |
| `team.orange` | `#C4703C` | 23° | 0.69 | 0.77 | 0.237 | 5.57:1 | press-kit peak `#E2A26E`, darkened one stop |
| `core.green` | `#5BE39A` | 148° | 0.60 | 0.89 | 0.595 | 12.53:1 | **PROPOSED** — no reference supplied |
| `core.green.xray` | `#1E5F42` | 153° | 0.68 | 0.37 | 0.089 | 2.69:1 | **PROPOSED** — core seen through geometry |

The muzzle flash is a *three-stop ramp*, not one colour: near-white core, saturated
amber mid, dark amber outer. A single-colour flash is the most common way this look
fails. The press kit shows the ramp clearly and it is the whole reason its fire
reads as hot rather than orange.

### Blood is the accent that doesn't work, and you need to know that now

Contrast of each accent against the ramp step it will most often land on:

| Accent | vs `iron` | vs `gunmetal` | vs `ash` |
|---|---|---|---|
| `muzzle.core` | 12.32:1 | 8.36:1 | 2.82:1 |
| `muzzle.mid` | 9.01:1 | 6.11:1 | 2.06:1 |
| `tracer` | 10.25:1 | 6.95:1 | 2.34:1 |
| `core.green` | 8.17:1 | 5.54:1 | 1.87:1 |
| `team.cyan` | 4.68:1 | 3.17:1 | 1.07:1 |
| `team.orange` | 3.63:1 | 2.46:1 | 1.21:1 |
| **`blood.fresh`** | **1.66:1** | **1.13:1** | 2.63:1 |
| **`blood.pool`** | **1.11:1** | 1.64:1 | 4.86:1 |
| `core.green.xray` | 1.75:1 | 1.19:1 | 2.49:1 |

Deep arterial red is *dark*. At luminance 0.081 it is 1.13:1 against a mid-grey
wall — invisible in value, carried only by hue, on a screen where the player's eye
has been trained by everything else to read value. Three consequences:

1. **Blood must be sold by wetness, not colour.** Spray decals write roughness
   (dropping it to ~0.08) as well as colour. The specular highlight is what the
   eye catches; the red is confirmation.
2. **Blood must be sold by motion.** The spray particle at the moment of impact is
   the hit feedback; the decal is just residue.
3. Never make blood the *only* channel for "you hit someone". The hitmarker and
   the audio ping carry that. Blood is flavour, and it will be missed at range.

Same applies to `core.green.xray` at 1.19:1 against `gunmetal` — the see-through-walls
core glow needs additive compositing and a pulse, or it will simply not be visible
against a lit wall. See §8 for why I think that feature is a mistake anyway.

### Team colours are 1.07:1 against `ash`

`team.cyan` vs `ash` is 1.07:1 and `team.orange` vs `ash` is 1.21:1. Nameplates and
squad indicators **must** carry a `void`-side outline or a dark plate; they cannot
sit as bare coloured text on a lit surface. One-pixel `#040506` outline at 640×360
internal resolution is enough and matches the `ui.jpg` vocabulary.

---

## 5. Colour budget — the hard rule

Measured share of frame at S>0.45 and V>0.45:

| Reference | Saturated share | Verdict |
|---|---|---|
| `138165.webp` | 0.04% | works |
| `marathon-s2-trailer` | 2.61% | works |
| `marathon-s2-press-kit` | 2.05% | works |
| `Marathon.webp.fps.shooter` | **7.62%** | reads as a colour game |
| `ui.jpg` ink coverage | 4.62% at L>0.6 | (monochrome, for scale) |

**Budget: accent pixels ≤ 3.0% of frame. Fail the frame above 5%.**

This is testable and should be tested. Add a debug readout to the perf HUD that
counts colour-target coverage per frame, and a CI check that renders the greybox
map from a fixed set of camera positions and asserts the budget. The palette
discipline in the brief is the entire look, and "a sixth colour is a bug" is only
enforceable if something is actually counting. Cheap to build in M2, impossible to
retrofit once there are three weapons and two enemy types.

---

## 6. Lighting rules

- **Silhouette first.** In the press kit the foreground character is a near-black
  cutout with two amber specular hits. In `138165` the entire foreground is
  below V=0.10. Compose so every readable figure has a value-separated edge
  against whatever is behind it — that is the *only* separation channel that
  survives §2's crushed dark end.
- **Rim light is the separation mechanism, not fill.** Hard, narrow, high-contrast.
  It is what makes a `pitch`-value figure legible against a `slate` wall when the
  two are 1.12:1 apart.
- **Few lights, all motivated.** Emissive signage, vault interior spill, drone eyes.
  The press kit runs three practical sources for the whole shot.
- **Haze is mandatory, not decoration.** Every reference uses volumetric depth to
  separate planes. With no colour and a compressed dark end, atmospheric
  perspective is the primary depth cue. Budget for it as a feature, not a polish
  item.
- **Wet floors.** See §7 — I want to change how these are done.
- Baked lightmaps for static geometry, dynamic only for muzzle flash, tracers,
  cores, drone eyes.

---

## 7. Resolution, pixel fidelity, and one pipeline change

### 640×360 is exactly right, and here is the confirmation

| Output | Scale from 640×360 | Integer? |
|---|---|---|
| 1280×720 | 2.000× | yes |
| 1920×1080 | 3.000× | yes |
| **2560×1440 (target)** | **4.000×** | **yes** |
| 3840×2160 | 6.000× | yes |

640×360 is an exact integer divisor of every common output resolution including
the 1440p target. NEAREST upscale is therefore perfectly crisp with no resample
shimmer at any of them. Keep this. If you ever need a quality step up, `512×288`
(1/5) is the only other integer option at 1440p; `853×480` and `426×240` are not
integer and will shimmer. Put the internal resolution behind a `leva` control that
only offers integer divisors.

### Pixel snapping — smaller win than the brief assumes

Snapping the low-res target to the pixel grid fixes crawl on *translating* cameras.
A first-person camera spends most of its time *rotating*, and rotation resamples
every pixel regardless of snap. Implement it (it's ~5 lines of projection-matrix
jitter and it does help while walking) but do not expect it to solve shimmer.
The real anti-shimmer tools here are the integer scale above, hand-authored mips
on anything with high-frequency detail, and keeping normal maps below Nyquist at
360p — which is much lower detail than artists will instinctively author.

### No TAA — agreed, and it costs more than the brief accounts for

See §8, item 1.

---

## 8. Rarity without colour

The brief asks for this to be solved before the item UI is built. Proposal:
rarity reads on **three simultaneous channels** — fill luminance, frame weight, and
corner treatment — so it survives both the dither and a colourblind player.

| Rarity | Fill | Stroke | Weight | Stroke/fill | Fill vs `void` | Corner treatment |
|---|---|---|---|---|---|---|
| Common | `#23282D` | `#6E7276` | 1px | 3.07:1 | 1.37:1 | bracket corners only, no full frame |
| Standard | `#2B3136` | `#8A8E90` | 1px | 3.98:1 | 1.55:1 | full frame, square corners |
| Rare | `#333A40` | `#A8AAA6` | 2px | 4.93:1 | 1.77:1 | double frame, 1px gap |
| Prototype | `#3D454B` | `#CFCEC4` | 2px | 6.17:1 | 2.09:1 | double frame + 4 corner ticks |
| Blackbox | `#474F56` | `#E8E8D0` | 3px | 6.70:1 | 2.45:1 | double frame + ticks + notched corners |

Adjacent-step separation is weak by design: minimum **1.13:1 on fill**
(`common`→`standard`) and **1.27:1 on stroke** (`prototype`→`blackbox`). End to end
it is only 1.78:1 on fill and 3.90:1 on stroke. That is deliberate — the frame
geometry does the heavy lifting and luminance is a supporting cue, because five
distinguishable luminance steps in the `slate`→`gunmetal` band do not exist (§2).

Two consequences follow, and they are the reason to settle this before building the
item UI:

- **A single tile in isolation does not communicate rarity.** 1.13:1 is invisible
  without a neighbour. Rarity is read by *comparison in a grid* — which is exactly
  how an inventory is used, so this is acceptable, but it means the loot ping, the
  ground-item prompt, and the death-screen summary cannot rely on fill at all.
  Those contexts must use the frame and the glyph.
- **Test it as a full stash grid, never as a single tile.** A tile that looks
  clearly differentiated in Figma next to a white background will vanish in a
  12×8 grid at 4.6% ink coverage.

The corner/notch vocabulary comes straight from `ui.jpg`, which builds its entire
glyph set from a fixed stroke width with notched and bracketed corners. Reuse the
same stroke width for frames and type so the whole screen reads as one system.

---

## 9. HUD specifics

From `ui.jpg`, measured:

- **Ground is pure `#000000`**, not `void`. The HUD is not in the world; it's on
  glass in front of it. 89.3% of that reference is literally zero.
- **One ink**, `#E8E8D0` (use `bone`/`flare` from the ramp). No secondary grey for
  "less important" text — importance is carried by *size and position*, exactly as
  the reference does with its small EN labels above large JP headings.
- **Ink coverage 4.6%.** If the HUD covers more than ~6% of the screen in lit
  pixels it is louder than the reference.
- **Two sizes plus a label size.** The reference runs a large face, a medium face,
  and a small tracked-out Latin caption. That's the whole system.
- Ammo and raid timer in `flare` (`#F8F5E5`, 18.69:1). Everything else in `bone`
  or `ash`. Health as a shape, per the brief.
- **The extraction channel** gets the boldness budget: full-width, `flare`, and the
  only element allowed to animate its stroke weight. Eight seconds, 240 ticks at
  30Hz — draw it as discrete segments that fill, not a smooth bar, so the player
  can count down in their peripheral vision.

### The things I need from you here

The reference is Japanese-typography-forward. That's a licensing and a rendering
question, not an art question — see the asks in the review notes. A condensed
technical face with a full JP glyph set is a real cost and a real download; if the
game ships an SDF atlas of a few hundred glyphs that's fine, if it needs arbitrary
JP text it is not.

---

## 10. Method

All numbers computed from the files in `reference/` with Pillow + NumPy:
images resampled to ≤700px on the long edge, converted to sRGB; luminance is
WCAG relative luminance (linearised, Rec.709 weights); contrast is
`(L₁+0.05)/(L₂+0.05)`; dominant colours are k-means (k=8, k-means++ init, 25
iterations, fixed seed) over a 12k-pixel sample; "colour pop" statistics filter to
S>0.45 ∧ V>0.45 before a second k-means. The `ui.jpg` ink value is the mean of all
pixels above L=0.6 at full resolution (66,462 px). Scripts are reproducible; say
the word and I'll commit them under `tools/`.
