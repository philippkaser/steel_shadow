# Steel Shadow

Browser-based PvPvE extraction shooter. Monochrome cyberpunk, hi-fi pixel art,
brutal gunplay, permanent gear loss. 8 players, one dense vertical map, 12-minute
raid timer.

**Current state: M3 is in — the raid is playable end to end.** Insert on SPIRE,
twelve minutes, three doors and a fourth at T-4:00, three vaults with data cores
and a guard on each, four patrols, one life. Die and your kit stays where you
fell until the raid ends; extract and you keep what you were carrying. It is all
session-local, as the brief scopes it — no database, no stash, and twenty
seconds after the clock runs out everybody is re-inserted into a fresh raid.
`docs/architecture.md` §31 is the whole of it, including the three floors nobody
could reach. 743 tests.

**§32 is the polish pass on that raid, from the first play session.** Five
faults, and none of them was the loop. Accents rendered THROUGH WALLS because
the accent pass had its own empty depth buffer and had never been shown the
world's — a vault core measured 64 lit pixels through a wall where the honest
answer is zero. Laser mines did nothing on walls because `mineTripped` measured
a 1.8 m player as a POINT, which is accidentally right on a floor (where the
body lies ALONG the beam) and wrong at every other mounting angle. The drones
were a capsule and a sphere with `metalness: 0.45` in a scene with no
environment map, which renders as a black slab — and everything §19 built to
make them readable was server-side and never replicated, so `stateFlags` was a
byte of zeroes. The internal target went from 320×180 to 640×360.

M3 came with three prerequisites nobody had budgeted, all in the solver: it had
no STEP-UP (so a four-storey map could only be climbed by jumping nineteen
times), `sweepBox` did not report a FLUSH CONTACT (so the step-up it was given
was never offered the one case it exists for), and `StaticAabbWorld` was still
brute force (M0 said it would become a grid "when the map grows"; twenty boxes
became a hundred and eighty). All three are §31.1.

**Before that: M2's systems are in; the frame is not signed off.** M0's
netcode and the whole of M1 (see below), plus **M2's look**: the scene renders
to an integer-divisor low-res target and comes back through spatial GTAO with a
fixed rotation, the measured split-tone grade, depth haze, an accent composite
on its own camera layer, bloom that can only see accents, ordered dither, grain
and a NEAREST upscale. No TAA. The palette is data with the contrast tables
asserted, `tools/measure_reference.py` makes art-direction §10's method
runnable, and the colour budget is **counted** — live in the look HUD and
offline by driving a real browser through the dev room. 654 tests.

**M2 is not finished** for the same shape of reason M1 was not: art-direction
§11 asks for "one image that would be accepted as the target frame" and there
isn't one, so every look constant is a live slider rather than a decision. Two
other M2 blockers stand — the font licence and a reference for the data cores.
See "Blocking M2" below.

**Five weapons are in, two at a time.** A player carries one primary and one
secondary and swaps between them: the KR-7 (assault), the WSP-4 (SMG), the PLR-3
(a committed three-round burst), the ARC-90 (a charged, committed, piercing
beam), and the VK-9, which is now the sidearm it always was. The loadout is
`shared/sim/loadout.ts`, the swap is predicted, and `docs/architecture.md` §24
is the whole of the design. This is M5 content arriving early against an M2
frame, and it is the test §8 set for the architecture — three of the four
weapons were pure data; the burst and the beam cost one `FireMode` value and one
branch each, exactly as §8 predicted, plus the wire state §8 did not anticipate.

Three post-mortems are recorded in `docs/architecture.md`. §16 covers four bugs
caught by tests — the headline being that the humanoid torso capsule swallowed
the head, so headshots were geometrically impossible. §17 covers the five that
were **not** caught and reached a play session as constant teleporting; the
common cause is that `netcode-loop.test.ts` never equipped a weapon, so every M1
path was dark while the suite stayed green. §21 covers M2's four, which no test
could have caught because none of the GLSL had ever been compiled — the frame
was two stops too dark, the accent buffer was cleared to `void` and added to
every pixel, the greybox was lit brightly enough that accents clamped to white
and stopped being colour, and the draw-call readout said 1. **§29.1 is the
fourth and the worst**: one swapped argument pair meant no full billboard in the
game was ever rasterised, from M1 until it was found — and it survived an
investigation that checked everything except which way the quad faced.

