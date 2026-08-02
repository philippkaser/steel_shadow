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
`WASD` to move, `SPACE` to jump, `CTRL` to crouch, `SHIFT` to sprint, `ESC` to
release the pointer.

Query parameters on the client: `?raid=ws://host:port/ws` to point at another
raid server, `?loss=0.1` to raise the dev input-loss rate.

Environment variables on the raid server: `PORT` (default 8080), `STEEL_SEED`,
`STEEL_SNAPSHOT_LOSS` (default 0.02 outside production — see below).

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
