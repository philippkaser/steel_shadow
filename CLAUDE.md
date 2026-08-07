# Steel Shadow

Browser-based PvPvE extraction shooter. Monochrome cyberpunk, hi-fi pixel art,
brutal gunplay, permanent gear loss. 8 players, one dense vertical map, 12-minute
raid timer.

**Current state: planning only. No code exists yet.** The repo contains
`instructions.md` (the brief), `reference/` (art reference), and `docs/`. M0 has
not started and is gated on the open decisions in the last section.

---

## Read first

| File | What it settles |
|---|---|
| `instructions.md` | The brief. The pitch, the raid rules, the milestones, the perf budget. |
| `docs/architecture.md` | Module boundaries, ECS components, binary protocol byte layout, raid/meta split, how content gets added. |
| `docs/art-direction.md` | Measured palette, contrast tables, colour budget, rarity system, HUD rules. |
| `docs/m2-review.md` | **Proposal, not accepted.** Review of the M2 milestone: G-buffer layout, pass order, where the dither goes, the colour-budget audit, the look lab. Settles nothing yet — see below. |

Palette values in `docs/art-direction.md` were **measured** from `reference/` with
Pillow + NumPy, not chosen by eye. Do not substitute your own hex values or
"adjust" them without re-measuring — the method is in §10 of that doc.

---

## Non-negotiable technical decisions

Do not relitigate these silently. If you think one is wrong, say so and wait.

| Area | Decision |
|---|---|
| Runtime | Bun (server + tooling + test runner) |
| Rendering | React Three Fiber over three.js, **WebGL2** (not WebGPU) through M5 |
| Authority | Server-authoritative — position, health, hits, ammo, **and inventory** |
| Sim tick | Fixed 30Hz server tick, decoupled from render framerate |
| Prediction | Client-side prediction for local player + reconciliation on input ack |
| Remote entities | ~100ms interpolation buffer, snapshot interpolation |
| Hit registration | Hitscan with server-side lag compensation, rewind clamped to 250ms |
| Transport | WebSocket now, behind a `Transport` interface. Binary via `DataView` — **never JSON in the hot path.** Must swap to WebRTC unreliable datagrams without touching game code. |
| Physics | Rapier (`@dimforge/rapier3d-compat`) — same wasm client and server |
| Architecture | ECS (`bitECS`) shared client/server via a `shared/` package |
| React's role | **View layer only. Zero React state in the game loop.** |
| Services | Two. Raid server (stateless, one per match) + meta service (accounts, stash, loadouts). **The raid server never writes to the database.** |

---

## Hard rules

These are the ones that get violated by accident. Several should be CI checks
(see `docs/architecture.md` §1) — until those exist, they are on you.

### Architecture

- `shared/` imports nothing from `client/`, `server-raid/`, or `server-meta/`. No
  `three`, no `bun:sqlite`, no DOM. If `shared` needs them, the abstraction is wrong.
- **Only `client/src/render/` and `client/src/ui/` may import `three`, `@react-three/fiber`, or `react`.** This is what mechanically enforces the React rule.
- `server-raid/` never imports a database driver.
- Any gameplay rule implemented twice will diverge. Movement, fire timing, spray
  evaluation, damage, and ray-vs-hitbox live in `shared/sim/` and have exactly one
  implementation, called by both prediction and authority.
- `Position` (ECS) is the source of truth for transforms. Rapier is authoritative
  only during its step, then written back. Two systems holding transforms is how
  this architecture rots.
- Never use `Math.random()` in sim code. `shared/sim/rng.ts`, explicit seed.

### React and the frame

- React builds the scene graph **once**. Per-frame updates mutate `Object3D` refs
  inside a single `useFrame` at a defined priority, reading from ECS arrays.
- HUD updates go through transient zustand subscriptions or imperative refs.
  **Never `setState` at 60Hz.** If you're writing `useState` for something that
  changes every frame, stop.

### Art

- **Colour budget: accent pixels ≤3% of frame, hard-fail at 5%.** Measured from the
  references; the counterexample (`Marathon.webp.fps.shooter.jpg`) sits at 7.62%.
- Colour exists in exactly five places: muzzle flash, blood, player names/squad
  indicators, gear accents, data cores. **A sixth colour is a bug.**
- **Loot rarity gets no hue.** Frame weight, glyph, and fill luminance only.
- Never encode gameplay information in the difference between `void`/`pitch`/`slate`
  — they are <1.3:1 apart and identical after dither. Separate figures with rim
  light and silhouette.
- Blood is 1.13:1 against mid-grey. It is never the only channel for "you hit
  someone" — the hitmarker and audio ping carry that.
- Albedo is discarded by the grade. Spend texture budget on normal and roughness.
- Internal resolution must stay an **integer divisor** of the output. `640×360` is
  exact for 720p/1080p/1440p/4K; `853×480` and `426×240` are not.
