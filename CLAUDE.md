# Steel Shadow

Browser-based PvPvE extraction shooter. Monochrome cyberpunk, hi-fi pixel art,
brutal gunplay, permanent gear loss. 8 players, one dense vertical map, 12-minute
raid timer.

**Current state: M2's systems are in; the frame is not signed off.** M0's
netcode and the whole of M1 (see below), plus **M2's look**: the scene renders
to an integer-divisor low-res target and comes back through spatial GTAO with a
fixed rotation, the measured split-tone grade, depth haze, an accent composite
on its own camera layer, bloom that can only see accents, ordered dither, grain
and a NEAREST upscale. No TAA. The palette is data with the contrast tables
asserted, `tools/measure_reference.py` makes art-direction §10's method
runnable, and the colour budget is **counted** — live in the look HUD and
offline by driving a real browser through the dev room. 508 tests.

**M2 is not finished** for the same shape of reason M1 was not: art-direction
§11 asks for "one image that would be accepted as the target frame" and there
isn't one, so every look constant is a live slider rather than a decision. Two
other M2 blockers stand — the font licence and a reference for the data cores.
See "Blocking M2" below.

Four post-mortems are recorded in `docs/architecture.md`. §16 covers four bugs
caught by tests — the headline being that the humanoid torso capsule swallowed
the head, so headshots were geometrically impossible. §17 covers the five that
were **not** caught and reached a play session as constant teleporting; the
common cause is that `netcode-loop.test.ts` never equipped a weapon, so every M1
path was dark while the suite stayed green. §21 covers M2's four, which no test
could have caught because none of the GLSL had ever been compiled — the frame
was two stops too dark, the accent buffer was cleared to `void` and added to
every pixel, the greybox was lit brightly enough that accents clamped to white
and stopped being colour, and the draw-call readout said 1. §24 covers one that
hid inside a correct average since M0: the interpolator steered its render clock
by position rather than rate, so every remote entity rendered with ±10% velocity
error while the mean, the drift and the reversal count all read clean.

Read `README.md` for how to run it.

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
| Recoil | Spray and cone move the **bullet**, on both sides, from command-stream state. Camera kick is a **client view effect** that reaches the server through the angles a command already carries. No server→client angle push. |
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
- **The accents are a separate RENDER PASS, not a bright colour.** The grade is a
  pure function of luminance, so anything in the buffer being graded comes out
  grey — a muzzle flash included. Accent objects go on `ACCENT_LAYER` and are
  composited after the grade. Putting a grey object on that layer does not make
  it brighter, it makes it a sixth colour.
- **A pipeline that owns `gl.render` owns the colour space too.** Three applies
  its output encoding only when rendering to the default framebuffer, so a
  custom composer must do the linear→sRGB transfer itself or the frame arrives
  two stops dark. Do it at the end of the last pass that does physics — which is
  also where the budget meter needs it, because §5's thresholds were measured on
  sRGB.
- **An additive buffer clears to BLACK, explicitly.** A render target inherits
  the renderer's clear colour, which is the scene background. The composite adds
  the accent target, so inheriting `void` applies a black-point lift to every
  pixel in the frame, after the black point.
- **The world has to be dark enough for the accents to read.** §2's crushed dark
  end is a mechanism, not a preference: a flash added onto a mid-grey floor
  clamps to white and stops being colour. If the colour budget reads 0.00% while
  the gun is firing, the lighting is the bug.
- **Every look constant is a `leva` value in the look lab**, on the same terms as
  gun feel, with honest units — AO radius in metres, dither in output
  quantisation steps. `client/src/feel/look.ts`.

### Feel

- Every gun-feel constant is a `leva`-exposed value in the feel lab. **Never
  hardcode a feel number.** If you typed a magic number into recoil, particle, or
  camera code, it belongs in config. This includes a multiplier bolted onto a
  config value to make its units work — that is a hardcoded feel number wearing
  a disguise. Give the config number honest units instead.
- **A feel-lab slider over an authoritative number must reach the server.**
  Changing rate of fire or cone on the client alone does not change the game, it
  changes what the client predicts — so the lab measures its own desync and does
  it silently. `client/src/ui/FeelLab.tsx`.
- **Camera shake never touches the angles a command carries.** It is applied at
  render time only. A shaken camera that moved the player's aim turns every
  explosion into a small involuntary mis-click.