**§27 is a polish pass on the weapons, and it is the fourth.** Six complaints
from a play session; three were numbers and three were the same structural
mistake in three places. The rest pose fixed the wrong END of the gun (stock at
21 cm, muzzle wherever the length landed it). A decal was a world-space quad, so
it hung in the air when the crate moved and hung over every corner it landed
near. And the discharge beam applied its catch flare to the COLUMN, which put a
4.3 m quad 60 cm from the shooter's eye — the "seam" was that quad intersecting
the floor. `?hud=0` also turned out to be hiding the console from the frame
check, which had therefore been measuring six copies of the spawn view.

**§28 adds throwables and explosive barrels.** Four kinds — a frag you can
cook, a swarm that fans into seekers, a laser mine that waits for somebody to
cross its beam, and a smoke canister — plus barrels that chain. `G` throws, `V`
cycles the belt. The bet §8 made held again: four kinds cost four
`ThrowableKind` values and four cases, and the flight, the fuse, the arming
window, the replication and the blast are shared.

**§29 is the polish pass on those, and it found something much older.** The five
throwable complaints were real and are fixed — a level throw covers 28 m instead
of 8 because the bodies were using the player's jump gravity; the mine is
`sticky` and stays at the height it hit; the seekers take station on a
golden-angle hemisphere and their exhaust draws the dome in the air; the
tripwire is its own thin red line rather than the ARC-90's amber column; the
blast is a two-stage fireball, two debris populations, a stacked smoke column
and the shockwave front. But **§28.5's "three meshes that would not rasterise"
was never about those meshes.** Seven call sites built a camera-facing quad as
`matrix.lookAt(position, cameraPos, up)`, which points +z AWAY from the viewer —
so `FrontSide` culled every full billboard in the game. The muzzle flash, the
impact burst, the impact dust, the beam's contact and emitter orbs, the charge
orb and the arcs had been invisible since M1. §29.1. Two more bugs fell out of
the same pass: the client derived the mine's beam direction by the CONJUGATE
rotation (correct on floors, mirrored on walls), and `beamHoldSeconds` was spent
in render seconds, so every beam strobed below 25 fps.

**§30 gives each device its own body and its own way of moving.** One box for
four throwables stopped being defensible the moment a player carried all four,
and the palette will not spend a hue on a grenade — so the separation is
silhouette: a faceted ball, a hex canister, a flat puck that lies on whatever it
stuck to and spins while it arms, a tall can that stays lying there VENTING for
the life of its cloud (`THROWABLE_STATE.Spent`). Smoke is no longer see-through:
it had inherited the impact dust's `life²` fade, which is a quarter opacity at
the halfway point. And a seeker now says whether it is HUNTING you — one more
bit in a byte that was already on the wire, and it clears when it loses you.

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
| Raid rules | A property of the MAP (`GameMap.mode`), not of the server. The console switches between a raid and a shooting range in one keystroke; the rules follow the geometry. |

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
  exact for 720p/1080p/1440p/4K; `853×480` and `426×240` are not. It is `640×360`
  now (`resolutionDivisor: 2`, up from 4). **480p is not available at 720p or
  1080p output** — a non-divisor makes the NEAREST upscale take some output
  pixels from one source texel and their neighbours from two, so the grid beats
  against itself and crawls. The honest route to 480p is a 960×540 output.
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
- **A separate render pass must be GIVEN the world's depth.** The accent target
  had a depth attachment of its own and was cleared at the start of the pass, so
  every accent in the game was depth-tested against an empty world — tracers,
  the beam, the mine's wire and the vault cores occluded each other correctly
  and were occluded by nothing else. Copy the base pass's depth in with a
  WebGL2 `blitFramebuffer`. Three things make this harder than it sounds: a
  `DepthTexture` **cannot** be shared between two render targets (in three r180
  `DepthTexture.renderTarget` is a single back-reference, so the second
  assignment silently steals it); a `gl_FragDepth` pass is not a substitute;
  and with `GL_DEPTH_TEST` disabled, depth WRITES are discarded too, so
  `depthWrite: true, depthTest: false` writes nothing at all. §32.1.
- **In a scene with no IBL, metalness is a way to make something INVISIBLE.**
  There is no environment map — §11's SSR and planar reflections were both cut
  — so a metallic surface has almost nothing to reflect and three lights cannot
  save it. The drone hull went in at 0.45 and rendered as a silhouette-shaped
  hole with a lamp in it. The props next to it read as objects at 0.08.
