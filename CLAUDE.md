# Steel Shadow

Browser-based PvPvE extraction shooter. Monochrome cyberpunk, hi-fi pixel art,
brutal gunplay, permanent gear loss. 8 players, one dense vertical map, 12-minute
raid timer.

**Current state: M0 landed, plus a physics playground.** Monorepo, 30Hz raid server,
binary protocol, ECS and sim in `shared/`, R3F client with prediction and
reconciliation, and Rapier-simulated crates that are solid to the player — you
can be stopped by them, stand on them, and shove them around. No art,
no weapons, no raid rules — M0 exists to prove the netcode and it does: the loop
holds at **zero prediction corrections and zero backwards snaps** under latency,
jitter, clock drift and 25% packet loss.

Movement stuttered badly on first play despite every M0 test passing. Three
netcode faults, all invisible to a test that assumed a perfectly-paced server.
The rules that came out of it are in "Netcode" below; the post-mortem and the
regression suite are in `docs/architecture.md` §14.

Next up is **M1 — the vertical slice**, which is gated on the two assets in
"Blocking M1" below. Read `README.md` for how to run it.

---

## Read first

| File | What it settles |
|---|---|
| `instructions.md` | The brief. The pitch, the raid rules, the milestones, the perf budget. |
| `docs/architecture.md` | Module boundaries, ECS components, binary protocol byte layout, raid/meta split, how content gets added. |
| `docs/art-direction.md` | Measured palette, contrast tables, colour budget, rarity system, HUD rules. |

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
- **One client command is one simulation step, always.** If the server invents a
  step because its input queue was dry, it is one tick of travel ahead of the
  client for a tick the client already predicted, and the player gets yanked
  backwards. When the queue is dry, hold — don't fabricate.
- **Never act on a repeated ack.** A snapshot whose `ackedClientTick` you have
  already folded in carries a staler local block than the one you have. Acting
  on it adopts a stale position and drops live input.
- **Never discard unacked commands.** Retire only what the server has actually
  consumed; commands newer than the ack are still in flight. Dropping them makes
  the next ack unresolvable, which cascades into permanent snapping.
- Config ids go on the wire. They come from `shared/src/config/ids.lock.json`,
  which is append-only. Never derive an id from a filename or array index.
- `HIT_CONFIRM` goes only to the shooter; `DAMAGE_TAKEN` only to the victim.
  Broadcasting either is a free ESP feed.
- Area-of-interest culling is not an optimisation, it is the only anti-wallhack a
  browser client gets. It ships with the raid, not later.
- Dev builds drop ~2% of outgoing snapshots, so the WebRTC swap isn't a surprise.
- **Never drop a queued command.** The client predicted it; a command the server
  skips is a guaranteed correction. When a client runs ahead, run the extra
  steps to catch up — that is still one command, one step.
- **Anything the player collides against must be identical on both sides.** If a
  thing's position can differ between client and server, it cannot be solid.
  Replicate a flag saying when it is safe rather than inferring it locally.
- **Predict the rule, not the result.** The client cannot know where a shoved
  crate ends up, but it can know that contact makes it yield — that is a
  function of the command stream, so both sides derive it and nothing goes on
  the wire. Waiting to be told costs a full round trip of standing still.
- **Two pieces of code answering "where is this thing" differently is a bug.**
  Occupancy tested un-rotated bounds while collision used oriented ones, so a
  tilted crate went solid on top of the player and ejected them.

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

Bun runs the TypeScript directly. There is no build step and no bundler config.

```bash
bun install
bun run dev:raid     # raid server → ws://localhost:8080/ws  (+ /health)
bun run dev:client   # client      → http://localhost:3000
bun test             # unit + integration + end-to-end
bun run check        # types, module boundaries, config ids, bandwidth budget
bun run ids:sync     # append ids for new config files
```

Raid server env: `PORT`, `STEEL_SEED`, `STEEL_PROPS` (sandbox crate count,
default 24), `STEEL_SNAPSHOT_LOSS` (default 0.02 outside production).
Client query params: `?raid=ws://…`, `?loss=`, `?debug=1` (exposes `window.__steel`).

`bun run check` is CI. It enforces the hard rules above mechanically:
`check:boundaries` fails a build where `shared` imports an engine or where
anything outside `client/src/render` and `client/src/ui` imports React;
`check:ids` fails a changed or reused wire id; `check:protocol` fails a
replication change that breaks the 30 KB/s snapshot budget.

**Run `bun run check` before claiming anything works.** The three rules it
enforces are the ones that are cheap now and structural later.

---

## Pending review — do not treat as decided

`docs/architecture.md` §11 lists eight changes to the brief that I proposed and
that **have not been accepted yet**: cutting SSR for planar reflections, fixed-
rotation GTAO, pulling a minimal composite into M1, 200ms lag comp, adaptive
interpolation, `KinematicCharacterController` for players, range-limiting the
through-wall core glow, and the split-tone grade. Read them as open questions.

### Settled before M0 (do not re-ask)

1. **Target browser matrix: all of them** — Chrome/Edge, Firefox, Safari.
   Costs land in M2, not M0. Safari constrains the post stack (float render
   targets, `SharedArrayBuffer` behind COOP/COEP, WebAudio quirks), so the pass
   stack goes behind a capability probe and anything Safari forces us to drop
   gets flagged rather than silently disabled everywhere.
2. **Raid-server crash policy: full refund.** If no `RaidResult` arrives within
   `raidDuration + grace`, the meta service returns every escrowed loadout to the
   stash and credits no in-raid loot. Infrastructure faults must never read as
   theft. Implemented in M4; the timeout path is not optional.
3. **`ids.lock.json`: append-only with retirement flags.** New config files get
   the next free id appended; changing or removing an existing id fails the
   build; retired content keeps its id and sets `"retired": true`. Ids are never
   reused. Enforced by `tools/config-lock.ts` in `bun run check`.

### M0 deviations that need a look

Three calls made while building M0. None contradicts a non-negotiable, but say
so if you disagree.

- **Player movement does not use Rapier; the physics sandbox does.** Movement
  runs on a swept-AABB solver in `shared/sim/collision.ts` because prediction
  needs client and server to agree bit for bit, and the M0 map is entirely
  axis-aligned so that solver is exact. Rapier now runs **server-side only**,
  for physics props — nobody predicts a crate, so props need none of that
  determinism. Rapier becomes a second implementation of `CollisionWorld` for
  player movement in M1, when the map stops being axis-aligned.
- **Players collide as an AABB and render as a capsule** (Quake/Source
  convention). Capsule-vs-AABB has rounded Minkowski edges that catch on
  corners, and the difference is invisible at these speeds.
- **Solidity is replicated, not inferred.** The player collides against crates on
  both sides, so the two must agree on the geometry exactly. A crate is solid
  only while asleep and unoccupied (`PROP_STATE.Solid`), because an asleep crate
  *cannot move* and is therefore in the same place on every client regardless of
  snapshot age. A crate in motion is not solid — that is the one position the
  sides cannot agree on, and it is the crate you are shoving anyway.
- **Velocity is not replicated for remote entities.** Snapshot interpolation
  runs between received positions and never reads it; sending it costs ~30% of
  the snapshot budget. This is also the assumption behind the 415 B/tick figure
  in `docs/architecture.md` §5.3, which now holds exactly. `CHANGE.Velocity`
  stays in the protocol for the day extrapolation needs it.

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