- **A capsule extends `radius` past each endpoint.** Author hitbox zones so the
  crit zone clears the cap below it, or it is unhittable and the miss registers
  silently as a body shot. `hitbox.test.ts` asserts every zone is ray-reachable.
- Recoil is two independent systems: camera kick (returns to ~70%) and viewmodel
  kick (faster, more travel).
- Spray patterns are deterministic and seeded per weapon. Random cone sits on top.
- **A derived random value must be keyed on something MONOTONIC.** The cone was
  `hash32(seed, shotIndex)` and `shotIndex` resets every burst, so every burst
  drew the identical sequence and the first round was always thrown the same
  way. A repeating "random" offset is a per-player aiming bias.
- **A decay that races its own accumulation is a system that does nothing.**
  Bloom decayed every tick, so the config had to satisfy
  `bloomPerShot × shotsPerSecond > decayPerSec` — and it did not, by a small
  margin, so bloom sat at zero while reading as a tuned feature. Decay only
  while the thing is not accumulating, and assert the cap is reachable.
- **The AI must pay for its reactions in the same currency the player does.** A
  drone whose facing is assigned rather than slewed can acquire and fire in one
  tick from any angle. Turn rates, an aim-tolerance gate on the trigger, and
  being destabilised by hits are what make an enemy readable.
- **An AI pursuing a goal it cannot reach needs a way to give up.** A patrol
  waypoint inside a wall is a drone pressed against that wall at zero speed for
  the rest of the raid — and it reads as an AI sprinting in one direction and
  never turning. Bound the attempt on progress, not on arrival: proving a point
  is reachable is pathfinding, and abandoning one you are not getting closer to
  is four lines.
- **Hit registration and movement collide against DIFFERENT sets, on purpose.**
  Movement may only use crates both sides agree on — the asleep ones — because
  it is predicted. The server alone decides what a round hit, so rounds resolve
  against every crate; using the movement set for both makes bullets pass
  through any crate that is already moving, which is the one you are shooting.
- **A round moves what it hits, and never a player.** Momentum is a config
  number in honest newton-seconds applied at the impact point. Pushing players
  is deliberately excluded: it is movement the client cannot predict, so every
  hit would cost a correction and being shot would shove your aim.
- Camera shake is a trauma model: `shake = trauma²`, linear decay, sources add.
  Never drive a sine directly.
- **A decay toward zero is EXPONENTIAL, not an approach rate.** `x -= x *
  min(1, rate*dt)` removes *all* of `x` on any frame longer than `1/rate`, so
  the effect silently ceases to exist on a machine having a bad time — the FOV
  punch was invisible under software rendering for exactly this. `x *=
  exp(-rate*dt)` decays the same amount per unit of time at any frame rate.
  This applies to RISES too, and it is worse there: `vmRisePerSec` is 110, so
  `min(1, 110*dt)` clamps to 1 at both 30 and 60fps and the viewmodel kick was
  not a spring at all on an ordinary machine — it was an assignment, and it only
  became a spring above 110fps. Everything goes through
  `client/src/feel/smoothing.ts`, which is the one implementation.
- **Nothing in the viewmodel is ASSIGNED — every value is approached at a rate.**
  States ease (`strideBlendPerSec`), impacts strike (`impactAttackPerSec`), and
  every reason the bob should be smaller multiplies into one amplitude that is
  eased once. Anything scaling the bob from outside that product is a step
  function by construction: the speed factor and the `grounded` gate both were,
  so the gun cut out of its stride the frame you jumped and cut back in when you
  landed. Tested as a REFINEMENT — the same timeline at 4× the framerate must
  move at most half as far per frame, which a step cannot do. §22.4.
- **Viewmodel animation is four systems SUMMED, never blended.** Each owns one
  cause, so they compose without knowing about each other. A fifth is a new
  class summed at one place in the loop. `docs/architecture.md` §22.
- **A viewmodel number that would be wrong on a different model belongs to the
  WEAPON**, in `ViewmodelPoseConfig` next to recoil — rest pose, length,
  orientation, sway, reload. Anything identical holding any gun (bob, lean,
  jump, landing, breathing) stays global, or a player's gait changes when they
  swap weapons.
- **Weapon bob is phased by DISTANCE TRAVELLED, never by time.** A time-driven
  sine keeps swinging when you stand still and does not widen when you sprint;
  a distance-driven one does both for free, with no state machine.
  `client/src/feel/locomotion.ts`.
