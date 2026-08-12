# Steel Shadow

Browser-based PvPvE extraction shooter. Monochrome cyberpunk, hi-fi pixel art,
brutal gunplay, permanent gear loss.

See `instructions.md` for the brief, `CLAUDE.md` for the working rules,
`docs/architecture.md` for module boundaries and the wire format, and
`docs/art-direction.md` for the measured palette.

**Current milestone: M3 — the raid, and it is playable end to end.** You insert
at a staggered edge spawn on SPIRE with twelve minutes on the clock. Three
extractions are known at insert and a fourth opens at T-4:00, announced to
everyone. Data cores are in three vaults, each with a guard on it, and four
patrols are between you and them. Standing in an extraction zone for eight
seconds gets you out with what you are carrying; dying leaves it on the floor
for whoever finds it, and there is no respawn. Everything is session-local —
no database yet — so twenty seconds after the clock runs out, everybody is
re-inserted into a fresh raid.

```bash
bun run dev                       # dev room; `map spire` in the console (`) to raid
bun run --cwd packages/server-raid start    # a plain server: spire, no dev
```

The map is 96 × 64 m over four levels with an atrium open the whole way up, and
it needed three things in the solver that nobody had budgeted: step-up (a
four-storey map cannot be climbed by jumping nineteen times), a flush-contact
fix without which step-up never fired, and a grid broadphase M0 had predicted
would be needed "when the map grows". `docs/architecture.md` §31 is the
post-mortem, including the three floors nobody could reach.

**Underneath it: M2 — the look.** The scene renders to a low-res target at
an integer divisor of the output and comes back through spatial GTAO, the
measured split-tone grade, depth haze, an accent composite, bloom, ordered
dither and grain, then a NEAREST upscale. No TAA. M1's vertical slice is
underneath it: lag-compensated hitscan, the complete muzzle event, hit feedback,
death, a sentry drone, and the `leva` labs. What was one weapon is now **five,
carried two at a time** — see "The guns" below.

**The colour budget is counted, not asserted.** art-direction §5 caps accent
pixels at 3% of the frame and fails a frame above 5%, and notes that "a sixth
colour is a bug" is only enforceable if something is actually counting. Two
things count it, using one metric:

```bash
bun run check:palette   # re-derive §5's table from reference/  (needs Pillow)
bun run check:frame     # drive a browser, measure real frames  (needs a dev server)
```

**Three things are blocked and none can be produced here:** audio (layered
transient/body/tail with round-robins, plus 3–4 impulse responses — and the
ARC-90 wants a shape nothing else does: a wind-up, a catch, a long loop and a
vent), M2's font licence, and a reference for the data cores. The fourth
is the one that decides M2: **one image that would be accepted as the target
frame.** Measurement can say where a frame sits relative to the references; it
cannot say which of two defensible grades is wanted. Every look constant is a
live slider for that reason.

## Running it

Bun runs the TypeScript directly; there is no build step.

```bash
bun install
bun run dev           # both processes → http://localhost:3000
```

Open `http://localhost:3000` in two tabs and click to capture the mouse. No
query parameters needed.

`bun run dev` is **dev mode**: it starts in the dev room, accepts dev commands,
and opens the feel lab's write endpoint. The client learns all of that from the
server at the handshake and shows the dev panel by itself, so from there you can
switch to the real map with `M` and play a normal game — everything is reachable
without restarting anything.

A plain server is the other half of that switch:

```bash
bun run --cwd packages/server-raid start    # m0_room, no dev commands, no lab
```

Dev mode is **opt-in**, not "on unless production" — a deployment that forgets
to set an environment variable has to fail closed, because the failure here is a
public server where any client can fly. The two processes separately, if you
want them in separate terminals, are `bun run dev:raid` and `bun run dev:client`.

| Key | |
|---|---|
| `WASD` | move |
| `SPACE` / `CTRL` / `SHIFT` | jump / crouch / sprint |
| `LMB` | fire |
| `RMB` | aim down sights |
| `R` | reload |
| `Q` | use a health pack (1 s channel) |

The viewmodel bobs, leans and dips on landing — all of it view-only, and all of
it on sliders in the feel lab under `locomotion`.
| `ESC` | release the pointer |

