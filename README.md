# Steel Shadow

Browser-based PvPvE extraction shooter. Monochrome cyberpunk, hi-fi pixel art,
brutal gunplay, permanent gear loss.

See `instructions.md` for the brief, `CLAUDE.md` for the working rules,
`docs/architecture.md` for module boundaries and the wire format, and
`docs/art-direction.md` for the measured palette.

**Current milestone: M0 — Skeleton.** Netcode only. No art, no weapons, no raid
rules. Two capsules in a grey-box room, server-authoritative, with client-side
prediction and reconciliation.

## Running it

Two processes. Bun runs the TypeScript directly; there is no build step.

```bash
bun install

bun run dev:raid      # raid server  → ws://localhost:8080/ws
bun run dev:client    # client       → http://localhost:3000
```

Open `http://localhost:3000` in two tabs and click to capture the mouse.
`WASD` to move, `SPACE` to jump, `CTRL` to crouch, `SHIFT` to sprint, `E` to
shove the crate you are looking at, `ESC` to release the pointer.

While the mouse is captured the page swallows browser shortcuts, because `CTRL`
is crouch and `D` is strafe-right — so crouch-strafing right would otherwise
open the bookmark dialog mid-fight. `ESC`, `F5`, `F11` and `F12` still work.
`CTRL+W` and `CTRL+T` are handled by the browser chrome above the page and are
not cancelable from script; nothing on the web can intercept those.

Query parameters on the client: `?raid=ws://host:port/ws` to point at another
raid server, `?loss=0.1` to raise the dev input-loss rate.

Environment variables on the raid server: `PORT` (default 8080), `STEEL_SEED`,
`STEEL_PROPS` (sandbox crates, default 24), `STEEL_SNAPSHOT_LOSS` (default 0.02
outside production — see below).

## The physics sandbox

The room contains crates simulated by Rapier **on the server only** and
replicated like any other entity: position plus a packed quaternion,
snapshot-interpolated. Nobody predicts a crate, so props need none of the
cross-engine determinism that player movement does — which is exactly why player
movement stays on the swept-AABB solver in `shared/sim/collision.ts`.

Crates are **solid**: they stop you, you can stand on them, and walking into one
shoves it along at the speed you are pushing. Pushing responds in one simulation
tick (33ms) no matter what your latency is — the client cannot predict where a
crate ends up, but it predicts that contact makes it yield, which is enough. Press `E` to shove the one you are
looking at — the impulse lands off-centre, so crates topple rather than slide.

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

## Deliberate friction

Dev builds drop **2% of outgoing snapshots** and a configurable share of
outgoing input packets. This is not a bug. The `Transport` interface promises an
unreliable channel, WebSocket does not deliver one, and the WebRTC swap will
surface every "it always arrives" assumption at once unless loss is a routine
case from day one. Set `STEEL_SNAPSHOT_LOSS=0` to turn it off.