- **The world has to be dark enough for the accents to read.** §2's crushed dark
  end is a mechanism, not a preference: a flash added onto a mid-grey floor
  clamps to white and stops being colour. If the colour budget reads 0.00% while
  the gun is firing, the lighting is the bug.
- **A dev tool must not obscure the thing it is for, or own keys the game
  wants.** The dev panel did both — a column of buttons over the middle of the
  frame, and `?hud=0` took its controls away with it, so the tool and the
  subject could never be on screen together. It is a console now
  (`client/src/ui/Console.tsx`), one key, and **no dev key bindings at all**.
- **And a dev tool must not be gated on the flag that turns off the thing it
  measures.** The console inherited the panel's exact sin: it was mounted behind
  `SHOW_HUD`, and `?hud=0` is the mode `tools/measure-frame.mjs` runs in — so
  six `tp` commands went to a page with no console on it and the tool captured
  six copies of the spawn view under six station names. Nothing errored, because
  a keystroke that lands nowhere raises nothing. `?hud=0` takes away the HINT.
  §27.6.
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
- **An AI's internal state is worth bytes, because everything that makes an
  enemy readable is internal.** §19 built a wind-up, an aim gate and a stagger
  so a drone would be legible, and then replicated `stateFlags = 0` — so from
  the outside a drone either was not shooting you or was. `DRONE_STATE` is four
  bits in a byte that was already on the wire. Derive them from the state the
  step already keeps rather than storing a copy: a second copy updated alongside
  is a lamp that lies on exactly the ticks it matters.
- **A constant in a steering vector is a solved problem.** The standoff strafe
  was a hardcoded `+1`, so every drone in the game orbited clockwise at a fixed
  rate for its whole life. A player who notices leads every drone the same way
  forever. Draw the sign per enemy and flip it on a jittered timer — and flip it
  when the thing is HIT, once per stagger rather than once per hit: at 620 RPM a
  per-hit flip is ten reversals a second, which averages to standing still.
- **A thin volume tested against a POINT is only correct in the axis the point
  happens to lie on.** The laser mine's tripwire measured a 1.8 m player as a
  point at centre of mass. On a floor the beam runs up, so the body lies ALONG
  it and the test is accidentally right; on a wall the body's height is entirely
  perpendicular and the mine never fired. A person is a SEGMENT. Test the two
  segments, and test above and below centre of mass, or a "fix" that just moved
  the sample point passes. §32.2.
- **A fire mode that carries state across ticks pays for it on the wire.**
  §8 promised a new firing behaviour costs one `FireMode` value and one branch.
  That is true of the branch and false of the state: a burst's unspent rounds
  and a beam's charge survive between ticks, so they survive reconciliation, so
  they are in the local block. Budget two bytes and a protocol bump, not an enum.
- **A commitment is only a commitment if nothing cancels it.** The burst
  ignores the trigger once it starts and the beam ignores it once it catches —
  otherwise a burst rifle is a semi-auto with a worse trigger and a death ray is
  a machine gun with a wind-up. The one thing that stops a beam is death;
  swapping cannot (`canStow`), because ducking out by tapping `2` would delete
  the only cost the weapon has.
- **Stowing abandons everything in flight** — a half-finished reload, an unspent
  burst, a part-charged amp. A reload that survived a swap makes the swap a free
  cancel, and that is a rule the player has to be *told* rather than one they
  can feel.
- **The swap edge lives on the LOADOUT, not on the weapon.** `stowWeapon` clears
  the weapon's `lastButtons` on purpose, so returning to a weapon with the
  trigger held reads as a fresh press. An edge sharing that field sees a held
  key as a fresh press and ping-pongs between slots for as long as it is held.
- **A model is fitted in its OWN space, never in world space.**
  `Box3.setFromObject` returns WORLD bounds, which is fine exactly once — while
  the model is detached — and catastrophic afterwards: fitting a viewmodel
  already parented to the camera-following group subtracts the camera's
  position from the model's local position and puts the gun in the next room.
  At the origin the bug has no symptom at all. `render/fitModel.ts`.
- **A viewmodel is a picture, and the only test for a picture is looking at
  one.** Every supplied glb runs its long axis along +X with the muzzle at +X,
  so `yawDeg` is +90; it was −90 from M1 until someone looked, which pointed
  every weapon in the game back at its owner. Nothing in the suite could catch
  it and nothing should be expected to.