While the mouse is captured the page swallows browser shortcuts, because `CTRL`
is crouch and `D` is strafe-right — so crouch-strafing right would otherwise
open the bookmark dialog mid-fight. `ESC`, `F5`, `F11` and `F12` still work.
`CTRL+W` and `CTRL+T` are handled by the browser chrome above the page and are
not cancelable from script; nothing on the web can intercept those.

Query parameters on the client: `?raid=ws://host:port/ws` to point at another
raid server, `?loss=0.1` to raise the dev input-loss rate, `?lab=1` to open the
feel lab and the look lab, `?debug=1` to expose `window.__steel` and
`window.__steelPost`, `?dev=0` to hide the dev panel on a dev server (and
`?dev=1` to force it onto a plain one, where it will say it is inert).

M2 adds four more, all about the frame rather than the game:

| | |
|---|---|
| `?look=1` | The look/perf HUD — internal resolution, target type, draw calls against the 200 budget, the post stack's own CPU cost, and the colour-budget readout. Follows the dev panel otherwise. |
| `?perf=1` | `r3f-perf`. Opt-in because it drives its own display through React state at frame rate, so it perturbs what it measures. The always-available numbers are in the look HUD, which writes `textContent` through refs. |
| `?post=0` | Skip the post stack entirely — a plain forward render. Different from the lab's `bypass`, which still runs the pipeline: use this one when the pipeline itself is the suspect. |
| `?hud=0` | Draw the world and nothing else. The HUD is DOM on glass in front of the frame, and an element screenshot composites it in, so measuring the colour budget with it on measures the interface too. This is what `bun run check:frame` loads. |

### Measuring the look

Nothing about the look is signed off, so the useful thing is not an opinion but
a position relative to the references:

```bash
bun run check:palette                  # re-derive art-direction §5 from reference/
bun run dev                            # in one terminal, then:
bun run check:frame                    # teleport a browser round the dev room and measure
```

`check:frame` prints each station's accent share, the share of the frame above
V=0.85 and below V=0.10, and the same figures for the three reference images, so
"is this frame in the right place tonally" has an answer that is not an
adjective. It needs Chromium and Pillow, which is why it is not part of
`bun run check`.

Environment variables on the raid server:

| | |
|---|---|
| `STEEL_DEV=1` | Dev mode. Set by `bun run dev`. Accepts `C_DEV`, starts in the dev room, opens the feel-lab endpoint — each still individually overridable below. |
| `STEEL_MAP` | Which map to start on. Defaults to `dev_room` in dev mode and `m0_room` otherwise, so `STEEL_MAP=m0_room bun run dev` is a dev server that starts in the greybox. |
| `STEEL_FEEL_LAB` | The lab's write endpoint. Follows `STEEL_DEV` unless set. |
| `PORT` | Default 8080. |
| `STEEL_SEED` | Default 1. |
| `STEEL_PROPS` | Sandbox crates, default 24. |
| `STEEL_DRONES` | Default **0** — drones get in the way of testing PvP. The dev panel spawns them live, and `STEEL_DRONES=3` restores the old default. |
| `STEEL_SNAPSHOT_LOSS` | Default 0.02 outside production — see below. |

**The client does not guess what the server will do.** `S_WELCOME` carries a
capability byte, and the dev panel appears if and only if the server said it
accepts dev commands. `?dev=1` against a production server used to produce a
panel whose every button was silently dropped.

## The dev room

`bun run dev` starts here.

A second map whose only job is to make every part of the game measurable in one
place. Four stations off a central hall, plus the hall itself:

| Station | What it answers |
|---|---|
| **range** | A 90 m lane with dummies at 10, 25, 40, 55 and 90 m. The middle three are the VK-9's falloff breakpoints, so the damage curve is felt rather than read. Waist-high cover at 25 m. |
| **spray** | A flat wall at exactly 20 m, where 1° of spray is 35 cm. Raise `impactSeconds` in the feel lab and a 30-round burst paints its own pattern. |
| **movement** | Step blocks and gap jumps bracketing the *computed* jump apex (0.93 m) and reach (3.61 m), a crouch tunnel at 1.3 m, and a ledge to run off for coyote time. |
| **physics** | A walled crate bay, so a shoved crate stays where it was shoved. Facing the pile, because shooting crates is now half of what it is for. |
| **netcode** | Targets railed at 3 and 6 m/s, and peek corners. A target at 6 m/s covers 1.5 m during a 250 ms rewind — three body widths — so aiming at where it *looks* and where it *is* become visibly different acts. |