- **A muzzle light belongs in FRONT of the muzzle.** A point light at the muzzle
  is centimetres from the viewmodel, and inverse-square blows the gun to white
  on every shot while the room it is meant to light barely moves.
- **An impact is an EVENT; the decal is what is left over.** art-direction §4
  says it of blood — "sold by motion; the spray particle at the moment of impact
  is the hit feedback, the decal is just residue" — and it is equally true of
  concrete. Burst, debris, dust, then the mark. A single quad on a wall is a
  placeholder, and it survived two milestones because no test asserted that a
  round arriving produced anything in particular. §23.
- **Material changes an impact's PROPORTIONS, never its colour.** There is no
  impact palette because impacts are luminance; concrete dusts and barely
  sparks, metal sparks and barely dusts, flesh sprays the one hue on the list.
- **A camera-facing quad centred on a surface is half INSIDE it.** Hold bursts
  and dust clear along the normal by their own RADIUS, not by a fixed offset —
  anything that grows will bury a fixed one. §23.3.
- **A cylindrical billboard's basis must be orthonormal, and `towards` is not a
  unit vector.** `bx.copy(axis).multiplyScalar(dot)` mutates `bx`; the basis
  then carries a scale factor of the camera distance in metres, and tracers
  render as bars across the whole frame. One implementation,
  `client/src/render/billboard.ts`, asserted orthonormal across four orders of
  magnitude of distance.
- **Texel centres never reach a texture's edge**, so `1 - v²` across `(y+0.5)/H`
  leaves the outer rows at 23–41% alpha. Anything additive that does not fall to
  zero at its own boundary is drawing its own geometry — a hard-edged rectangle
  around every spark. And clamp before casting: a negative alpha rounds into a
  `Uint8Array` as 255, which is the same square at full opacity.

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
- **Fire timing accrues in 1/256ths of a tick, never in ticks.** A tick counter
  quantises rate of fire to 1800/n RPM — 600, 900, 450 — and real weapons are
  not on that list. Integer credit keeps the rate exact and the two sides bit-equal.
- **The random cone is derived, never drawn.** `hash32(seed, shotIndex)` on both
  sides, seed issued in `S_WELCOME`. A cone drawn from a stateful RNG puts the
  client's tracer on a different line from the one the server resolved the hit on.
- **Gunfire is an event, and events are broadcast.** Every round anyone fires
  costs every other client a `SHOT_FIRED` and an `IMPACT`. Resending everything
  unacked at 30Hz is ~16 KB/s of pure duplication against a 30 KB/s budget —
  resend on a timer instead. `bun run check:protocol` measures this.
- **Record hitbox history AFTER everything has moved, then resolve shots.**
  Resolving inside the movement loop gives whoever `Map` iteration reached first
  a free tick of rewind.
- `HIT_CONFIRM` goes only to the shooter; `DAMAGE_TAKEN` only to the victim.
  Broadcasting either is a free ESP feed.
- Area-of-interest culling is not an optimisation, it is the only anti-wallhack a
  browser client gets. It ships with the raid, not later.
- Dev builds drop ~2% of outgoing snapshots, so the WebRTC swap isn't a surprise.
- **A dead player is SIMULATED, not skipped.** `advance()` has already consumed
  and acked the command by the time you know they are dead; skipping the step
  reports progress the sim never made. Death is a replicated state the client
  predicts, not a branch the server takes alone.
- **The weapon advances only on a real command.** Movement may run on a
  fabricated one (gravity does not wait for a packet); fire credit may not, or
  the server ends up permanently ahead and the magazines diverge for the raid.
- **A weapon disagreement must never move the player.** Rewind the weapon to the
  acked tick and replay it, the same way position works. Assigning the server's
  magazine to the present state credits the player with every round fired during
  the latency window.
- **Anything the command stream does not imply must be replicated every ack, not
  only inside a correction.** `SERVER_OWNED_STATE`. A player killed while
  standing still never diverges, so a flag that only rides along with a position
  correction never arrives at all.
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
- **A dev power is simulated, replicated state — never a server-side branch.**
  Noclip and freeze go through the same shared movement step both sides run, via
  `CharacterState.devFlags`, and the flags ride in the local block on every ack.
  A server that quietly moved a noclipping player itself would be a correction
  every tick for as long as the power was on. Same shape as death (§17.2).
- **A map change is a re-insertion, and it MUST reset per-client input state.**
  The client restarts its tick counter at 0 on `S_WELCOME`, so a server still
  holding `highestSeenTick` from the old map rejects every command as a
  duplicate. Nothing errors — the player simply cannot move, forever.
  `ClientConn.resetForReinsert()`.