- **Anything the feel lab can move must be applied IMPERATIVELY.** The feel
  store is a plain mutable object and nothing re-renders when it changes, so a
  value read as a React prop is a slider connected to nothing. The viewmodel's
  orientation was exactly that.
- **A weapon-selection key is an EDGE, latched on keydown.** `down` is a level
  sampled once per tick, so a tap shorter than 33 ms is never seen — fine for
  movement, fatal for weapon selection, because a swap that silently does not
  happen leaves the player shooting the gun they thought they had put away.
- **Penetration is the same cast again with an ignore set, never a second
  traversal.** `resolveShot` already owns the rewind, the cover bound, the zone
  multiplier and the falloff; a "collect and sort every intersection" pass would
  be a second definition of what a hit is.
- **The player's hitbox belongs to the PLAYER, not to the weapon they hold.**
  `M1_WEAPON.hitbox` and `HUMANOID_STD` were the same object by coincidence, and
  reading the first meant every player would change shape with their loadout the
  day a weapon named a different one.
- **A tuning tool must name the weapon it is tuning.** The feel lab's server
  endpoint hardcoded `"vk9"`, which was correct with one weapon and a silent
  desync generator with five: the client would move the SMG's numbers and the
  server the sidearm's, and the lab would measure the difference and call it
  recoil.
- **A bandwidth budget must model the LOUDEST weapon, not the default one.**
  `tools/protocol-size.ts` projected the event budget off a 220 RPM sidearm and
  was low by 4×. It derives the worst case from `sustainedRoundsPerSec` now —
  which is not `rpm / 60` for a burst weapon and is not `rpm` at all for a beam.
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
- **A decal lives in the space of the thing it landed ON, never in the world.**
  A mark on a crate expressed in world space is a bullet hole hanging in mid-air
  the moment anyone shoves the crate. It is a position, a normal and a TANGENT
  in the owner's frame plus half-extents already clipped to that face, and the
  render layer transforms it back out — which costs nothing per frame, nothing
  on the wire, and gets rotation for free. `client/src/game/decals.ts`, §27.2.
- **Clip a decal to its face by SLIDING it, then shrinking.** A round landing
  2 cm from an edge leaves a full-size mark 6.5 cm from it: a chip does not stop
  at the edge, the material past the edge is not there to mark. Only a face
  narrower than the decal shrinks it. And **a body gets no mark at all** —
  there is nowhere to put one that will still be there in a second.
- **The box a mark belongs to is the one whose FACE the normal points off**, not
  the first box containing the point. A crate against a wall is inside both and
  the static world is queried first, so "first hit wins" glues every mark on
  that crate to the wall behind it. And refit a prop against its ORIENTED cube:
  the `DynamicBoxWorld` bound is the right shape to find it with and the wrong
  one to clip against.
- **A quad that spans the world cannot take a flare; a billboard can.** The
  discharge multiplied its 1.35 m sheath by 3.2 on the tick it caught, which is
  a 4.3 m quad 60 cm from the shooter's eye — it intersects the floor, and a
  plane intersection is a dead straight line. That line IS "you can see it is
  only a plate". Flares belong on the emitter orb, which cannot intersect
  anything. §27.3.
- **A cylindrical billboard has no answer for being viewed along its own axis,**
  and the shooter is permanently in that case — their beam runs from the
  viewmodel muzzle to the crosshair. No roll helps, because the cross-section is
  the same however it is rolled. Narrow the column as the view aligns and let
  the emitter flare take over; a beam pointed at you is a dot, not a curtain.
- **Blast damage takes a DISTANCE, never two points.** A function given two
  points looks complete without the line-of-sight raycast, and blast through
  walls is invisible in a damage log. `explosionDamage` cannot do the cast, so
  the caller cannot forget it. Falloff is SQUARED, so backing off works.
- **Nobody predicts a grenade.** Same argument as a crate: a thrown device stops
  being a function of the local command stream the tick it leaves the hand. The
  belt is server-owned and rides in the local block every tick, because a player
  who throws while standing still never diverges in position and a count that
  travelled only with a correction would never arrive.
- **A projectile BOUNCES; the movement solver slides.** `moveAndSlide` removes
  the into-surface component and keeps the rest, which is right for a person
  walking into a wall and wrong for a grenade — one that slid down walls has no
  arc, and the arc is the skill. `sim/projectile.ts` is the other one.