Everything measurable in it is **derived from `MOVE` and the weapon config
rather than chosen**, so the room stays honest when those change. What is
deliberately not in it: ramps and anything at an angle. `sim/collision.ts` is
exact against axis-aligned boxes and only against those, so a slope would
quietly make the movement solver approximate — that is a netcode decision, not a
level-design one.

The dummies are **entities, not decals**: tracked in the lag-comp history,
resolved by the same `resolveShot` a player is, reporting the same zones. A
painted target tells you your crosshair was in the right place; these tell you
the server agreed.

### The dev panel

It opens by itself on a dev server, because the server said so at the handshake.
Every button sends a `C_DEV` and changes nothing locally — the server owns all
of it, and a client that toggled its own noclip would simply be corrected back
into the floor.

| Key | |
|---|---|
| `1`–`9` | teleport to a station |
| `M` | swap map, in place, without reconnecting |
| `N` / `G` / `P` / `.` | noclip / god / pause the world / single-step |
| `0` | reset targets and crates |

**Noclip and pause are replicated and predicted**, not a server-side branch:
they ride in the local block as `devFlags`, reach the sim through
`CharacterState.devFlags`, and go through the same shared movement step both
sides run. A dev power the server applied alone would be a correction every tick
for as long as it was on — which is the lesson death already taught
(`architecture.md` §17.2). The toggle itself costs exactly one correction,
because nothing in the command stream can say "you now fly".

A map change is a **re-insertion**, not a mutation: the old map's entities are
destroyed, the collision world is swapped, and every client is welcomed again as
if it had just joined — including resetting its input state, because a client
restarts its tick counter at 0 on `S_WELCOME` and a server still holding
`highestSeenTick` from the old map would reject every command as a duplicate.

## The guns

Five, each defined entirely by its own JSON in
`packages/shared/src/config/weapons/`. Adding one is that file plus
`bun run ids:sync`, which assigns its wire id and regenerates the content index
— no TypeScript to edit. `content.test.ts` enforces that by parsing a weapon
object the code has never seen and firing it.

| | slot | the fantasy |
|---|---|---|
| **KR-7 WARDEN** | primary | The workhorse. 620 RPM, four body shots, a spray you can learn. Always a defensible answer. |
| **WSP-4 STILETTO** | primary | 1020 RPM and a magazine gone in 2.4 seconds. Owns any room you are already in and nothing beyond 30 m. |
| **PLR-3 TRIDENT** | primary | Three rounds in 110 ms, then a beat. One burst kills inside 26 m. Committed the instant you press. |
| **ARC-90 CINDER** | primary | 0.73 s of wind-up, then two and a half seconds of continuous beam through up to six bodies, then 0.8 s of venting. You cannot stop it once it catches. |
| **VK-9** | secondary | A tank shell in a pistol frame. 220 RPM, 50 damage, the gun everything else was tuned against. |

`1`/`2` pick a slot; `X` and the wheel swap; `F` takes a weapon off a rack in
the dev room's armoury. The swap is predicted, and each
weapon's raise time — 0.2 s for the sidearm, 0.6 s for the railgun — is what
makes "switch to the sidearm" a real answer to a dry magazine rather than a free
one. In dev, the panel's PRIMARY row re-issues the loadout on the server.

The design, including the two fire modes that needed code and the four places
that had quietly assumed there was one weapon, is `docs/architecture.md` §24.

Four things about the shared machinery are worth knowing before reading it:

**A fire mode that carries state across ticks pays for it on the wire.** The
burst's unspent rounds and the beam's charge survive between ticks, so they
survive reconciliation, so they are in the local block. That is the real cost of
a new firing behaviour — not the enum value.

**Fire timing accrues in 1/256ths of a tick, not in ticks.** A 30 Hz tick can
only express 1800/n RPM — 600, 900, 450 — and none of these five is on that
list. Credit accrues
at 256 per tick and a shot costs `fireIntervalQ8`, so the rate is exact in the
long run and the arithmetic stays integer, which is what keeps client and
server bit-equal.