- **No TAA.** It smears pixel art. Accept aliasing; dithering is a feature.

### Feel

- Every gun-feel constant is a `leva`-exposed value in the feel lab. **Never
  hardcode a feel number.** If you typed a magic number into recoil, particle, or
  camera code, it belongs in config.
- Recoil is two independent systems: camera kick (returns to ~70%) and viewmodel
  kick (faster, more travel).
- Spray patterns are deterministic and seeded per weapon. Random cone sits on top.
- Camera shake is a trauma model: `shake = trauma²`, linear decay, sources add.
  Never drive a sine directly.

### Netcode

- Binary only in the hot path. All packing/unpacking goes through
  `shared/protocol/quantize.ts` — one definition per quantity.
- Config ids go on the wire. They come from `shared/src/config/ids.lock.json`,
  which is append-only. Never derive an id from a filename or array index.
- `HIT_CONFIRM` goes only to the shooter; `DAMAGE_TAKEN` only to the victim.
  Broadcasting either is a free ESP feed.
- Area-of-interest culling is not an optimisation, it is the only anti-wallhack a
  browser client gets. It ships with the raid, not later.
- Dev builds drop ~2% of outgoing snapshots, so the WebRTC swap isn't a surprise.

---

## Performance budget

60fps minimum @1440p on a mid-range GPU (target 144) · ≤200 draw calls · ≤4ms CPU
frame · ≤8ms GPU frame · raid server tick ≤5ms at 8 players · ≤30KB/s down per
client.

Projected snapshot cost is ~13.8 KB/s — roughly 2× headroom, not 10×. Drone counts
and map sightlines are network-budget decisions, not only design decisions.

**Check the perf HUD after any rendering or particle change.** If a feature can't
fit, say so early rather than building it and hoping.

---

## Milestones

Build in order. Each ends in something playable.

- **M0 — Skeleton.** Monorepo, Bun raid server, WS behind `Transport`. ECS schema
  and binary protocol in `shared/` — settle these before anything is built on top.
  R3F client, two capsules in a grey-box room, server-authoritative with prediction
  and reconciliation. No art. Prove the netcode.
- **M1 — Vertical slice.** One weapon, fully felt. Lag-compensated hitscan, the
  complete muzzle event, hit feedback, death. Feel lab with `leva`. One drone type.
  **Budget more time here than seems reasonable. Do not leave M1 until the gun is
  signed off.**
- **M2 — The look.** Full post stack, greybox map lit properly, `r3f-perf` wired in.
- **M3 — The raid.** Insertion, timer, extraction zones, the 8-second channel, the
  fourth zone at T-4:00, AI patrols, death dropping kit. Session-local, no database.
- **M4 — Persistence.** Accounts, stash, loadouts, meta service. Should stay boring.
- **M5 — Content depth.** Second and third weapons, attachments, second enemy, skills.
  The test of whether the architecture was modular.

---

## Commands

No build tooling exists yet. When M0 lands, this section gets `bun install`,
`bun test`, `bun run dev`, and the CI checks. Until then there is nothing to run.

---

## Pending review — do not treat as decided

`docs/architecture.md` §11 lists eight changes to the brief that I proposed and
that **have not been accepted yet**: cutting SSR for planar reflections, fixed-
rotation GTAO, pulling a minimal composite into M1, 200ms lag comp, adaptive
interpolation, `KinematicCharacterController` for players, range-limiting the
through-wall core glow, and the split-tone grade. Read them as open questions.

`docs/m2-review.md` is a **second, newer proposal stack, also unaccepted.** Its
five open questions (§6) block the pipeline half of M2 and none of them need an
asset to answer: posterised vs continuous base, deferred-hybrid vs forward+mesh
decals, HUD at output res with an upscaled bitmap font, whether ≤200 draw calls
includes post passes, and whether 640×360 moves to M0. The last one has a
deadline — M1 sign-off — because a gun signed off at native res is not the gun
that ships at 360p.

Blocking M0 (no safe default — ask, don't assume):

1. **Target browser matrix.** Chrome-only, or Safari too? Changes the post stack.
2. **Raid-server crash policy.** If a raid server dies mid-match, do players get
   their escrowed loadout back or lose it?
3. **`ids.lock.json` policy** — confirm append-only with retirement flags.

Blocking M1: audio samples (layered transient/body/tail + round-robins, plus 3–4
impulse responses) and the M1 weapon viewmodel. Neither can be generated here.

Blocking M2: font licensing (a JP glyph set is a very different cost from Latin-
only), a reference for the data cores (`core.green` is invented — no supplied image
contains it), and one image that would be accepted as the target frame.

---

## Working style

- The brief's author would rather argue before implementation than rewrite after.
  Flag disagreements and risks explicitly; don't quietly route around a decision.
- When a number can be measured, measure it. Adjectives are useless in this project.
- Don't write speculative abstraction. The module boundaries above are the
  abstraction budget; everything else stays concrete until a second use case exists.