- **A particle emitter is a CLOCK with the remainder carried,** never a
  per-frame probability and never a hook on packet arrival. A probability throws
  half as many particles at 30 fps as at 60 — the same bug as `x -= x*rate*dt`,
  in a costume. Count emissions, not live particles, or the test is measuring a
  rate times a lifetime and a doubling hides inside it.
- **The viewmodel's rest pose measures the MUZZLE, not the stock.** `fitModel`
  centres a model on its own bounds, so fixing the near end lets the far end
  land wherever the length puts it: "rear 21 cm from the eye" is a 1.07 m muzzle
  on the KR-7 and reads as an object out in the room rather than a gun being
  held. `restZ = −(muzzleMetres − lengthMetres/2)`, and `restX`/`restY` scale
  with the distance because screen position is the ratio `x/|z|`.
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
- **`Matrix4.lookAt(eye, target, up)` puts the CAMERA at `eye`.** Its +z is
  `eye − target`, and a `planeGeometry`'s front face is +z — so
  `lookAt(position, cameraPos, up)` points every billboard away from the viewer
  and `FrontSide` culls it before rasterisation. `Object3D.lookAt` passes its
  arguments the other way round internally, which is why the wrong order is the
  one you remember. This ate the muzzle flash, the impact burst, the impact
  dust, the beam orbs, the charge orb and the arcs from M1 to §29, through an
  investigation that verified the scene graph, the layers, the counts, the
  matrices and the alphas and passed every check — because none of them asked
  which way the quad FACED. `faceCamera` in `client/src/render/billboard.ts` is
  the one implementation, asserted to point AT the camera and not merely on the
  correct side.
- **Texel centres never reach a texture's edge**, so `1 - v²` across `(y+0.5)/H`
  leaves the outer rows at 23–41% alpha. Anything additive that does not fall to
  zero at its own boundary is drawing its own geometry — a hard-edged rectangle
  around every spark. And clamp before casting: a negative alpha rounds into a
  `Uint8Array` as 255, which is the same square at full opacity.
- **Sharing a POOL is not sharing a LOOK.** Smoke was drawn as impact dust,
  which fades on `life²` — a quarter opacity at the halfway point, right for a
  wall chip and fatal for a screen you are meant to hide behind. Same emitter,
  same billboard, same texture, different curve and different value: one
  boolean, two meshes, exactly as `Debris.blood` already works.
- **A width below one pixel of the internal target is a width of ZERO.** The
  mine's tripwire measured 64 lit pixels at 3.5 cm, 64 at 9 cm and 2192 at
  15 cm: a cliff, not a curve. §27.3 found the same on the ARC-90 at 0.38 m.
  Narrower is not subtler, it is absent — measure the pixels before choosing.
- **A grace period must not be spent in RENDER seconds.** `beamHoldSeconds` is
  "three ticks without a sample" and was decremented by frame `dt`, so below
  ~25 fps a whole grace elapsed inside one frame and every beam strobed. Same
  family as `x -= x*rate*dt`: a duration consumed at frame rate stops existing
  on a machine having a bad time. Clamp the bite, and let an explicit end be
  what ends the thing.
- **A staircase is only a staircase if the solver can step up.** Sliding removes
  the whole velocity component going into a surface, so a 12 cm kerb stops a
  walking player exactly as dead as a wall does. `moveAndSlide` runs the solver
  twice on a blocked step and keeps whichever went further along the floor — it
  cannot climb anything the raised hull would not fit through, and it REJECTS a
  step that would end in mid-air, so walking off a ledge is still walking off a
  ledge. `stepHeight` is 0 for anything that is not a person; a drone that could
  step up would climb the air.
- **A hull resting EXACTLY on a face is a contact.** `sweepBox` compared entry
  times with `>`, so a flush hull tied at t=0 and was reported as no hit — the
  caller then walked into the surface and depenetration shoved it back out,
  forever. Invisible for three milestones because the outcome is "you stand
  still against the wall", which is what walking into a wall looks like. Fatal
  the moment there are stairs: the slide loop PARKS a blocked player flush
  against the step, so a flush hull is the state every climb begins in.
- **A hole cut for a staircase is sized by the climber's HEAD, not the treads.**
  The step-up's first move is to lift the hull, so a player 1.9 m below a slab
  with a 1.8 m hull cannot climb — two treads before the treads themselves would
  foul it. Open the shaft over the whole flight; that is what a stairwell is.