**The random cone is keyed on a monotonic counter, not the spray index.** It
used to be `hash32(seed, shotIndex)`, and `shotIndex` resets after every pause —
so every burst of the match drew the *identical* cone sequence and the first
round of each was thrown the same way by the same amount. At the old 2.4° hip
cone that was up to a metre off the crosshair at 25 m, every single time you
opened fire. That is not randomness, it is a per-player aiming bias, and it is
what "the gun does not shoot where I am pointing" was.

**Recoil is split, and the split is the load-bearing decision.** The spray
pattern and the random cone are applied to the BULLET, on both sides, derived
from state that is a pure function of the command stream. The camera kick is a
client-side view effect — and because a command carries absolute yaw and pitch,
the kicked angles are what the server receives and honours. No server→client
angle push, no unpredicted state. The cost is that a modified client can ignore
its own camera kick; it cannot escape the spray pattern, which is the larger of
the two. That trade is written down in `shared/sim/weapons.ts`.

**Commands carry a sub-tick fire stamp.** A 30 Hz tick quantises fire time to
33 ms, which at a 250–400 ms TTK is 8–13% of a kill. One byte per command
removes it.

### What it actually does

The spray pattern is learnable — you pull down against it — so the honest
measure of accuracy is the residual *after* perfect compensation, which is the
random cone alone. A torso is ~0.5 m across and a head ~0.27 m:

| | shot 1 | shot 8 | shot 30 |
|---|---|---|---|
| **ADS @ 10 m** | 0.7 cm | 8 cm | 14 cm |
| **ADS @ 25 m** | 1.7 cm | 20 cm | 34 cm |
| **hip @ 10 m** | 17 cm | 24 cm | 31 cm |
| **hip @ 25 m** | 44 cm | 61 cm | 76 cm |

An aimed first round is on the crosshair, an aimed eight-round burst stays on a
torso at 25 m, and sustained fire stops being reliable — which is the point.
Hip fire is a close-range tool and says so at range: that gap is the ADS button.
`weapons.test.ts` asserts all four of those, so a retune that breaks one is a
design change that has to say so.

## Lag compensation

A flat ring of hitbox volumes and an analytic intersection —
**not** a rewound physics world. 16 ticks × 64 entities × 3 volumes × 8 floats
is 96 KB, and re-broadphasing Rapier per shot is a cost we cannot pay and
cannot make deterministic.

The rewind is `min(rtt/2 + 100 ms, 250 ms)`. **Say the consequence out loud:
with 250 ms of compensation, players will be shot after reaching cover.** That
is the brief's number and it is the correct trade for a browser game with
variable latency. `architecture.md` §11.4 proposes 200 ms; that change has not
been accepted, so it is still 250 and it is one constant.

Wall occlusion is checked against **present-time** geometry, because static
geometry does not move and rewinding it would be a second definition of the map.

## The feel lab

```bash
STEEL_FEEL_LAB=1 bun run dev:raid     # then open ?lab=1
```

Every gun-feel number is a slider. The view half — camera kick, viewmodel kick,
trauma shake, tracers, hitmarker timings — is client-only and always live.

The sim half — rate of fire, cone, damage, reload — is **authoritative**, and
this is the part that is easy to get wrong. Moving those on the client alone
does not change the game; it changes what the client *predicts*, and the server
then disagrees on every shot, so the lab would be measuring its own desync. So
the sim group only appears when the raid server was started with
`STEEL_FEEL_LAB=1`, and every change is POSTed to it. `export` puts the current
values on the clipboard in the shape of the weapon JSON.

## Drones

One type, server-simulated, kinematic rather than a rigid body. Its exposed core
is a ×3 crit zone and it is small, so a drone dies fast to a placed shot and
slowly to a sprayed one.

**It patrols an area the MAP declares.** The room used to hand every map a
hardcoded `{-17..17, -11..11}` — the greybox's interior. On the dev room that
put waypoints inside the physics bay's wall, and a drone flew at one forever,
pinned at zero speed. On top of the per-map area, a drone abandons any waypoint
it stops making progress towards: proving a point is reachable is pathfinding,
and giving up on one is four lines and survives geometry nobody thought about.

**It flies like a machine, not like a cursor.** Three things make that true and
each replaced an assignment:

- **It has to turn before it can shoot.** Yaw and pitch slew at a rate and the
  trigger is gated on actually being pointed at you. Facing snapped instantly
  before, so acquiring somebody behind it and killing them were the same tick —
  which is what "it reacts too fast" is, mechanically.
- **Its height is a damped spring, not a clamp.** It settles, it bobs, and it
  can be knocked off its hover and have to climb back. The old form recomputed
  the whole vertical velocity every tick, so a hit was erased before it could be
  seen.
- **Being shot destabilises it.** Hits knock it bodily off its line and add
  instability that widens its spread, wobbles its aim, blocks its trigger, and
  past a threshold makes it break off and back away.

Measured, one drone, eight seconds in the open: **100 damage if you never shoot
back, 28 if you put aimed single shots into it, 91 if you hold the trigger and
let the spray walk over its head.** Shooting first is worth something, and
aiming is worth more than volume.

All of it is server-side. Nothing new goes on the wire — the client sees a drone
lurch, dip, and stop firing, and infers the rest, which is also the anti-ESP
position. The visible bank into a turn is a pure view effect derived from the
velocity the interpolator already has between its two samples.

**A drone is not solid to player movement in M1.** `architecture.md` §15 lists
three ways to make it solid and recommends server-side rewind for
player-vs-drone, with a prerequisite that is real work and is scoped to M3.
Until then you can walk through one. It is solid to hitscan from the moment it
spawns. **This is still an open design decision.**

## The physics sandbox

The room contains crates simulated by Rapier **on the server only** and
replicated like any other entity: position plus a packed quaternion,
snapshot-interpolated. Nobody predicts a crate, so props need none of the
cross-engine determinism that player movement does — which is exactly why player
movement stays on the swept-AABB solver in `shared/sim/collision.ts`.

Crates are **solid**: they stop you, you can stand on them, and walking into one
shoves it along at the speed you are pushing. The impulse lands off-centre and at
chest height, so leaning on a stack topples it rather than sliding the whole
tower. Pushing responds in one simulation tick (33 ms) no matter what your
latency is — the client cannot predict where a crate ends up, but it predicts
that contact makes it yield, which is enough.

The rule that makes this work over a network is that **a crate is solid only
while it is asleep and unoccupied**, and that flag is replicated. An asleep crate
cannot move, so it is in the same place on the client as on the server however
stale the client's snapshot is — which means colliding with one costs no
prediction corrections at all. A crate in motion is deliberately not solid: its
position is the one thing the two sides cannot agree on, and it is the crate you
are pushing away from yourself.

A crate at rest is also free on the wire: its transform stops changing, the delta
mask comes out empty, and it costs **zero bytes**. Only crates in motion are paid
for.

**Rounds move crates.** A shot carries `impulseNs` — 62 N·s for the VK-9, 40 per
sample for the ARC-90's beam, which is 1200 N·s a second — landed
at the impact point rather than the centre of mass, so a corner hit spins a crate
and a face hit slides it. A crate is 6.1 kg, so one round is a 2 m/s nudge and a
burst sends it across the bay. The number is in honest units but it is
deliberately about 3× a real 5.56 round: a true 3.6 N·s moves a 6 kg crate 5 mm
against floor friction, which is correct and reads as bullets having no power.

Rounds are resolved against **every** crate, not just the solid ones, and that is
a different set from the one movement uses. Movement may only collide against
crates both sides agree on, because it is predicted; the server alone decides
what a round hit. Using the movement set for both would make bullets pass
straight through any crate already in motion — which is every crate you are in
the middle of shooting.

Rounds do **not** push players. That would be movement the client cannot
predict, so every hit would cost a correction, and being shot would shove your
aim.

Known artifact: props are interpolated 100ms in the past like every other remote
entity, while collision uses the newest snapshot — so as a crate settles you can
briefly touch where it *is* while seeing where it *was*, up to about 20cm. It
causes no correction and no snapping. See `docs/architecture.md` §14.

`http://localhost:8080/health` reports tick number, player count, and the
measured per-tick cost against the ≤5ms budget.

## Checks

```bash
bun test              # unit + integration + end-to-end
bun run check         # types, module boundaries, config ids, bandwidth budget
```