- **The client never guesses what the server can do.** `S_WELCOME` carries a
  `WELCOME_FLAG` capability byte and the dev overlays follow it. A query
  parameter asking for a facility the server refuses draws a control surface
  connected to nothing.
- **Nothing may hardcode which map it is on.** `S_WELCOME.mapId` is the only way
  either side learns the geometry, and `shared/map/registry.ts` is the only
  place that turns an id into a `CollisionWorld`. The client hardcoding one map
  while the server simulates another presents as corrections in mid-air.
- **A clock is steered by its RATE, never by its position.** The interpolator's
  target is `newest - INTERP_BUFFER_TICKS`, and `newest` is an integer that
  steps on arrival and then sits still for 33ms — a staircase. A proportional
  correction applied to the *position* turns every step into an impulse in the
  clock's *velocity*, so playback accelerated on each arrival and coasted back
  down, thirty times a second: ±10.1% rendered velocity error on a lossless
  LAN, ±18.0% on typical broadband, in every frame since M0. Low-pass the error
  and steer a bounded rate. §24.
- **A correct mean is not evidence of anything.** The clock above held its mean
  velocity to 4.999 against a true 5.000, with zero reversals and zero drift,
  while being wrong in every frame — which is precisely why it survived two
  milestones. Assert on the quantity the player perceives: for the local player
  that is "does the world ever move backwards under me" (§17), and for a remote
  entity it is whether the thing you are tracking moves at a *steady speed*, not
  whether its average position is right.
- **A remote entity's smoothness has a wire-format floor, and it is absolute.**
  The 7.81mm position quantum puts ±0.234 m/s of noise on any one-tick segment.
  Because that is m/s and not a percentage, it is proportionally *worst on slow
  movement* — 7.2% at a crouch-walk, 1.7% at a sprint. Do not chase it in the
  interpolator; it is not there.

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
  signed off.** *Systems landed; awaiting audio and the viewmodel, then sign-off.*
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
bun run dev          # BOTH, in dev mode → http://localhost:3000
bun run dev:raid     # raid server alone → ws://localhost:8080/ws  (+ /health)
bun run dev:client   # client alone      → http://localhost:3000
bun run build        # bundle the client → packages/client/dist
bun run start        # the built game, ONE process, one port (see below)
bun test             # unit + integration + end-to-end
bun run check        # types, module boundaries, config ids, bandwidth budget
bun run ids:sync     # append ids for new config files
bun run check:palette  # re-derive art-direction §5 from reference/ (needs Pillow)
bun run check:frame    # drive a browser, measure real frames against the budget
```

`bun run dev` sets `STEEL_DEV=1`, which is one switch with three effects: dev
commands accepted, the dev room as the starting map, the feel lab's write
endpoint open. From there `M` switches to `m0_room` and a normal game, without
restarting anything. `bun run --cwd packages/server-raid start` is the plain
server: `m0_room`, no dev, no lab. Dev mode is **opt-in, never "on unless
production"** — a deployment that forgets an env var has to fail closed.

**The game runs on one port, and a websocket does not need a second one.** A
websocket is an HTTP Upgrade on an ordinary HTTP connection — `ws://` defaults
to port 80 and `wss://` to 443 — so a listener serving `index.html` can upgrade
`/ws` on the same port. `bun run build` produces `packages/client/dist`, and the
raid server serves it when `STEEL_CLIENT_DIST` points at it:

```bash
bun run build
PORT=80 STEEL_CLIENT_DIST=packages/client/dist bun run start   # http://host/
```

That is the shape to deploy behind a network that only allows port 80. **No
reverse proxy is involved**, so none of nginx's websocket traps apply — no
`proxy_buffering`, no `Upgrade` header forwarding, no `proxy_read_timeout`
killing an idle socket. The raid server reads `dist` at runtime by path and
never imports from `client/`; `check:boundaries` enforces that.

**Dev stays two processes on two ports**, because one port cannot carry two and
the client dev server owns the bundler and HMR. The client knows which shape it
is in from `process.env.NODE_ENV`, which the bundler inlines — dev names
`:8080`, a built bundle is same-origin. Neither is a runtime guess and
`?raid=ws://…` overrides both. `client/src/net/raidUrl.ts`.