- **Place a flight by where it ARRIVES.** `steps × run` subtracted in your head
  at each call site is the arithmetic that put six floors out of reach. A
  staircase that stops forty centimetres short of its slab is a hole you fall
  down and one that overshoots is a step embedded in concrete. `flightTo` in
  `map/spire.ts`.
- **A geometric point check cannot find an unreachable floor.** Every spawn,
  target and pickup assertion passed on a draft of SPIRE whose upper three levels
  were perfectly formed and completely cut off. `maps.test.ts` floods outward
  from the spawns with the REAL movement solver and asserts every door, vault,
  pickup and station is in the reachable set.
- **A thrown body does not use the player's gravity.** `MOVE.gravity` is tuned
  so a jump peaks at the right height; borrowing it for a grenade cut a level
  throw to eight metres. Throwables carry their own, and a test reads the
  configs and fails any that drifts back.
- **Rotating a vector by a quaternion has a sign, and the identity hides it.**
  The mine's wire direction used `2(xy + wz)` / `2(yz − wx)` — the transpose,
  i.e. the conjugate rotation. A floor mine's orientation is the identity, so
  it was right in every case anyone checked and mirrored on every wall.

### The raid

- **The rules follow the GEOMETRY, not a server flag.** `GameMap.mode` decides
  whether a map respawns you, runs a clock and has doors, because `map dev_room`
  in the console has to switch all three at once and both maps are alive in the
  same process within one keystroke of each other. It also means the client —
  which is told a map id and nothing else — knows which HUD to draw.
- **A channel advances once per TICK, never once per command.** An edge belongs
  in the command loop, because a client draining a backlog of three has three
  chances to have pressed the button. A DURATION does not: the same client would
  extract in six seconds instead of eight. Same family as a grace period spent
  in render seconds.
- **A channel's identity includes everything that could make it a different
  channel.** Cracking half of one vault and finishing another is the obvious
  case; the one that shipped is subtler — a zone has no entity, so every
  extraction had target id 0 and two pads were indistinguishable. Five seconds
  of DOCK completed as five seconds of ROOF.
- **One resolver for the interact key.** Three range checks on the client to
  draw a prompt and three on the server to honour it is six definitions of
  "close enough", and none of them can answer the question that matters — not
  "am I near a vault" but "what would F do RIGHT NOW". `interactionAt` returns
  at most one answer and nearest wins.
- **A thing is map data when both sides have it at the handshake, and
  replicated when it can be EMPTIED.** Zones and routes are map data; vaults and
  bodies are entities, because two clients disagreeing about whether a vault
  still holds anything is two clients disagreeing about whether the last four
  seconds were worth spending.
- **"Extracted" is a flag, not a removal.** An eid of 0 already means
  "unassigned"; recycling it for "left successfully" would have a live
  connection treated as a joining one. The room skips them and the snapshot
  builder drops them, which removes them from everyone's view through the
  removal path that already existed.
- **A teleport's FACING belongs to the client, because the aim does.** A command
  carries absolute angles, so anything authority sets `Rotation.yaw` to survives
  exactly one tick before the client's own aim overwrites it. `tp <station>`
  therefore moved you without ever turning you, in every map, since the console
  was built — and a station's yaw is the whole reason it is a station and not a
  coordinate. The console knows the answer already (it resolved the name out of
  map data) so nothing goes on the wire: `GameClient.setAim`.
- **A dev tool on a raid map needs god mode.** `check:frame` measures the LOOK;
  being killed by a vault guard is noise in that measurement, and the failure
  was silent — the tester died around the sixth station and every later capture
  was of a corpse's camera.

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
  The test of whether the architecture was modular. *The weapons landed early —
  five of them, plus the two-slot loadout — against an M2 frame. §8's promise
  held: three were pure data, the burst and the beam cost one `FireMode` value
  and one branch each. Attachments, the second enemy and skills are untouched.
  See `docs/architecture.md` §24, including what it left open.*

---

## Commands

Bun runs the TypeScript directly. There is no build step and no bundler config.

```bash
bun install
bun run dev          # BOTH, in dev mode → http://localhost:3000
bun run dev:raid     # raid server alone → ws://localhost:8080/ws  (+ /health)
bun run dev:client   # client alone      → http://localhost:3000
bun test             # unit + integration + end-to-end
bun run check        # types, module boundaries, config ids, bandwidth budget
bun run ids:sync     # append ids for new config files
bun run check:palette  # re-derive art-direction §5 from reference/ (needs Pillow)
bun run check:frame    # drive a browser, measure real frames against the budget
STEEL_FRAME_MAP=spire bun run check:frame   # …from the raid map's stations
```