`bun run check` is what CI runs. It enforces the rules that CLAUDE.md says are
"on you" until they are automated:

| Check | What it stops |
|---|---|
| `check:boundaries` | `shared` importing an engine; anything outside `render/` and `ui/` importing React |
| `check:ids` | a wire-visible config id being changed, removed, or reused |
| `check:protocol` | a field added to replication that blows the 30 KB/s snapshot budget |

`check:protocol` measures event traffic as well as snapshots. Gunfire is not
state, it is an event, and it is broadcast: every round anyone fires costs every
other client a `SHOT_FIRED` and an `IMPACT`. It derives the worst case from the
LOUDEST weapon in the config rather than the default one — which is not
`rpm / 60` for a burst weapon and is not `rpm` at all for a beam, hence
`sustainedRoundsPerSec`. Eight players all running the ARC-90's beam is
**22.4 KB/s against the 30 KB/s budget — 1.34× headroom**. That is the number
to look at before anyone proposes a faster weapon, and it is why the projection
used to say 1.71×: it was modelling the 220 RPM sidearm.

## The dev console

Backquote. It replaced the dev panel, which obscured the frame it was meant to
help you judge and owned keys the game wanted — `1`–`9` teleported, which
stopped being free the moment weapons had slots. **There are no dev key
bindings any more.**

```
give <weapon>      equip a weapon into whichever hand its config names
map <name>         switch map — everyone is re-inserted
tp <station>       teleport to one of this map's stations
raid <seconds>     wind the raid clock. `raid 241` is a second before the fourth door
cores <n>          put data cores in your own bag
noclip god freeze  step [ticks]   drones <n>   hp <n>   reset   help
```

`raid` is the one M3 could not do without. Everything interesting about a raid
happens at two moments twelve minutes apart, and without it the only way to see
either is to wait.

Prefixes resolve (`give arc`), tab completes, up and down are history, and the
server's answer is printed — including a refusal, which is most of the point:
without it a console cannot tell "the server said no" from "nothing happened".

The dev room has an **armoury** too: one rack per weapon, derived from the
registry rather than typed out, so a sixth weapon grows a sixth rack. Walk up
and press `F`; `tp armoury` puts you in front of the row. Racks are map data
rather than replicated entities — a rack never moves and never runs out, so
both sides already have everything they need — and the range check has one
implementation, shared, so the prompt and the key can never disagree.

## The raid

`shared/src/map/spire.ts` explains what each piece of the layout is trying to
do; the short version is that the loot is deeper than the doors, verticality is
one-way in a hurry, and the three known extractions are as far apart as the map
allows. The fourth is a coin flip between the middle of the atrium floor and the
north gallery — the two most contested squares on the map, because T-4:00 is
supposed to be bad news rather than a convenience.

| | |
|---|---|
| **Clock** | 12 minutes. The fourth door opens at T-4:00 and is announced. |
| **Extraction** | Stand in the zone for 8 seconds. Leaving resets it; being shot does not (`docs/architecture.md` §31.4 argues with itself about that). `STATE.Extracting` is replicated, so everybody can see you doing it. |
| **Vaults** | Three, holding 2/2/4 data cores. Four seconds to crack, standing still, with a guard on each. |
| **Death** | No respawn. Your cores, your spare ammunition and your packs stay where you fell until the raid ends. 1.5 seconds to strip a body. |
| **Enemies** | Four patrols and three vault guards, on authored routes. A guard is a route of one node plus a leash — it will leave its post to shoot you and it will go back. |

What M3 deliberately did not do: weapons are not lootable off a body (that needs
somewhere to put the one you are holding, which is M4's inventory screen), there
is no fall damage, and **area-of-interest culling still is not built** — which
`docs/architecture.md` §5.3 scopes to M3 and calls the only anti-wallhack a
browser client gets. The bandwidth budget holds without it, which is exactly why
it did not get built, and that is not a good reason.

## Deliberate friction

Dev builds drop **2% of outgoing snapshots** and a configurable share of
outgoing input packets. This is not a bug. The `Transport` interface promises an
unreliable channel, WebSocket does not deliver one, and the WebRTC swap will
surface every "it always arrives" assumption at once unless loss is a routine
case from day one. Set `STEEL_SNAPSHOT_LOSS=0` to turn it off.