Raid server env: `PORT`, `STEEL_CLIENT_DIST` (serve a built client from this
directory; unset means the raid server serves only `/ws` and `/health`),
`STEEL_SEED`, `STEEL_PROPS` (sandbox crate count,
default 24), `STEEL_DRONES` (default 0 — see the M2 polish notes), `STEEL_SNAPSHOT_LOSS` (default 0.02
outside production), `STEEL_DEV=1` (dev mode), `STEEL_MAP` (defaults to
`dev_room` in dev mode and `m0_room` otherwise), `STEEL_FEEL_LAB` (follows
`STEEL_DEV` unless set). Client query params: `?raid=ws://…`, `?loss=`,
`?lab=1` (feel lab + look lab), `?dev=0`/`?dev=1` (override the dev panel, which
otherwise follows the server), `?debug=1` (exposes `window.__steel`,
`window.__steelPost` and `window.__steelFeel` — the last is what lets a browser
capture render an effect at an inspectable size without a rebuild), `?look=1` (the look/perf HUD, otherwise follows the dev
panel), `?perf=1` (r3f-perf), `?post=0` (skip the post stack entirely),
`?hud=0` (draw the world and nothing else — what the frame check measures).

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

### M1 deviations that need a look

Four calls made while building M1. None contradicts a non-negotiable.

- **Camera kick is client-side; spray and cone are server-side.** The comment in
  M0's `prediction.ts` anticipated the opposite — that the server would become
  authoritative over yaw because recoil would be server-applied. It is not, and
  this is better: a command already carries absolute angles, so the kicked aim
  *is* what the server receives, with no unpredicted state and no correction on
  the camera every time the trigger is pulled. The honest cost is that a modified
  client can hold a steadier crosshair. It cannot escape the spray pattern, which
  is the larger effect and is server-resolved.
- **The client predicts its own impacts against static geometry only.** It cannot
  know whether it hit a *player* — that needs the rewind — so the hitmarker waits
  for `HIT_CONFIRM` while the flash, tracer, kick and wall chip are immediate.
  The shooter is excluded from its own `SHOT_FIRED` and `IMPACT` for the same reason.
- **Drones are not solid to player movement.** Option 1 of `architecture.md` §15,
  which that section calls "cheapest and correct by construction". Solid drones
  need the per-command collision bounds §15 scopes into M3. **Still open.**
- **Players respawn.** M1 is a shooting range with netcode attached and tuning a
  gun means dying a few hundred times. M3 deletes it: an extraction shooter takes
  your kit and sends you to the menu.

Blocking M1 **sign-off**: audio samples (layered transient/body/tail +
round-robins, plus 3–4 impulse responses) and the M1 weapon viewmodel. Neither
can be generated here. Every system they plug into is built and every timing
around them is a live slider in the feel lab.

Blocking M2 **sign-off**: font licensing (a JP glyph set is a very different cost
from Latin-only), a reference for the data cores (`core.green` is invented — no
supplied image contains it, and `UNGROUNDED` in `palette.ts` says so in code),
and **one image that would be accepted as the target frame**. The last is the
one that matters: measurement can say where a frame sits relative to the
references, and `bun run check:frame` prints exactly that, but it cannot say
which of two defensible grades is wanted. Every look number is a live slider for
that reason.

### M2 deviations that need a look

- **No SSR, and no planar reflections either.** §11.1 proposed swapping one for
  the other and is still unaccepted, so neither was built — and the wet floors
  that would justify either are content the greybox does not have yet. The
  proposal stands; this is not a decision against it.
- **No baked lightmaps.** §10.6 is right that this is a content pipeline nobody
  budgeted. It needs scoping as its own task rather than being absorbed into a
  rendering milestone. Lighting is three dynamic sources, which is what §6 asks
  for; the bake is what makes that cheap, not what makes it correct.
- **No shader warmup pass.** §10.2's 100–400 ms first-draw stall is real and
  still there. The program count is on the look HUD so it is at least visible.
- **Chromatic aberration was built and then removed.** It is in neither the brief
  nor art-direction, and on a real frame it manufactured coloured fringes on a
  monochrome image. See §21.5.

---

## Working style

- The brief's author would rather argue before implementation than rewrite after.
  Flag disagreements and risks explicitly; don't quietly route around a decision.
- When a number can be measured, measure it. Adjectives are useless in this project.
- Don't write speculative abstraction. The module boundaries above are the
  abstraction budget; everything else stays concrete until a second use case exists.