### The maps

| | mode | what it is |
|---|---|---|
| `spire` | raid | **The game.** 96 × 64 m, four levels, one atrium open the whole way up. Three extractions known at insert plus two candidates for the fourth, three vaults at three depths of commitment, seven authored routes. `map/spire.ts` explains what each piece of the layout is trying to do. |
| `m0_room` | sandbox | The greybox the netcode was proved in. Respawn, no clock, no doors. |
| `dev_room` | sandbox | The measuring instrument: stations, targets, the armoury, the physics bay. |

A raid map's rules come from `GameMap.mode`, not from a server flag — so the
console can switch between a raid and a shooting range in one keystroke and the
rules follow the geometry.

### The weapons, and what each is for

Every one of these is a power fantasy first and a stat block second. The numbers
are in `shared/src/config/weapons/`; what they are FOR is here.

| | slot | what it is |
|---|---|---|
| **KR-7 WARDEN** | primary | 620 RPM, 27 dmg. The workhorse — four body shots, a learnable spray, always a defensible answer. The gun everything else is measured against. |
| **WSP-4 STILETTO** | primary | 1020 RPM, 17 dmg, brutal falloff past 14 m. Overwhelming volume inside a room and nearly useless outside one. Six hits to kill in the time the KR-7 lands four. |
| **PLR-3 TRIDENT** | primary | 3-round burst at 1080 RPM with a 0.23 s cooldown, 34 dmg. One burst inside 26 m kills; two outside it. The whole weapon is "land the burst, they drop", and the burst is committed the instant you press. The burst spans 0.11 s — it was 0.08 s, which was fast enough that the three rounds read as one. |
| **ARC-90 CINDER** | primary | 0.73 s wind-up, then 2.5 seconds of continuous piercing beam at 330 dps through up to six bodies, then 0.8 s of venting. No cone, no falloff, no way to stop it once it catches. A siege weapon you point at a corridor. |
| **VK-9** | secondary | 220 RPM, 50 dmg. A tank shell in a pistol frame. The M1 reference gun, now in the hand it always belonged in. |

Controls: `1`/`2` select a slot, `X` and the mouse wheel swap to the other one,
`F` takes a weapon off a rack. `G` throws the selected throwable — HOLD it to
cook a frag — and `V` cycles the belt.

### The throwables, and what each is for

`shared/src/config/throwables/`. A player carries all four; the counts are
server-owned and arrive in the local block, because nothing about a thrown
device is predicted.

| | what it is |
|---|---|
| **M-4 SPLIT** | frag · 120 damage inside 2.2 m, nothing past 6.5 m, 1.5 s fuse. The only one that COOKS: hold `G` and the fuse runs down in your hand, including all the way to zero. |
| **HK-2 SWARM** | seven seekers that fan out on impact and climb to a 3.4 m DOME around it, held on a golden-angle hemisphere. They hang there until somebody comes within 7 m, then chase at a finite turn rate and go off at 1.1 m. The grenade itself never explodes, and the exhaust trails are what draw the dome — the area denial has to be a thing you can see and decide about. |
| **TW-1 PICKET** | a mine that STICKS where it lands — `body.sticky`, so a wall hit stops it dead at the height it hit rather than letting it slide to the floor. Arms after 0.8 s and shines a thin red tripwire along the surface normal: up off a floor, across a room off a wall. Its own line, not the ARC-90's column (§29.7). It trips for its owner too; a trap you can stand behind is cover. |
| **VL-9 CURTAIN** | smoke. No damage worth the name; the cloud is the event, and it is OPAQUE — you cannot shoot through it. The canister outlives its own pop and lies there venting for the life of the cloud, so the cloud has a source you can locate and shoot at. |

Explosive barrels are physics props with health that explode when destroyed, and
they chain — not as a feature, but because a blast damages props and a barrel at
zero health is a blast.
Each weapon's `raiseTicks` is how long it takes to come up — 0.2 s for the
sidearm, 0.6 s for the railgun — and that cost is the whole of what makes
"switch to the sidearm" a real answer to a dry magazine.

### The dev console

Backquote opens it. It replaced the dev panel, which obscured the frame it was
meant to help you judge and owned keys the game wanted — `1`–`9` teleported,
which stopped being free the moment weapons had slots. **There are no dev key
bindings any more.**

```
give <weapon>   equip a weapon into whichever hand its config names
map <name>      switch map — everyone is re-inserted
tp <station>    teleport to one of this map's stations
raid <seconds>  wind the raid clock — `raid 241` is a second before the fourth door
cores <n>       put data cores in your own bag
noclip god freeze  step [ticks]  drones <n>  hp <n>  reset  help
```

Prefixes resolve (`give arc`), tab completes, up and down are history, and the
server's answer is printed — including a refusal, which is the whole reason it
exists. `packages/client/src/ui/console/commands.ts` is the table; it is a pure
function of a string and is tested without a DOM.

The dev room also has an **armoury**: a rack per weapon, derived from the
registry rather than typed out, so a sixth weapon grows a sixth rack. Walk up
and press `F`. `tp armoury` puts you in front of the row.

`bun run dev` sets `STEEL_DEV=1`, which is one switch with three effects: dev
commands accepted, the dev room as the starting map, the feel lab's write
endpoint open. From there `M` switches to `m0_room` and a normal game, without
restarting anything. `bun run --cwd packages/server-raid start` is the plain
server: `m0_room`, no dev, no lab. Dev mode is **opt-in, never "on unless
production"** — a deployment that forgets an env var has to fail closed.

Raid server env: `PORT`, `STEEL_SEED`, `STEEL_PROPS` (sandbox crate count,
default 24), `STEEL_DRONES` (default 0 — see the M2 polish notes), `STEEL_SNAPSHOT_LOSS` (default 0.02
outside production), `STEEL_DEV=1` (dev mode), `STEEL_MAP` (defaults to
`dev_room` in dev mode and **`spire`** otherwise — as of M3 the raid map is the
game; `map m0_room` still switches to the greybox live), `STEEL_FEEL_LAB` (follows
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
- **Players respawn.** *Resolved in M3, and it went the way this predicted —
  but only on the sandbox maps.* An extraction shooter takes your kit, so a
  raid map does not respawn you and your kit stays where you fell. The dev room
  and the greybox keep respawning, because tuning a gun still means dying a few
  hundred times. The rules follow `GameMap.mode`.

Blocking M1 **sign-off**: audio samples (layered transient/body/tail +
round-robins, plus 3–4 impulse responses). The viewmodel is no longer blocking —
five models are wired in, each named by its own weapon's config. Audio has got
*worse* since it was written down: there are now five weapons wanting it and the
ARC-90 needs a shape nothing else does — a wind-up, a catch, a two-and-a-half
second loop and a vent. Its whole legibility to an enemy is currently visual.

Blocking **weapon sign-off** specifically, on top of that: nobody has signed off
the viewmodel poses. The ORIENTATION is settled — all five models are authored
muzzle-at-−X, established by rasterising each glb and looking at it, so `yawDeg`
is −90 and none of them overrides it (`docs/architecture.md` §26.1). The REST
POSE has now had one pass against a real frame, and the rule it was built on
turned out to be measuring the wrong end: `restZ` was `−0.21 − lengthMetres/2`
for every weapon, which fixes the STOCK 21 cm from the eye and lets the muzzle
land wherever the length puts it — 1.07 m on the KR-7, 1.34 m on the ARC-90. A
metre of gun stretching toward the crosshair is what "the weapons feel too far
away" is describing. It is `restZ = −(muzzleMetres − lengthMetres/2)` now, with
`restX`/`restY` scaled to match (§27.1). Still every value is a live slider, and
the distances themselves want a person to sit with them. A narrower viewmodel
FOV is still not built and is still the right long-term answer.

The beam's size is **no longer unmeasured**: the ARC-90's full 28 m discharge
peaks at **1.53% accent coverage** at 1280×720 against art-direction's 3% target
and 5% hard fail. Narrower is not better — at 0.38 m the glow is sub-pixel
against the 320×180 internal target for most of its length and the weapon
disappears, which is what settled `beamGlowMetres` at 1.35.

Since the polish pass it peaks at **0.4%**, and that is a saving rather than a
loss: what went was the catch flare being applied to the COLUMN (a 4.3 m quad
60 cm from your own eye) and the column staying full width when you are looking
straight down it, which are the two things that made it read as a plate rather
than as a beam. §27.3. There is a lot of budget left, and the arcs and the
emitter flare are where it should go.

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
