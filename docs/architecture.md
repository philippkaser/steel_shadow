# Steel Shadow — Architecture

**Status:** proposal for review. Nothing here is built. The two files this document
exists to settle are `shared/ecs/components.ts` and `shared/protocol/messages.ts`,
because the brief is right that everything else couples through them.

---

## 1. Module boundaries

Four packages. The dependency graph is a tree, enforced in CI.

```
                    ┌──────────────┐
                    │    shared    │   no I/O, no three.js, no bun, no DOM
                    └──────┬───────┘   pure TS + ambient wasm types
             ┌─────────────┼─────────────┐
             ▼             ▼             ▼
      ┌────────────┐ ┌───────────┐ ┌────────────┐
      │ server-raid│ │  client   │ │server-meta │
      └─────┬──────┘ └───────────┘ └─────┬──────┘
            │        signed HTTP         │
            └────────────────────────────┘
                   (result submission only)
```

**Rules, enforced by a dependency-cruiser (or `bun x depcruise`) check in CI:**

1. `shared` imports nothing from the other three. If `shared` needs to import
   `three` or `bun:sqlite`, the abstraction is wrong.
2. `client` never imports from `server-raid` or `server-meta`. Not even types —
   shared types live in `shared`.
3. `server-raid` never imports a database driver. This is the brief's rule and it
   should be a lint failure, not a convention.
4. `server-raid` and `server-meta` never import from `client`.
5. **Nothing outside `client/src/render` and `client/src/ui` may import `three`,
   `@react-three/fiber`, or `react`.** This is the mechanical enforcement of the
   "React is a view layer" rule. The game loop physically cannot call `setState`
   if it cannot import React.

`shared` is where the sim lives. Movement integration, weapon fire timing, spray
pattern evaluation, damage calculation, and ray-vs-hitbox intersection are all in
`shared` and are all pure functions over ECS component arrays. The client calls
them for prediction; the server calls them for authority. **There is exactly one
implementation of each.** Any gameplay rule that exists in two places will diverge,
and the divergence will show up as prediction jitter that takes a week to find.

---

## 2. Folder structure

```
steel-shadow/
├── package.json              # bun workspaces
├── bunfig.toml
├── docs/
│   ├── architecture.md
│   └── art-direction.md
├── tools/
│   ├── protocol-size.ts      # asserts snapshot size vs bandwidth budget
│   ├── palette-audit.ts      # asserts colour-pop coverage (see art-direction §5)
│   ├── config-lock.ts        # assigns/validates stable numeric config ids
│   └── bake/                 # lightmap + texture downsample pipeline
└── packages/
    ├── shared/
    │   └── src/
    │       ├── protocol/
    │       │   ├── messages.ts     ★ COUPLING POINT — ids + layouts
    │       │   ├── quantize.ts     ★ pack/unpack, one definition each
    │       │   ├── writer.ts       # BinaryWriter over DataView
    │       │   └── reader.ts       # BinaryReader over DataView
    │       ├── ecs/
    │       │   ├── components.ts   ★ COUPLING POINT — all component stores
    │       │   ├── world.ts        # world creation, entity budget
    │       │   └── queries.ts      # named bitECS queries, defined once
    │       ├── sim/
    │       │   ├── constants.ts    # TICK_HZ, TICK_MS, LAG_COMP_MAX_MS, ...
    │       │   ├── movement.ts     # the deterministic character step
    │       │   ├── weapons.ts      # fire timing, spray eval, damage curve
    │       │   ├── hitscan.ts      # ray vs capsule/sphere. no engine deps.
    │       │   ├── recoil.ts       # spring-damper, shared with the feel lab
    │       │   └── rng.ts          # xorshift128, explicit seed, no Math.random
    │       ├── config/
    │       │   ├── weapons/*.json
    │       │   ├── enemies/*.json
    │       │   ├── skills/*.json
    │       │   ├── materials.ts
    │       │   ├── schema.ts       # zod schemas, validated at build time
    │       │   ├── registry.ts     # glob → id-indexed tables
    │       │   └── ids.lock.json   # ★ stable numeric ids — see §8
    │       └── types/
    ├── server-raid/
    │   └── src/
    │       ├── index.ts            # bun serve, one process = N rooms or 1
    │       ├── room.ts             # match lifecycle, 12-min timer
    │       ├── tick.ts             # the 30Hz loop
    │       ├── net/               # ws framing, per-client send budget, AoI
    │       ├── lagcomp.ts          # hitbox ring buffer + rewind
    │       ├── ai/                 # behaviour node implementations
    │       ├── loot.ts             # seeded, re-derivable by meta
    │       └── result.ts           # signs + POSTs the RaidResult
    ├── server-meta/
    │   └── src/
    │       ├── index.ts            # bun serve, HTTP/JSON
    │       ├── db/                 # postgres, migrations
    │       ├── stash.ts
    │       ├── loadout.ts
    │       ├── ticket.ts           # signs match tickets, escrows loadouts
    │       └── applyResult.ts      # idempotent, validating
    └── client/
        └── src/
            ├── net/
            │   ├── transport.ts        # the interface
            │   ├── wsTransport.ts
            │   ├── webrtcTransport.ts  # later, must require no game changes
            │   ├── prediction.ts       # input buffer, replay, reconcile
            │   └── interpolation.ts    # 100ms buffer, snapshot lerp
            ├── game/
            │   ├── loop.ts             # fixed-step accumulator, not useFrame
            │   ├── localPlayer.ts
            │   └── systems/
            ├── render/                 # ONLY place allowed to import three/R3F
            │   ├── Scene.tsx           # builds the graph once
            │   ├── useGameFrame.ts     # the single useFrame, priority-ordered
            │   ├── post/               # the pass stack
            │   ├── materials/
            │   └── particles/
            ├── ui/                     # ONLY other place allowed to import react
            │   ├── hud/
            │   ├── inventory/
            │   └── feelLab/            # /feel route, leva
            └── audio/
```

---

## 3. The tick, and where authority lives

```
SERVER, every 33.333 ms:
  1. drain input queue          (apply newest unprocessed cmd per client)
  2. movement step              shared/sim/movement.ts
  3. rapier step                (world geometry collision only)
  4. write back transforms      rapier → ECS Position
  5. snapshot hitboxes          → lag-comp ring buffer (this tick)
  6. resolve fire events        rewind, hitscan, damage      ← uses step-5 history
  7. AI step                    (drones on a 3-tick stagger)
  8. raid rules                 timer, zone open, extraction progress
  9. build + send snapshots     per-client AoI, delta vs their acked baseline

CLIENT, every rAF:
  A. sample input → command, stamp with predicted tick, send (+2 redundant)
  B. predict: apply command locally via the SAME shared/sim/movement.ts
  C. on snapshot: reconcile — rewind to acked tick, replay unacked commands
  D. interpolate remotes at (now − 100ms)
  E. useFrame: read ECS arrays → mutate Object3D refs
```

**Rapier is authoritative only during step 3, and only for collision against static
world geometry.** ECS `Position` is the source of truth everywhere else. Two systems
holding transforms is the standard way this architecture rots; the rule is that
`Position` is written by exactly two places (movement step, rapier write-back) and
read by everything.

### Players should use a kinematic character controller, not dynamic bodies

Prediction only works if client and server produce identical results from identical
inputs. Rapier's `KinematicCharacterController` (capsule shapecast + slide) is
deterministic given the same wasm binary, same fixed timestep, and no threading —
all of which we control. A dynamic rigid body with a friction solver is not
reproducible enough, because solver iteration counts interact with the rest of the
world's contents. **Use `KinematicCharacterController` for players and drones.
Use dynamic bodies only for shell casings and gibs, which are client-side cosmetic
and never networked.**

### Sub-tick shot timestamps

A 30 Hz tick quantises fire time to 33 ms, which at a 250–400 ms TTK is 8–13% of a
kill. Fire commands carry a `subtick` byte (0–255 mapping to 0–33.33 ms within the
tick). The server uses `tickTime + subtick` as the rewind target. This costs one
byte and removes a whole class of "I shot first" complaints. Same applies in
reverse — the client stamps the input command, the server honours it, clamped so a
client can't claim to have fired in the future or more than one tick in the past.

---

## 4. Lag compensation — do not rewind Rapier

The brief says "rewind hitboxes to shooter's render time, clamped to 250ms". The
important word is **hitboxes**. Rewinding the Rapier world means re-inserting
colliders and re-broadphasing, which at 8 players × 30 Hz is a per-shot cost we
cannot pay and cannot make deterministic.

Instead: a plain ring buffer of hitbox volumes, and analytic intersection.

```
HistoryBuffer  (Float32Array, flat, no allocation)
  16 ticks × 64 entities × 3 volumes × 8 floats = 98 304 B   (~96 KB)

per volume: [ ax, ay, az, bx, by, bz, radius, flags ]
  head  → sphere    (a == b)
  torso → capsule
  legs  → capsule
```

16 ticks is 533 ms of history against a 250 ms clamp — comfortable headroom for
jitter. 96 KB is nothing.

Resolution of one shot:

```
rewindMs = clamp(clientRttHalf + INTERP_BUFFER_MS, 0, LAG_COMP_MAX_MS)   // 250
targetTime = serverTime(tick) + subtickMs - rewindMs
(t0, t1, alpha) = bracket(targetTime)
for each candidate entity in the shooter's AoI:
    volume = lerp(history[t0][e], history[t1][e], alpha)
    hit    = rayVsCapsule(origin, dir, volume)      // shared/sim/hitscan.ts
pick nearest hit, subject to a wall check against the CURRENT static world
```

Two details that matter:

- The **wall occlusion check uses present-time static geometry**, not rewound —
  static geometry doesn't move, and doing the raycast against Rapier once (not per
  candidate) is cheap.
- `rayVsCapsule` lives in `shared` and has no engine dependency, so the feel lab
  and the unit tests can call it directly. Lag comp is the single highest-value
  thing to unit-test in this project; it is also the thing most likely to be
  subtly wrong for six months.

**Accept the consequence and say it out loud in the design:** with 250 ms of
compensation, players *will* be shot after reaching cover. That is the correct
trade for a browser game with variable latency, but it interacts badly with an
extraction shooter's permanent-loss stakes. Consider clamping to 200 ms and
publishing the number.

---

## 5. Network protocol

Little-endian throughout (`DataView` with `littleEndian = true`; matches every
target CPU). Message id is always byte 0. **Client→server ids are `0x01–0x7F`,
server→client are `0x80–0xFF`** — so a misrouted packet is detectable in one
comparison.

### 5.1 Quantisation (`shared/protocol/quantize.ts`)

| Quantity | Wire | Range | Precision |
|---|---|---|---|
| Position X/Z | `u16` | −256 … +256 m | 7.81 mm |
| Position Y | `u16` | −64 … +192 m | 3.91 mm |
| Velocity | `i16` × 3 | ±128 m/s | 3.91 mm/s |
| Yaw | `u16` | 0 … 2π | 0.0055° |
| Pitch | `i16` | ±π/2 | 0.0027° |
| Unit direction | `i16` × 2 | octahedral | ≈0.005° |
| Normalised scalar | `u8` | 0 … 1 | 1/255 |
| Sub-tick offset | `u8` | 0 … 33.33 ms | 0.13 ms |

World bounds are a compile-time constant shared by both sides. If a map ever needs
to exceed them, that is a protocol version bump, not a runtime parameter.

### 5.2 `C_INPUT` — `0x02` (hot path, 30 Hz, unreliable-tolerant)

Carries the newest command plus up to 7 previous ones. Redundancy is how we survive
packet loss without retransmission, and it is what makes the WebRTC swap in §6 a
non-event.

| Off | Type | Field |
|---|---|---|
| 0 | `u8` | `0x02` |
| 1 | `u32` | `clientTick` — tick of the *newest* command |
| 5 | `u16` | `lastServerTick` — newest snapshot applied (delta baseline ack) |
| 7 | `u8` | `count` (1–8) |
| 8 | — | `count` × command record, **oldest first** |

Command record — 8 bytes:

| Off | Type | Field |
|---|---|---|
| 0 | `u16` | `buttons` bitfield |
| 2 | `i8` | `moveX` (−127…127 → −1…1) |
| 3 | `i8` | `moveY` |
| 4 | `u16` | `yaw` |
| 6 | `i16` | `pitch` |

`buttons`: `0` fire · `1` ads · `2` reload · `3` jump · `4` crouch · `5` sprint ·
`6` interact · `7` use · `8` leanL · `9` leanR · `10` melee · `11–15` reserved.

There is no `dt` field: at a fixed 30 Hz tick, one command *is* one tick, and dt is
implicit. A client that sends commands faster than 30 Hz has them dropped; slower,
and the server repeats the last command (with `fire` masked off, so packet loss
cannot cost you ammo).

**Size:** 8 + 3×8 = **32 B** at 30 Hz ≈ **0.96 KB/s up**.

### 5.3 `S_SNAPSHOT` — `0x82` (hot path, 30 Hz)

| Off | Type | Field |
|---|---|---|
| 0 | `u8` | `0x82` |
| 1 | `u32` | `serverTick` |
| 5 | `u32` | `ackedClientTick` — last input consumed from *this* client |
| 9 | `u16` | `baselineTick` — 0 means keyframe |
| 11 | `u8` | `flags` — bit0 keyframe, bit1 more-follows |
| 12 | `i8` | `inputBacklog` — commands still queued for this client, −1 if none |

`inputBacklog` is the feedback signal for the client's tick-rate steering. Client
and server both run at 30Hz but from unrelated clocks (rAF against a timer
deadline), so without a control loop the server's input queue wanders between
empty and backed up — and an empty queue means the server has no command for a
tick the client has already predicted. See §14.

**Local player block — always full, never delta** (23 B). Reconciliation needs an
unambiguous authoritative state every tick; delta-compressing it saves 15 bytes and
costs a class of bug.

| Type | Field |
|---|---|
| `u16`×3 | `posX/Y/Z` |
| `i16`×3 | `velX/Y/Z` |
| `u16` | `yaw` (server-applied recoil is authoritative) |
| `i16` | `pitch` |
| `u8` | `health` |
| `u8` | `stateFlags` — grounded, crouched, ads, reloading, extracting, downed |
| `u8` | `weaponSlot` |
| `u16` | `ammoMag` |
| `u16` | `ammoReserve` |

**Entity section:**

| Type | Field |
|---|---|
| `u8` | `removedCount` |
| `u16`×N | removed entity ids |
| `u8` | `entityCount` |
| … | per-entity record |

Per-entity record (2 B header + present fields):

| Type | Field | Present when |
|---|---|---|
| `u16` | `entityId` | always |
| `u8` | `changeMask` | always |
| `u16`×3 | position | bit 0 |
| `u16`+`i16` | yaw, pitch | bit 1 |
| `i16`×3 | velocity | bit 2 |
| `u8` | `stateFlags` | bit 3 |
| `u8` | `health` | bit 4 |
| … | spawn descriptor | bit 5 |
| `u32` | orientation — smallest-three quaternion | bit 6 |

Bit 6 exists for entities that tumble: physics props, and later dropped kit and
debris. Players never set it — they replicate `yaw`/`pitch` instead, which is
smaller and is what the sim actually stores. A packed quaternion is 4 bytes for
under 0.2° of error, against 16 for four floats.

Spawn descriptor: `u8 archetype`, `u16 configId`, `u8 team`, `u8 nameLen`,
`utf8[nameLen]`. Sent once when the entity enters the client's interest set; if a
snapshot carrying it is lost, the next keyframe re-sends it.

**Budget check** — 7 remote players + 20 drones, all moving:

```
header 12 + local 23 + removed 1 + count 1
  7 players × (2+1+6+4+1) =  98 B
 20 drones  × (2+1+6+4+1) = 280 B
                            -------
                            415 B/tick
415 × 30 Hz               = 12.5 KB/s
+ TCP/IP + WS framing @30pps ≈ 1.3 KB/s
                            -------
                          ≈ 13.8 KB/s   against a 30 KB/s budget
```

**The 14 bytes per entity above exclude velocity, and that is load-bearing.**
Remote entities are snapshot-interpolated between received positions; nothing
reads their velocity. Replicating it anyway would add 6 B per moving entity per
tick — 18.2 KB/s instead of 13.4, about 30% of the budget, for a field with no
consumer. As implemented, remote velocity is left at zero so the delta mask never
sets the bit and server and client baselines cannot disagree. `CHANGE.Velocity`
stays in the protocol for the case that will eventually want it: extrapolating an
entity whose interpolation buffer has run dry. `tools/protocol-size.ts` asserts
this in CI.

That fits, with roughly 2× headroom — but only because of two things that must be
built, not deferred:

1. **Area-of-interest culling.** Without it, 40 drones instead of 20 puts us at
   ~21 KB/s before events, and a bigger map makes it worse. AoI is also the *only*
   anti-wallhack we get (§10).
2. **Drone rate limiting.** Drones outside 30 m update at 10 Hz on a stagger, not
   30 Hz. Costs nothing visually at 100 ms interpolation.

`tools/protocol-size.ts` should assert this budget in CI against a synthetic
worst-case room, so a component added to the replication mask fails the build
rather than the playtest.

### 5.4 `S_EVENT_BATCH` — `0x83` (reliable, sequenced)

Events cannot be delta-compressed or dropped — a missed `KILL` is a missed kill.
Sequenced with an ack, resent on the next tick until acked. Over WebSocket this is
redundant (TCP already guarantees it) but it is what lets §6's WebRTC swap happen
without touching game code.

| Off | Type | Field |
|---|---|---|
| 0 | `u8` | `0x83` |
| 1 | `u32` | `serverTick` |
| 5 | `u16` | `eventSeq` |
| 7 | `u8` | `count` |
| 8 | — | `count` × { `u8 type`, `u8 len`, `u8[len]` } |

| Id | Event | Payload |
|---|---|---|
| `0x01` | `SHOT_FIRED` | `u16 shooter`, `u16 weaponId`, `u16 shotIndex`, `u16×3 origin`, `i16×2 dirOct`, `u8 subtick` |
| `0x02` | `IMPACT` | `u16×3 pos`, `i16×2 normalOct`, `u8 material`, `u8 flags` |
| `0x03` | `HIT_CONFIRM` | `u16 victim`, `u8 damage`, `u8 flags` (headshot/armour) |
| `0x04` | `DAMAGE_TAKEN` | `u16 attacker`, `u8 damage`, `u16 dirYaw` |
| `0x05` | `KILL` | `u16 killer`, `u16 victim`, `u16 weaponId`, `u8 flags` |
| `0x06` | `RELOAD` | `u16 entity`, `u8 phase` |
| `0x07` | `EXTRACT` | `u8 zoneId`, `u16 entity`, `u8 phase`, `u8 progress` |
| `0x08` | `ZONE_OPEN` | `u8 zoneId`, `u16×3 pos`, `u16 radiusCm` |
| `0x09` | `LOOT` | `u16 entity`, `u16 containerEid`, `u16 itemInstance` |
| `0x0A` | `RAID_END` | `u8 reason`, `u8 survived` |

Note `HIT_CONFIRM` goes **only to the shooter** and `DAMAGE_TAKEN` **only to the
victim**. Broadcasting either is a free ESP feed.

### 5.5 Remaining messages

| Id | Name | Notes |
|---|---|---|
| `0x01` | `C_HELLO` | `u8 protoVer`, `u16 tokenLen`, token bytes (the signed match ticket) |
| `0x03` | `C_ACTION` | interact / loot / equip / drop — reliable, sequenced, ack'd |
| `0x04` | `C_PING` | `u32 clientTimeMs` |
| `0x05` | `C_ACK_EVENT` | `u16 eventSeq` |
| `0x06` | `C_DEV` | `u8 cmd`, `i32 arg` — dev room only; **dropped entirely unless the server was started with `STEEL_DEV=1`** |
| `0x80` | `S_WELCOME` | `u8 protoVer`, `u16 yourEntityId`, `u32 serverTick`, `u16 mapId`, `u32 raidEndTick`, `u32 weaponSeed`, `u8 flags` (`WELCOME_FLAG` — what this server will honour) |
| `0x81` | `S_REJECT` | `u8 reason` (bad ticket, version mismatch, room full) |
| `0x84` | `S_PONG` | echo + `u32 serverTimeMs` |
| `0x85` | `S_INVENTORY` | full inventory state, reliable, **only on change** — not per tick |
| `0x86` | `S_RAID_STATE` | timer, zone states — 1 Hz, it changes slowly |

**`protoVer` is checked in `C_HELLO` and mismatches are rejected with a message the
UI can show.** A browser game will have stale tabs connected across a deploy; this
is not hypothetical.

---

## 6. The `Transport` interface

The one thing that makes the WebRTC swap real rather than aspirational:

```ts
export interface Transport {
  send(bytes: ArrayBufferView, channel: Channel): void;
  onMessage(cb: (bytes: DataView, channel: Channel) => void): void;
  onStateChange(cb: (s: TransportState) => void): void;
  close(): void;
  readonly rttMs: number;
  readonly state: TransportState;
}

export const enum Channel {
  Unreliable = 0,   // C_INPUT, S_SNAPSHOT      — droppable, latest-wins
  Reliable   = 1,   // hello, events, inventory — ordered, guaranteed
}
```

`wsTransport` implements both channels over one socket (reliability is free, order
is free). `webrtcTransport` maps `Unreliable` to a datagram channel with
`maxRetransmits: 0, ordered: false` and `Reliable` to a second ordered channel.
**Because game code already treats `Unreliable` as droppable — via input redundancy
(§5.2) and delta baselines (§5.3) — nothing above the transport changes.** Build
the WS transport in M0 with these semantics *pretended*, and drop 2% of outgoing
snapshots in dev builds so the pretence is tested. If you don't inject loss from
day one, the WebRTC swap will surface a year of latent assumptions at once.

---

## 7. ECS component list

`bitECS`, SoA, one `World` per raid on the server and one on the client. Entity
budget 4096 (id fits `u16` with room for generation bits).

### Shared — replicated

| Component | Fields | Notes |
|---|---|---|
| `Position` | `x,y,z: f32` | source of truth for transforms |
| `Rotation` | `yaw,pitch: f32` | players/drones; no roll |
| `Orientation` | `x,y,z,w: f32` | free-rotating entities only |
| `Velocity` | `x,y,z: f32` | |
| `NetworkId` | `id: ui16` | wire id, stable for entity lifetime |
| `Replicated` | `mask: ui8, priority: ui8, lastSentTick: ui32` | drives §5.3 |
| `Owner` | `clientId: ui16` | 0 = server-owned |
| `Health` | `current: ui16, max: ui16, lastDamageTick: ui32` | |
| `Team` | `id: ui8` | |
| `MoveState` | `flags: ui8, coyoteTicks: ui8, lastGroundTick: ui32` | grounded/crouch/ads/sprint |
| `WeaponSlot` | `configId: ui16, ammoMag: ui16, ammoReserve: ui16, nextFireTick: ui32, shotIndex: ui16, shotSeq: ui16, reloadEndTick: ui32` | `shotIndex` drives the spray; `shotSeq` is monotonic and keys the cone (§19.1) |
| `Hitbox` | `configId: ui16` | *dimensions live in config, not per-entity* |
| `Extracting` | `zoneId: ui8, startTick: ui32, progressTicks: ui16` | |
| `Corpse` | `ownerClientId: ui16, despawnTick: ui32` | |

Tags (zero-size): `PlayerTag`, `DroneTag`, `LootTag`, `ContainerTag`, `ExtractZoneTag`.

### Server-only

| Component | Fields |
|---|---|
| `AIState` | `behaviour: ui8, targetEid: ui16, alertLevel: ui8, lastSeenTick: ui32, nodeIndex: ui8` |
| `Perception` | `fovCos: f32, rangeSq: f32, lastLosTick: ui32` |
| `PatrolRoute` | `routeId: ui16, nodeIndex: ui8, waitUntilTick: ui32` |
| `LootTable` | `tableId: ui16, seed: ui32, opened: ui8` |

### Client-only

| Component | Fields |
|---|---|
| `RenderRef` | `index: ui32` — into a plain JS array of `Object3D` |
| `PrevTransform` | `x,y,z,yaw,pitch: f32` — for render-time smoothing |
| `Predicted` | tag — the local player only |
| `AudioEmitter` | `busId: ui8, lastPlayTick: ui32` |

### Inventory is deliberately not in the ECS

Inventory is variable-length, sparse, and cold. bitECS is for fixed-size hot data
touched every tick. Inventory lives in a side table on the server —
`Map<eid, ItemInstance[]>` — replicated with `S_INVENTORY` only when it changes,
and never touched by the tick loop. Forcing it into SoA components would mean a
fixed max slot count and a lot of wasted TypedArray, for zero benefit.

---

## 8. Adding a weapon, an enemy, or a skill

The brief's M5 test — "if adding a weapon touches more than its own config file and
assets, the design failed". Here is the mechanism that makes that true, plus the
test that enforces it.

### Stable numeric ids

Config ids go on the wire (`weaponId` in `SHOT_FIRED`, `configId` in the spawn
descriptor), so they cannot be derived from filenames or array order — a rename or
an alphabetical reshuffle would silently repoint every id.

`shared/src/config/ids.lock.json` is a committed, append-only map:

```json
{ "weapon": { "vk9": 1, "hs3_carbine": 2 },
  "enemy":  { "sentry_drone": 1 },
  "skill":  { "steady_hands": 1 } }
```

`tools/config-lock.ts` runs in CI: new config files get the next free id appended;
**removing or changing an existing id fails the build.** Retired content gets a
`"retired": true` flag, never a reused id.

### A weapon is data

`shared/src/config/weapons/vk9.json`:

```jsonc
{
  "name": "VK-9",
  "fireMode": "auto",            // enum → strategy table, see below
  "rpm": 680,
  "damage": { "base": 34, "headMult": 2.1, "falloff": [[0,1],[25,1],[55,0.62]] },
  "magazine": 30,
  "reloadMs": { "tactical": 1850, "empty": 2400 },
  "adsMs": 180,
  "spray": [[0,0],[0.1,0.9],[0.3,1.7], /* … 30 entries, degrees, deterministic */],
  "cone": { "hipBase": 2.4, "adsBase": 0.15, "bloomPerShot": 0.22, "decayPerSec": 3.1 },
  "recoil": {
    "camera":    { "kick": 1.4, "stiffness": 120, "damping": 14, "returnFrac": 0.70 },
    "viewmodel": { "kick": 3.2, "stiffness": 210, "damping": 18, "returnFrac": 0.95 }
  },
  "hitbox": "humanoid_std",
  "audio": { "fire": "vk9_fire", "tail": "vk9_tail", "reload": "vk9_reload" },
  "assets": { "viewmodel": "weapons/vk9/vm.glb", "world": "weapons/vk9/world.glb" }
}
```

Drop the file in, run the build, and it exists — client, server, feel lab and
loadout screen. The `returnFrac: 0.70` is the brief's "returns to ~70% of origin"
made into a per-weapon number, which is where it belongs.

The **only** case that touches code is a genuinely new *behaviour* — a charge-up
weapon, say. That adds one `fireMode` enum value and one entry in the strategy
table in `shared/sim/weapons.ts`. One enum, one file, one function. Same pattern for
enemies (`behaviour` names index a node table in `server-raid/src/ai/`) and skills
(`SkillEffect` is a tagged union with one resolver per tag, applied to a stat block
before the sim reads it — skills never branch inside sim code).

### The enforcing test

```
test("adding a weapon touches only config and assets", ...)
```

A test that reads `git diff --name-only` against the merge base and asserts that a
changeset adding `config/weapons/*.json` modifies nothing under `sim/`, `render/`,
`net/`, or `ai/` — unless it also adds a `fireMode`, in which case exactly one sim
file may change. Write this in M0. It is worthless in M5, because by then the
violations already exist.

---

## 9. Raid server ↔ meta service

The brief's rule — raid server never writes the DB — is right and the interesting
part is what makes it *safe*, because "the raid server reports a result and the meta
service applies it" is an item-duplication exploit unless the meta service verifies
rather than trusts.

```
1. matchmaker → meta:  create match, players P1..P8, loadouts L1..L8
2. meta:               ESCROW — move each loadout's items stash → in_raid,
                       row-locked, in one transaction
3. meta:               issue signed ticket per player (Ed25519):
                       { matchId, playerId, loadoutSnapshot, lootSeed, exp }
4. meta → raid server: match config + lootSeed + public key set
5. player → raid:      C_HELLO carrying the ticket
6. raid:               verify signature locally. NEVER queries the DB.
7. …12 minutes…
8. raid → meta:        signed RaidResult { matchId, per-player { survived,
                       extractedItemIds[], killedBy } }
9. meta:               validate, apply, idempotent on matchId
```

**Why this is safe:**

- **Escrow.** The items are already out of the stash at step 2. A player cannot
  enter two raids with the same gun, and a raid-server crash cannot duplicate it.
- **`lootSeed` is issued by meta.** The raid server derives in-raid loot from it
  deterministically. At step 9 the meta service **re-derives the same loot set** and
  rejects any extracted item that is neither escrowed-in nor derivable from the
  seed. This is what stops a compromised raid server from minting items, and it
  costs one function that both services import from `shared`.
- **Idempotent on `matchId`.** Step 9 will be retried; it must be safe.
- **Timeout policy.** If no result arrives within `raidDuration + grace`, meta
  resolves the match itself under a stated policy. **I need your decision on what
  that policy is** — see the review notes. Silence here means the first server crash
  eats eight players' kit and there is no code path to give it back.

The raid server holds no durable state, so it can be killed and rescheduled freely,
which is the point.

---

## 10. Risks I think are underestimated

Ordered by how expensive they are to fix late.

1. **SSR + GTAO at 640×360 with no TAA is a genuine conflict, not a tuning problem.**
   Both techniques are normally *temporally* accumulated; that's how they get from
   noisy to clean. The brief bans TAA (correctly — it destroys pixel art) and then
   asks for both. At 640×360 with spatial denoising only, SSR on a wet floor will
   crawl and boil under camera rotation, and it will be worst exactly where it is
   most visible.
   **Recommendation:** cut SSR. Use **planar reflections** for the wet floors —
   they are flat, there are few of them, a mirrored camera pass at quarter res is
   cheap, and it is temporally stable by construction. It will also look *better*
   than SSR, which cannot reflect anything off-screen — a serious limitation in
   tight interiors. For AO, bake into lightmaps for static geometry and run a small
   spatial-only GTAO with a fixed (screen-space, not frame-varying) sample rotation
   for dynamic objects. A fixed pattern with no temporal jitter means the noise is
   *static*, which reads as texture rather than shimmer, and at 360p with dither on
   top it disappears.

2. **Shader compilation stalls.** In WebGL, the first draw with a new program can
   block for 100–400 ms. The first muzzle flash of every session will hitch, and it
   will hitch during a gunfight. Fix: `KHR_parallel_shader_compile`, and a warmup
   pass during map load that renders one triangle with every material/permutation
   off-screen. Cheap to build in M2, miserable to retrofit.

3. **Cheating, and the fact that colour-pop cores make it worse.** A browser client
   with permanent item loss is the maximum incentive there is, and the client holds
   every entity position it is sent. AoI culling is not a bandwidth optimisation, it
   is the *only* real anti-wallhack available — build it in M3 with the raid, not
   as an M6 optimisation. And note the tension: **"data cores pulse electric green,
   faintly visible through geometry" is a wallhack for the most valuable object in
   the game, shipped as a feature.** It is a lovely idea. It also means every player
   knows where the loot is, which removes the search from a game whose loop is
   "the loot pulls you deeper". I'd limit the through-wall visibility to a short
   range (~15 m) and to cores you have already seen, which keeps the look and the
   tension.

4. **M1 depends on M2 to be evaluable.** The brief puts "the complete muzzle event"
   in M1 and "bloom reads only from the colour target's emissive channel" in M2. A
   muzzle flash without the colour-pop composite and bloom is not the muzzle flash
   you'd be judging. Since M1 is explicitly the milestone you won't sign off until
   the gun feels right, this matters.
   **Recommendation:** pull a minimal version of the composite — low-res target,
   colour layer, additive composite, bloom — forward into M1. Skip GTAO, SSR,
   dither, grain, CA. It's maybe two days and it makes M1's acceptance test real.

5. **Audio latency is not controllable and gun feel depends on it.** WebAudio adds
   20–40 ms of output latency you cannot remove, and `AudioContext` needs a user
   gesture to start. Fix what you can: pre-decode every sample to `AudioBuffer` at
   load (never `decodeAudioData` at fire time), schedule with `ctx.currentTime` and
   never `setTimeout`, use `latencyHint: 'interactive'`, and fire audio from the
   *predicted* local shot rather than waiting for server confirmation. Also: one
   `ConvolverNode` per space on a send bus, not per source — per-source convolution
   at the particle counts in the brief will cost more CPU than the entire sim.

6. **Lightmap baking is a content pipeline nobody has budgeted.** "Baked lightmaps
   for static geometry" means Blender bake → atlas → second UV set → glTF, plus a
   re-bake every time the greybox changes. That's a tool, a convention, and an
   artist workflow. It belongs in M2 and it should be scoped explicitly, or it will
   quietly become "we'll just use dynamic lights" and the frame budget will go.

7. **250 ms lag compensation against permanent item loss.** Mechanically correct,
   emotionally brutal. Dying behind cover and losing an hour of accumulated gear is
   a different experience from dying behind cover in a respawn shooter. Consider
   200 ms, and consider showing the killer's ping on the death screen.

8. **30 Hz gives real peeker's advantage.** 33 ms tick + 100 ms interpolation means
   a peeker sees a defender roughly 130 ms stale. At a 250 ms TTK that is decisive.
   The sub-tick timestamps in §3 help; the interpolation buffer is the bigger term.
   Consider making it adaptive (60–100 ms based on measured jitter) rather than a
   fixed 100 ms.

9. **Bandwidth has ~2× headroom, not 10×** (§5.3). Fine for v1, but it means the
   drone count and the map's sightlines are network-budget decisions, not just
   design decisions. Wire `tools/protocol-size.ts` into CI in M0.

10. **`bitECS` + Rapier is two sources of truth for transforms.** §3 states the
    rule; it needs to be a lint or a debug assertion, because it will be violated by
    someone writing an AI system at 2am.

## 11. Decisions in the brief I'd change

Everything not listed here, I agree with — including the ones that look expensive
(server-authoritative inventory, binary protocol from day one, shared sim package).

| # | Brief says | I'd change it to | Why |
|---|---|---|---|
| 1 | SSR on wet floors and metal | **Planar reflections** for wet floors; drop SSR | §10.1 — SSR without TAA at 360p boils, and can't reflect off-screen geometry in tight interiors |
| 2 | GTAO at high quality | GTAO with a **fixed** sample rotation + bake static AO | §10.1 — static noise reads as texture, rotating noise reads as a bug |
| 3 | Full post stack in M2 | **Minimal composite + bloom in M1** | §10.4 — otherwise M1's acceptance criterion can't be evaluated |
| 4 | Lag comp clamped to 250 ms | 200 ms | §10.7 — interacts badly with permanent loss |
| 5 | 100 ms interpolation buffer | Adaptive 60–100 ms | §10.8 — peeker's advantage |
| 6 | Rapier physics (unqualified) | `KinematicCharacterController` for players/drones; dynamic bodies only for cosmetic debris | §3 — dynamic-body solvers aren't reproducible enough for prediction |
| 7 | Cores visible through geometry | Range-limited (~15 m) and only once seen | §10.3 — it's a wallhack on the objective |
| 8 | "Cool desaturated base" | **Split-tone**: cool shadows, warm highlights | `ui.jpg`'s ink measures H=60.0° — the reference's highlights are warm, and a uniformly cool grade contradicts it |

One non-change worth stating: **WebGL2, not WebGPU, for M0–M5.** WebGPU would be
better for the tier-3 GPGPU particles, but R3F's WebGPU path is still moving, and
`postprocessing`'s WebGL2 pass stack is mature and is most of §7's rendering work.
Tier-1 stateless particles (the workhorse) are pure vertex-shader maths and need
nothing WebGPU offers; tier-3 ping-pong works fine with WebGL2 float targets. Keep
the post stack behind a thin interface and revisit after M5.

---

## 12. What I need from you

**Answered — settled before M0. See CLAUDE.md for the full wording.**

1. ~~**Target browser matrix.**~~ **All of them** — Chrome/Edge, Firefox, Safari.
   The cost lands in M2: Safari's WebGL2 float-target support, WebAudio
   behaviour and `SharedArrayBuffer` availability differ, so the pass stack goes
   behind a capability probe rather than assuming Chromium.
2. ~~**`ids.lock.json` policy**~~ (§8): **append-only with retirement flags**,
   ids never reused. Enforced by `tools/config-lock.ts`.
3. ~~**Raid-server crash policy**~~ (§9): **full refund.** On timeout the meta
   service returns every escrowed loadout and credits no in-raid loot. This is a design decision with a
   direct code path and there is no safe default.

Blocking for M1:

4. **Audio samples.** Layered transient + body + tail, ×3–4 round-robin variants,
   for one weapon. I cannot produce these and gun feel is half audio. Also 3–4
   impulse responses (vault interior, corridor, open courtyard, stairwell).
5. **The weapon.** A viewmodel `.glb` and a world model for the M1 gun, plus the
   hand rig. Greybox geometry I can generate; a viewmodel that feels good is art.

Blocking for M2:

6. **Font licence.** A condensed technical face at two weights. If the `ui.jpg`
   Japanese typography is wanted in-game (not just in key art), I need a JP glyph
   set and confirmation it's licensable for web embedding — that's a very different
   cost from a Latin-only face. See art-direction §9.
7. **Reference for the data cores.** No supplied image contains the electric green;
   `core.green` in art-direction §4 is my invention and it's the one accent with no
   grounding.
8. **A "this is right" screenshot.** The single most useful thing you can give me
   for M2 is one image — mine, someone else's, a paintover — that you'd accept as
   the target frame. Everything in art-direction §2–5 is measured, but measurement
   can't tell me which of two defensible grades you want.

Non-blocking but needed before M4:

9. Hosting shape: how are raid servers scheduled (one process per match? a pool?),
   and where does the matchmaker live? It's not in the two-service split and it
   needs to be somewhere.
10. Whether accounts are email/password, OAuth, or anonymous-with-upgrade.

---

## 13. What M0 actually built, and where it differs from this document

M0 is in. The parts of this document it exercises held up; three things came out
differently and are flagged in CLAUDE.md rather than changed here silently.

- **Rapier is not in M0.** The greybox room is entirely axis-aligned, where a
  swept-AABB solver is exact, needs no wasm init on two runtimes, and is
  trivially identical on both sides — which is the one property M0 exists to
  prove. It arrives in M1 as a second implementation of `CollisionWorld`.
  §3's kinematic-controller argument is unaffected and still stands.
- **Players collide as an AABB, render as a capsule.** §7's `Hitbox` component
  is untouched; this is the *movement* hull only.
- **Velocity is not replicated** for remote entities — see the note added to
  §5.3. This is what makes §5.3's own 415 B/tick figure exact.

Two things this document did not anticipate and that turned out to matter:

- **`Math.sin`/`Math.cos` are not safe in sim code.** IEEE-754 guarantees
  reproducibility for `+ − × ÷ √`; it guarantees nothing about the transcendental
  library routines, which differ in the last ulp between JavaScriptCore on the
  server and V8 or SpiderMonkey or JSC on the client. A last-ulp difference in
  yaw→direction is a correction every tick. `shared/sim/trig.ts` provides `dsin`
  and `dcos` built from arithmetic only. Treat this as sitting alongside the
  existing `Math.random` ban.
- **The client must predict from quantised input.** If it integrates raw mouse
  deltas while the server integrates the rounded ones, prediction disagrees every
  single tick and it looks exactly like a netcode bug. `InputSampler` emits
  already-quantised commands, and `prediction.test.ts` fails if that stops being
  true.

The M0 acceptance evidence: `packages/client/test/prediction.test.ts` runs a real
authoritative sim and a real client `Prediction` over one command stream and
asserts **zero corrections** at 400ms latency with one-in-three snapshots
dropped. If any of the above is ever violated, that number stops being zero.

---

## 14. Movement stutter, and what the M0 tests could not see

M0 shipped visibly stuttery in play while every test passed. Worth recording,
because the gap was in what was being measured, not in how hard.

`prediction.test.ts` drives an *idealised* server that consumes exactly one
command per tick. Real client and server clocks — rAF against a timer deadline —
drift and jitter against each other constantly, so the server's input queue is
regularly empty. That case never occurred in the test, and three faults lived in
it. Measured on a localhost-quality link: **148 backwards jumps in 20 seconds**,
each up to a full tick of travel (~0.21m at walking speed).

1. **The client discarded its command history whenever it adopted server state.**
   The next ack then named a tick it no longer held, so it adopted again, and
   again — 593 adoptions in 600 ticks. Commands newer than the ack are still in
   flight and must survive; only what the server has actually consumed may be
   retired.
2. **The client acted on repeated acks.** A server with no command for a tick
   repeats its last ack, and the local block that comes with it is staler than
   what the client has already folded in. Reconciling against it means adopting
   a stale position and dropping live input. Acks that do not advance now return
   immediately.
3. **The server invented a command when its queue was dry.** That puts it one
   simulation step ahead of the client for a tick the client already predicted —
   a guaranteed disagreement. **One client command is one simulation step,
   always.** When the queue is dry the server now *holds* the player rather than
   fabricating input, and only simulates them without input after a 200ms grace
   window, at which point their connection is in trouble anyway.

On top of that, `inputBacklog` (§5.3) closes a control loop: the client trims its
tick production by a few percent to hold the server's queue at ~1.5 commands.
That is worth ~2× fewer held ticks under clock drift. It is the smallest of the
four fixes and it is stated that way in the tests.

The regression suite is `test/netcode-loop.test.ts`, which drives the **real**
`Room` and the **real** `Prediction` through a link with configurable latency,
jitter, loss and clock drift. It lives in the root `test/` directory because
client may not import server and server may not import client — the boundary
rule that CI enforces is exactly what kept this seam untested. It asserts what a
player would actually notice: that the rendered position never moves backwards.

### Rapier is in, on the server only

Props (crates, and later dropped kit and debris) are simulated by Rapier on the
authority and replicated like any other entity — position plus a packed
quaternion, snapshot-interpolated. **Nobody predicts a crate**, so props need
none of the cross-engine determinism that player movement needs, and player
movement stays on the swept-AABB solver where that determinism is provable.

Players appear in the Rapier world as kinematic bodies driven from ECS
`Position`, so they shove props without props ever shoving them back. The
asymmetry is deliberate: a prop that could displace a player would be a prop
that could desync prediction.

Bandwidth: a prop at rest is asleep, so its quantised transform is byte-identical
tick to tick, the delta mask comes out empty, and it appears in no snapshot at
all. Only props actually in motion are paid for. `tools/protocol-size.ts` models
the pathological case (24 awake simultaneously: 22.6 KB/s, still inside budget).

### Players collide with props, and solidity is replicated

The player's movement step collides against crates on **both** sides — the
server from its Rapier state, the client from the newest snapshot it holds. That
is what makes crates something you can be stopped by, stand on, and shove.

Doing that naively desyncs prediction, because the client only knows where a
crate was as of its last snapshot while the server knows where it is now. The
resolution is a single rule, carried on the wire as `PROP_STATE.Solid`:

> **A crate is solid only while it is asleep and unoccupied.**

Asleep means its transform *cannot change*, so every client holds it in exactly
the same place however stale their snapshot is. Agreement stops depending on
timing and becomes a property of the data. Unoccupied means a crate that settles
around a player never becomes a wall they are embedded in.

A crate in motion is therefore deliberately not solid. That is the one position
the two sides cannot agree on — and it is also, almost always, the crate the
player is shoving away from themselves, so yielding is what pushing ought to
look like anyway.

Two supporting pieces:

- **Pushing is velocity-targeted, not impulse-based.** A contact accelerates the
  crate towards the speed the player is actually moving, capped at
  `PROP.maxPushSpeed`. Without this, making crates solid would make them
  immovable: the movement solver stops the player dead at the crate face, so the
  kinematic body has no velocity left to push with.
- **Depenetration is rate-limited** (`MAX_DEPEN_PER_STEP`). Resolving a
  penetration in one tick is a teleport; at ~1.5 m/s it reads as being shoved.

Measured with the real `Room` and the real `Prediction` over a jittery, lossy
link: **zero backwards motion, zero penetration of a solid crate, and client and
server agreeing to within wire quantisation (3mm)** while walking into crates,
standing on them and pushing them. `test/netcode-loop.test.ts` holds it there.

### Pushing must be predicted, or it costs a round trip

Making crates solid introduced a second problem, and it is worth stating the
shape of it because it recurs for every movable thing.

The client cannot predict *where* a shoved crate ends up — that is Rapier
running on the server. So if the client waits to be told, it stays blocked
against a crate that has already moved, for a full round trip, and then lurches
forward. Measured: **167ms of standstill at 66ms RTT, 300ms at 198ms, 533ms at
396ms** — the stall scales with latency, which is exactly what "laggy" feels
like.

The fix is to notice that the client cannot predict the *result* but can predict
the *rule*. "Contact above a threshold makes this crate yield" is a function of
the command stream, which both sides run. So `stepCharacter` sets a
`yieldPropEid` on contact and passes through that body for a few ticks, on both
sides, deriving it identically and sending nothing. The stall becomes **one
simulation tick, 33ms, at every latency**.

Two details that matter:

- The yield is held open while the hull still overlaps the yielded body, so a
  crate that stops around a player never re-solidifies and ejects them.
- The server keeps pushing the yielded crate from the player's own velocity.
  Once a crate yields there are no more contacts to drive a push from, so
  without this it would get one nudge and coast to a stop.

This generalises: **predict the rule, not the result.** It is how a client can
interact with server-owned physics without simulating it.

### One bug worth remembering

`isPropSolid` tested occupancy against the *un-rotated* half-extent while the
collision bounds used the *oriented* one, which is up to √3 larger. A tilted
crate could therefore be declared solid while its real box overlapped the
player, and depenetration then shoved them out of it — the "bumps the player
back" report. Both now go through `orientedCubeExtents`. If two pieces of code
answer "where is this thing" differently, one of them is a bug waiting.

**Known artifact, not yet addressed.** Props are snapshot-interpolated at the
brief's fixed 100ms like every other remote entity, but collision uses the
newest snapshot. So for the fraction of a second in which a crate settles, the
player can be touching where it *is* while seeing where it *was* — up to ~0.2m
of visual overlap, decaying as interpolation catches up. It causes no
correction, no desync and no snap. Fixing it means either a shorter
interpolation delay for props specifically, or the adaptive buffer proposed in
§11.5 — which is still an open question, so neither has been done.

---

## 15. Physics-driven enemies — what will and will not transfer

Asked during M0, worth answering before M3 builds on the wrong assumption.

**Drones are not dynamic rigid bodies.** §3 already settles this: drones use a
kinematic controller driven by AI, like players. Genuinely dynamic-body enemies
— ragdolls, a drone tumbling from an explosion — are death and gib animation,
and the brief puts those in tier-2 client-side cosmetic particles: never
networked, never authoritative. That part is easy and unchanged.

**The crate trick does not transfer.** Crates are collidable because
`PROP_STATE.Solid` means "asleep", and asleep means the position cannot change,
so every client holds it identically however stale their snapshot. A drone is
never asleep. There is no equivalent flag, so player-vs-drone collision needs a
different answer. Three options:

1. **Drones are not solid to movement**, only to hitscan (which is already
   lag-compensated, §4). Cheapest and correct by construction — but you can walk
   through a drone, which is bad in a game whose fights happen in corridors.
2. **Server-side rewind for player-vs-drone**, the same tool §4 specifies for
   hitboxes: resolve a player's movement against the drone's position at the
   tick that client acknowledged. Both sides then use the same geometry by
   construction, so prediction stays exact. The cost is the one already accepted
   for shooting — you can be blocked by where a drone *was*.
3. **Soft separation**: never block, have the server push players apart. Every
   push is unpredicted, so every push is a correction. Not recommended.

**Recommendation: (2), with a prerequisite.** I built the rewind for crates and
measured it before replacing it with the sleep rule — it cut disagreement 4× but
could not close it, because the client's *reconciliation replay* re-ran old
commands against current geometry. For drones that gap has to be closed: the
client must keep per-command collision bounds and replay command K against the
bounds it was originally predicted with. It already retains 32 snapshots of
absolute state, so this is an indexing change, not new storage. That work is the
real cost of solid drones, and it should be scoped into M3 rather than
discovered there.

**The yield generalises, and is also a design lever.** A drone you walk into can
yield exactly as a crate does — and unlike a crate, a drone can be *told* to
step aside, which is AI behaviour rather than netcode. "Enemies give ground when
shoved" may be the cheapest correct answer of all.

**Open decision:** whether drones are solid to player movement at all. It
changes the M3 budget and it is a design call, not a technical one.

---

## 16. What M1 built, and the four bugs that got through review

M1's systems are in. This section records where they differ from what §1–§15
assumed, and — more usefully — the faults that survived writing and reading the
code and were caught only by tests. All four were invisible on the page.

### 16.1 Where M1 differs from this document

**Fire timing is not a tick count.** §5 and §8 assume a weapon's rate of fire
can be expressed against the tick. It cannot: 30 Hz gives 1800/n RPM — 600, 900,
450 — and the VK-9 is 680. Credit accrues at 256 per tick in
`WeaponSlot.fireCreditQ8` and a shot costs `fireIntervalQ8`, so the rate is
exact in the long run, the arithmetic stays integer, and client and server stay
bit-equal. `WeaponSlot.nextFireTick` from §7 is gone; the field replaced it.

**Recoil is split, and the split is not what §4's neighbourhood implied.** The
spray pattern and the random cone are applied to the *bullet*, on both sides,
derived from state that is a pure function of the command stream. Camera kick is
a *client view effect*. Because a command carries absolute yaw and pitch, the
kicked angles are what the server receives and honours — there is no
server→client angle push and no unpredicted camera state.

The anti-cheat cost, stated plainly: a modified client can ignore its own camera
kick and hold a steadier crosshair, and the server cannot tell. It cannot escape
the spray pattern, which is the larger of the two effects and is resolved
server-side. The alternative — server-pushed view angles — is unpredictable by
construction and would put a correction on the camera every time the trigger is
pulled. If this trade is unacceptable, say so; it is one of the few M1 decisions
that would be expensive to reverse later.

**Events cost real bandwidth, and §5.3 did not model them.** Gunfire is not
state. Every round anyone fires costs every *other* client a `SHOT_FIRED` and an
`IMPACT`. At 680 RPM with eight players holding the trigger that is 4.1 KB/s on
top of 13.5 KB/s of snapshots: **17.6 KB/s against the 30 KB/s budget, 1.71×
headroom, down from 2.23×**. `tools/protocol-size.ts` now measures it, so a
faster weapon or a bigger lobby fails the build rather than the playtest.

The naive reliability implementation is what makes this dangerous. Resending
everything unacked every tick — the obvious approach — is ~16 KB/s of pure
duplication on its own. `net/events.ts` sends once and resends only after 200 ms
of silence.

**The tick order is now load-bearing and explicit.** Everything moves, *then*
hitbox history is recorded, *then* shots resolve. Resolving inside the movement
loop means the newest history row is current for whoever `Map` iteration reached
first and one tick stale for everyone else — an advantage that depends on
insertion order and would never show up as a bug report anyone could reproduce.

**Hitboxes are yaw-invariant.** Every volume is a vertical capsule or a sphere
about the entity's own axis, so the history buffer stores no rotation, a rewound
volume is a straight lerp of two positions, and spinning on the spot cannot dodge
a bullet. Anatomical hitboxes need per-bone history and an animation system.
Neither exists and neither is an M1 problem.

### 16.2 The four bugs

**A capsule swallowed the head, and headshots were impossible.**
`HUMANOID_STD` first read: legs 0.10–0.86, torso 0.86–1.50 radius 0.26, head a
sphere at 1.62 radius 0.135. Anatomically sensible, and completely broken. A
capsule is a segment *swept* by its radius, so a torso ending at the collarbone
actually reaches y=1.76 — over the head, and twice as wide. A horizontal shot at
head height entered the torso cap 10 cm nearer than the head sphere. Headshots
were geometrically unreachable from the front and every one registered silently
as a body shot, identically on client and server, so nothing else in the system
could notice. The drone's core had the same fault, worse, because the whole
design of that enemy is a small exposed crit zone.

Nothing about this is visible by reading the numbers; it needed a ray.
`hitbox.test.ts` now sweeps a ray up every hitbox config and asserts each
present zone is reachable.

**Ammo reconciliation gave rounds back.** The client adopts the server's
magazine on a fresh ack. The first version assigned it to the *current* weapon
state — which is several rounds newer than the acked tick — so every
reconciliation refunded whatever had been fired during the latency window, and a
burst that should have run dry kept going. It now rewinds the whole weapon to
the acked tick and lets the existing command replay carry it forward, exactly as
position already worked. Caught by running prediction against an authoritative
sim through 6 ticks of latency and counting rounds.

**A hardcoded feel number in a disguise.** The viewmodel spring multiplied its
config rates by 0.05 and 0.35 to make the units work. CLAUDE.md forbids
hardcoded feel numbers; a multiplier bolted onto a config value is one wearing a
hat, and it made the kick decay before the model had travelled anywhere. Fixed
by giving the config rates honest units (approach rates, 1/s) rather than
correcting them at the call site.

**A closure that could never see the answer.** The feel lab's authoritative
slider group is gated on a probe of the raid server. `useControls` evaluates an
object schema once and keeps the closures it was handed, so the group's `render`
predicate read the mount-time mode forever and the sliders never appeared. Fixed
with the function-plus-dependencies form. Worth recording because the failure
mode — a control that is simply absent — looks like a missing feature rather
than a bug.

### 16.3 What is still open after M1

- **Are drones solid to player movement?** §15 calls this a design call, not a
  technical one. M1 says no, which is §15's option 1.
- **Is the camera-kick anti-cheat trade acceptable?** §16.1 above.
- **Is 250 ms the right lag-comp clamp?** §11.4 proposes 200 ms and is still
  unaccepted, so it is still 250. One constant.
- **The gun is not signed off.** It cannot be, without audio and a viewmodel.


---

## 17. The M1 desync, and the five faults behind it

M1 shipped and played terribly: being stuck on nothing, the view drifting off
target, hits not registering, and the player teleporting. Five separate faults,
all in code that reviewed cleanly and all invisible to a 280-test suite. They
are recorded together because the pattern behind them is more useful than any
one of them.

**The pattern: every fault was a place where the two sides did the same thing
from different starting points, or one side did something the other never saw.**
M0 learned this about movement and wrote it into CLAUDE.md as "one client
command is one simulation step, always". M1 broke it four more ways without
touching movement at all.

### 17.1 Two equip paths, one integer apart

`Room.equipM1Weapon` and `Prediction.equip` each built a fresh `WeaponState`.
They agreed on everything except `fireCreditQ8`: the client started a weapon
fully credited so the first trigger pull fires immediately, the server started
it at zero. The client therefore fired its first round three ticks before the
server did, and the magazines were one apart from that moment on.

That alone was survivable. What made it catastrophic is 17.3.

Fixed by `equipWeapon` in `shared/sim/weapons.ts` — one implementation, called
by both. This is exactly the "any gameplay rule implemented twice will diverge"
rule, and it cost a single integer to prove.

### 17.2 A dead player's command was acked but not simulated

```
client.advance();                        // consumes the command, sets the ack
if (!this.isAlive(client.eid)) continue; // ...and then does not simulate it
```

The server told the client "I processed tick N" and did not move. The client,
which had no way to know it was dead, kept predicting. For the 90 ticks of a
death that is 90 corrections — felt as being stuck on nothing while something
drags you backwards, then a teleport when the respawn lands.

Fixed by making death a **simulated state** rather than a skipped step.
`STATE.Downed` is replicated, `stepCharacter` reads it and does almost nothing
(gravity still runs, so bodies fall), and `stepWeapon` refuses to fire. One
command is one step again; the step is just nearly empty.

### 17.3 A weapon disagreement moved the player

The ammo check added during M1 escalated any magazine mismatch into a full
positional correction — adopt the server's position, replay. So 17.1's
one-round divergence became a correction on **every snapshot**, on a perfect
link, while standing still. This is the fault that produced most of what the
player actually felt.

It also could not converge: adopting the magazine without the fire-rate
accumulator behind it left the client agreeing on the round count and then
firing the next round on a different tick, diverging again immediately. It
oscillated ±1 forever.

Fixed in two parts. The local block now carries `fireCreditQ8` and `shotIndex`
(protocol v4, +4 bytes to a block only the owning client receives), so weapon
reconciliation is exact rather than approximate — the same standard position has
always been held to. And the correction rewinds the weapon to the acked tick and
replays, rather than assigning the server's magazine to the present.

Leaving those two fields off the wire was justified at the time on the grounds
that both are pure functions of the command stream and therefore cannot diverge.
That is true right up until one side runs a step the other did not, which is
what 17.4 does.

### 17.4 The server accrued fire credit on steps the client never ran

`ClientConn.advance` fabricates a command in two cases: a client that has just
joined and one that has gone silent past the grace window. Movement is allowed
to run on those — gravity and settling do not wait for a packet, and M0 settled
that deliberately. The **weapon** is not: credit accrued on a tick the client
never simulated puts the server permanently ahead, so it fires a round earlier
than the client predicted and the magazines diverge for the rest of the raid.
Every join hit this, because the server runs neutral ticks before the first
command arrives.

Fixed by stepping the weapon only when `stepKind === Apply`.

### 17.5 The client was never told it was dead

The subtlest of the five, and it survived the first four fixes. `STATE.Downed`
reached the client only inside a positional correction, because that is the only
path that copied `block.stateFlags` into the predicted state. A player killed
while standing still never diverged, was never corrected, and so never found
out — they kept predicting as a live player, and the HUD kept saying they were
fine. It only *looked* correct because a player who is not moving cannot
visibly fail to move.

Fixed with `SERVER_OWNED_STATE`: the bits nothing in the command stream implies
(`Downed`, `Extracting`) are merged from the authoritative block on every fresh
ack, while the predicted bits (`Grounded`, `Crouched`, `Ads`, `Sprinting`,
`Reloading`) stay predicted.

### 17.6 The view drifted upward all session

Not a netcode fault, but it produced the same complaint — "suddenly looking in a
different direction". Camera recovery pulled back to `1 − returnFrac` of the
peak and stopped there. That is correct *within* a spray and it is the brief's
"returns to ~70% of origin". As a permanent rest point it is a slow disaster:
every burst leaves another 30% behind, nothing gives it back, and after a while
the player is aiming at the ceiling with no idea why.

Compounding it, recovery ran at 7.5°/s against a climb of 15.9°/s, so no pause
short enough to be a pause could catch up.

Fixed with two rates instead of one, because they have opposite jobs.
`returnPerSec` applies while the trigger is down and must LOSE to the climb, or
the spray has no vertical pattern. `recentrePerSec` applies once it is released
and must BEAT the climb, or the view never comes home. One value cannot do both;
picking one is choosing which failure you prefer.

### 17.7 Why the tests did not catch any of it

`test/netcode-loop.test.ts` drives the real `Room` against the real
`Prediction` through a lossy link and was written precisely to catch this class
of bug. It missed all five for one reason: **its client never equipped a
weapon**, so every M1 code path was dark. The 280 tests around it all passed
because each tested a piece in isolation, and every one of these faults lives in
the seam between two pieces.

`test/combat-loop.test.ts` closes it: the same harness, with the gun in it, plus
death and respawn. On a clean link, standing still, holding the trigger, it
asserts **zero** corrections — which is where this started, at sixty.

The lesson worth keeping: an integration test that does not exercise a feature
is not neutral about that feature, it is actively misleading, because the green
suite reads as coverage.

---

## 18. The dev room

A second map, and the first thing in the project whose purpose is to be
measured against rather than played.

### 18.1 Maps became data, because there were two of them

`S_WELCOME` has carried a `mapId` since M0 and nothing read it. The client
hardcoded `GREYBOX_M0_WORLD`, the room hardcoded `GREYBOX_M0`, and the scene
graph hardcoded `GREYBOX_M0.boxes`. Harmless with one map; with two it is the
server simulating one room while the client collides against another, which
presents as prediction corrections in mid-air and nothing else.

So `shared/map/` now holds a `GameMap` (boxes, spawns, and optionally stations,
targets and a `propOrigin`) and a registry that is the **only** place an id
becomes geometry. `mapById` throws on an unknown id rather than falling back to
the greybox: failing loudly at the handshake is far cheaper than two sides
quietly disagreeing about where the walls are.

The `CollisionWorld` per map is built once, at module load, and shared. Per
connection it would be wasted work; per tick it would be a bug.

Writing the map tests immediately found three **M0** spawn points inside solid
geometry. They had never been noticed because the room only ever used the first
one.

### 18.2 Everything in it is derived, not chosen

The room is built from `MOVE` and the weapon config so it stays correct when
those change:

| Feature | Derivation |
|---|---|
| Step blocks 0.5 / 0.75 / 0.9 / 1.05 m | bracket `jumpSpeed²/(2·gravity)` = **0.93 m** |
| Gaps 2 / 3 / 3.6 / 4.2 m | bracket `maxGroundSpeed · 2·jumpSpeed/gravity` = **3.61 m** |
| Crouch tunnel 1.3 m | between `hullCrouchHeight` (1.2) and `hullHeight` (1.8) |
| Range marks 25 / 55 m | the VK-9's falloff breakpoints; 10, 40 and 90 fill the curve in |
| Spray wall at 20 m | 1° of spray is 35 cm there, so the pattern reads at a known scale |

What is deliberately absent is ramps. `sim/collision.ts` is exact against
axis-aligned boxes and only against those; a slope would silently make the
movement solver approximate, and that is a netcode decision rather than a level
design one. Stairs do the same job — and the staircase in the movement gym is
there as *evidence*, because there is no step-up in the solver, so every 0.3 m
riser has to be jumped. Whether that is acceptable is an M2 question; the room
is where you see it.

### 18.3 Targets are entities

The dummies are tracked in the lag-comp history, resolved by the same
`resolveShot` a player is, and report the same zones off the same
`HUMANOID_STD`. A painted target would confirm that the crosshair was in the
right place. This confirms the server agreed, which is the only version of the
question worth asking.

Railed targets slide on a sine — `x = span·sin(ωt)` with `ω = speed/span`, so
peak speed is exactly the configured m/s. Position is a pure function of the
tick, with no integration and no accumulated state, so a target is in the same
place after a restart, cannot drift, and its history rows are exactly
reproducible. That last part matters when the thing being debugged *is* the
history.

### 18.4 Dev powers are simulated state

Noclip, god and freeze are `DEV_STATE` bits on the connection. They are
deliberately **not** in the replicated `stateFlags` byte: seven of its eight
bits are spoken for, widening it would cost a byte per entity per tick for
something no other client needs, and nobody else should know anyway. They ride
in the local block, which only the owning client receives.

They reach the sim through `CharacterState.devFlags` and are honoured by the
**shared** movement step, so the client predicts noclip and freeze rather than
being corrected into them. This is §17.2's lesson applied before the bug: a
server that moved a noclipping player by itself would produce a correction every
tick for as long as the power was on. The toggle itself costs exactly one
correction, because nothing in the command stream can say "you now fly", and
that is the same irreducible cost death has.

`netcode-loop.test.ts` asserts it: toggling noclip mid-run over a lossy link
costs ≤2 corrections across 600 ticks, and both sides end up 100 m outside the
room rather than one of them pressed against the wall.

Two smaller decisions worth recording. Freezing the *world* (drones, targets) is
tracked separately from a player's own `Frozen` bit, because freezing the world
while still being able to walk around it is the more useful half. And a step
budget masks the player's `Frozen` bit rather than clearing it, so the freeze
resumes by itself after the stepped ticks.

### 18.5 A map change is a re-insertion

Not a mutation. Every entity belonging to the old map is destroyed, the
collision world and Rapier's static geometry are swapped, drones and crates are
respawned into the new room, and every client is welcomed again as if it had
just connected.

The part with no compile error when it is wrong is that **each client's input
state must be reset with it**. A client restarts its tick counter at 0 on
`S_WELCOME`, so a server still holding `highestSeenTick` from the old map treats
every command from the new one as a redundant copy of something already seen.
Nothing throws. The player simply cannot move, in a room they cannot leave,
while the server insists it has already processed their input.
`ClientConn.resetForReinsert()` exists for exactly that, and
`devroom.test.ts` walks a player forward on both sides of a switch to hold it
down.

### 18.6 Rendering the map cost a draw-call decision

M0 drew one `<mesh>` plus one wireframe overlay per box. At the greybox's 16
boxes that is 32 draw calls and nobody noticed; the dev room has 60, which would
be 120 against a **200-call budget for the entire frame**. Instanced it is 2,
whatever the map does next. Built once per map from the same box list the sim
collides against, so what you see and what you hit cannot drift apart.

### 18.7 Still open

- Dev commands are gated on `STEEL_DEV=1` and nothing else. There is no notion
  of an authenticated operator, because the raid server has no accounts — that
  is M4. A dev-enabled server on a public port is a server where any client can
  fly, and the flag is the whole of the defence. Do not enable it in production.
- The dev room is not lit and not art-directed. It is greybox by intent; M2's
  post stack will make parts of it unreadable and that is fine — it is a
  measuring instrument, not a level.

### 18.8 The client stopped guessing what the server can do

Follow-up to the above, and a small protocol bump (v6).

The dev panel was opened by `?dev=1` and the feel lab by `?lab=1`. Both are the
client asserting something only the server knows. `?dev=1` against a server
started without `STEEL_DEV=1` produced a fully drawn panel every one of whose
buttons was silently dropped on arrival — no error, no feedback, just a control
surface connected to nothing.

`S_WELCOME` now carries a capability byte (`WELCOME_FLAG`), and the dev panel
appears if and only if the server said it accepts `C_DEV`. `?dev=` survives as
an explicit override in both directions, because making a dev server look like a
plain one without restarting it is how you check the real HUD.

The feel lab is deliberately **not** gated on a flag, and the asymmetry is the
interesting part. Its view half — camera kick, viewmodel, trauma shake, tracers,
hitmarker timings — is client-only and works against any server at all. Hiding
it where the authoritative half is unavailable would hide something that works.
The lab already probes the endpoint itself and says which of its four modes it
is in, so a second signal would have added a flag and no information. That is
also why `WELCOME_FLAG` has one bit rather than the two it briefly had: an
unused capability bit is speculative abstraction with a wire cost.

`STEEL_DEV=1` became one switch with three effects — dev commands, the dev room
as the starting map, and the feel lab's endpoint — because in practice you want
all three together, and remembering three variables is how you end up debugging
a dev panel that was never enabled. Each remains individually overridable, so
`STEEL_MAP=m0_room bun run dev` is a dev server that starts in the greybox.

It stays **opt-in**. The tempting shape is "dev unless NODE_ENV=production",
which fails open: a deployment that forgets to set the variable becomes a public
server where any client can fly, noclip, and freeze the world. Failing closed
costs one word in one npm script.


---

## 19. The feel pass: spray, the shove, and drones that fly

Three complaints from a play session, and one of them turned out to be a bug
rather than a tuning problem.

### 19.1 "The spray is unaligned from the crosshair"

It was, and not by accident. The random cone was
`hash32(seed, shotIndex)` — and `shotIndex` is the SPRAY index, which resets to
zero after `sprayResetTicks` of not firing. So every burst of the match drew the
identical cone sequence, and the first round of every burst was thrown in the
same direction by the same amount for the entire raid. Measured at the old
2.4° hip cone, that was 0.4–1.0 m off the crosshair at 25 m depending on the
player's seed, forever.

That is not randomness. It is a fixed per-player aiming bias that happens to be
computed with a hash, and it is exactly what a player would describe as the gun
not shooting where they are pointing.

The fix is a monotonic counter, `WeaponState.shotSeq`, which never resets. It
has to be command-stream derived so both sides agree, and it has to be
replicated so a reconciliation replay resumes on the same line the server
resolved against — hence protocol v7 and two more bytes in the local block.
The tick cannot be used for this: the client's tick and the server's tick are
different numbers.

The general rule, which is worth more than the fix: **a derived random value
must be keyed on something monotonic.** Key it on a cyclic counter and you have
built a lookup table with extra steps.

### 19.2 Bloom was inert, in both configs

Found while retuning. Bloom decayed every tick, unconditionally, which puts the
cooling rate in a race against the heating rate: the config has to satisfy
`bloomPerShot × shotsPerSecond > decayPerSec` or bloom never accumulates at all.
At 680 RPM that is 11.3 shots a second, and the shipped numbers — 0.22° per shot
against 3.1°/s — lost that race. So the entire bloom system did nothing,
silently, while appearing in the feel lab as a tuned feature with four sliders.

Decay now runs only while the weapon is not firing, measured from the last round
out of the barrel rather than from this tick's shot count (at 680 RPM a third of
the ticks in a sustained burst fire nothing, and gating on those reintroduces
the same race in weaker form). `weapons.test.ts` asserts the cap is actually
reachable, which is the test that was missing.

### 19.3 What the retune actually did

The random cone is the part a player cannot do anything about, so it took the
larger cut; the spray pattern is learnable, so it was reduced rather than
gutted, and its horizontal wander — the hardest part to compensate — was halved
while the climb came down 40%.

Residual after perfect spray compensation, which is the cone alone:

| | shot 1 | shot 8 | shot 30 |
|---|---|---|---|
| ADS @ 25 m, before | 4.0 cm (fixed bias) | 2.16 m | 3.17 m |
| ADS @ 25 m, after | 1.7 cm | 20 cm | 34 cm |

The four design intents are now assertions rather than adjectives: an aimed
first round is on the crosshair, an aimed eight-round burst holds a torso at
25 m, sustained fire stops being reliable, and hip fire is a close-range tool.

### 19.4 The shove is gone

`E` applied an off-centre impulse to the nearest crate. It was a sandbox toy
from M0 and it duplicated something the movement solver already does better —
walking into a crate shoves it, at the speed you are walking, predicted, with
the impulse landed at chest height so a stack topples. Two ways to push a crate
is two things to keep agreeing.

`BUTTON.Interact` stays in the protocol. It is wire-visible and append-only, and
M3 needs it for looting and the extraction channel.

### 19.5 Drones flew like cursors

The first drone steered by assignment: `Rotation.yaw = atan2(...)` every tick,
height held by a stiff proportional controller, and being shot did nothing to it
whatsoever. Every one of those is invisible in a screenshot and obvious in a
fight.

**Facing snapped, so reacting cost nothing.** A drone could acquire a target
behind it and shoot them in the same tick. That is what "it reacts too fast" is,
mechanically — not the fire rate, the fact that pointing at you was free. Yaw
and pitch now slew at a configured rate, and the trigger is gated on the drone
actually being pointed at the target within `aimToleranceRad`. The gate is not
optional: without it the turn rate is cosmetic, because the drone would shoot
down its aim line while its model was still swinging round.

**The hover was a position clamp wearing a velocity's clothes.**
`vy = (wantY - y) * k` recomputes the whole vertical velocity from scratch every
tick, so it cannot overshoot, cannot settle, and — the part that matters —
cannot be knocked off its hover, because whatever a hit did to it is discarded
before anyone sees it. It is a damped spring now, which is what made the
knockback possible at all.

**Being shot destabilises it.** Hits knock it bodily off its line (into
`Velocity`, so the spring integrates it), and add instability that widens its
spread, wobbles the replicated aim angles, blocks its trigger, and past
`breakOffAbove` sends it backwards instead of closing. The wobble goes into the
replicated angles deliberately rather than staying a client effect: a
destabilised drone that looked shaken and shot straight would be a lie.

Measured, one drone, eight seconds in the open: **100 damage if you never shoot
back, 28 with aimed single shots, 91 if you hold the trigger.** Shooting first
is worth something and aiming is worth more than volume, which is the same claim
the weapon makes.

None of it is replicated beyond the position and rotation that were already
going out. The client sees a drone lurch, dip and stop firing, and infers the
rest — the anti-ESP position, and free.

### 19.6 Two things the drone tests taught

Both were tests measuring something other than what they claimed, and both would
have passed a review.

**A drone's patrol heading is seeded from its entity id**, and bitECS recycles
ids across the `Room`s a test file creates. So a drone left to itself faces a
different way depending on which tests ran before it, and its 150° field of view
then decides whether it ever notices the player. A test about reaction time was
silently a test about test ordering; the drone's facing is now set explicitly.

**A test that aims at a drone's live position measures lag compensation, not
aim.** The server rewinds one interpolation buffer, so a strafing drone is 34 cm
from where the test was pointing — a clean miss against a 26 cm chassis. The
first version of the suppression test did this and reported a 9% effect for a
mechanic worth 72%. It aims where the drone *was* now, which is what a real
client renders.


---

## 20. Two things a play session found that the tests could not

### 20.1 Drones patrolled the wrong map

`Room.spawnOneDrone` passed a hardcoded `{-17..17, -11..11}` patrol box — the
greybox's interior — to every drone on every map, and picked spawn points from
the same numbers. Exactly the failure §18.1 was written about, in the one place
that had not been converted: **nothing may hardcode which map it is on**, and
this did, twice.

On the dev room that box overlaps the physics bay's east wall. A waypoint landed
inside it, and since patrol was "fly at the waypoint until you are within 1.2 m",
the drone pressed itself against the wall at zero speed for the rest of the
session. Reported as *"drones all over the place, running in one direction"* —
which is precisely what one stuck drone and two wandering ones look like.

Two fixes, and both were needed:

1. **The map declares its patrol area.** `GameMap.patrol`, alongside `spawns`
   and `propOrigin`. A map that omits it gets no patrol rather than inheriting
   the last map's dimensions.
2. **A drone gives up on a waypoint it is not getting closer to.** Bounded on
   progress rather than on arrival, because proving a point is reachable is
   pathfinding and abandoning one is four lines. This is the half that survives
   geometry nobody thought about, including geometry added later — with the
   hardcoded box put back, the regression test still passes on this alone.

Waypoints are also rejected at spawn if they are inside geometry. A patrol area
is a rectangle and rooms are not, so some of any area is always solid.

### 20.2 Rounds carried no momentum

*"Bullets have no power, not applying any form of physics to things they hit."*
They did not. `resolveShot` knew perfectly well that a round had landed on a
physics prop — it reported `IMPACT_MATERIAL.Metal` for exactly that case — and
then discarded the box id, so nothing downstream could act on it.

Three things had to change together:

**The resolver surfaces what it hit.** `ShotResolution.hitBoxEid`, set only when
no entity was hit, because a round stops at the first thing it meets.

**Rounds resolve against a different set of crates than movement does.** Movement
may only collide against crates both sides agree on, which means the asleep ones
(`PROP_STATE.Solid`), because movement is predicted. Hit registration has no such
constraint: the server alone decides what a round hit. Sharing the movement set
would have made rounds pass clean through any crate already in motion — which is
every crate you are in the middle of shooting. So there are two prop worlds now,
on both sides, and the asymmetry is the point rather than an oversight.

**The impulse is a config number in honest units, and it is deliberately not
real.** `impulseNs: 12`, landed at the impact point so a corner hit spins a crate
and a face hit slides it. A real 5.56 round carries about 3.6 N·s; measured, that
moves a 6.1 kg crate five millimetres against floor friction — physically correct
and completely invisible, which is what "no power" was. 12 N·s is a 2 m/s nudge
per round and about 2.6 m of travel from a twenty-tick burst. Crate friction came
down from 0.9 (grippier than rubber on concrete) to 0.55 and moved into
`PROP` alongside the half-extent it belongs with.

**Rounds do not push players**, and that asymmetry is also deliberate: it would
be movement the client cannot predict, so every hit would cost a correction, and
being shot would shove your aim.

### 20.3 What the tests missed, and why

Both bugs are in the same blind spot. Every drone test parked the drone or
forced its position, because acquisition and turn rate were what was being
measured — so nothing ever ran a patrol to completion on a map other than the
greybox. And the prop tests drove crates by walking into them, which is the
other push path; no test ever shot one.

The pattern worth naming: **a test that controls the thing under test cannot see
the system that was supposed to control it.** The new patrol test deliberately
runs both maps for 30 seconds with nothing held in place and asserts only that
no drone stalls, which is the weakest possible claim and the one that would have
caught this.


---

## 21. M2 — the look, and the four things only a browser could tell us

M2 is in: the low-res target, the split-tone grade, spatial GTAO, depth haze,
the accent composite, bloom, ordered dither and grain, then a NEAREST upscale.
No TAA. Plus the thing art-direction §5 asked for and called "impossible to
retrofit once there are three weapons and two enemy types" — something that
actually counts the colour budget.

### 21.1 The measurement came first, and it had to

CLAUDE.md forbids adjusting a palette value without re-measuring, and §10 of
art-direction described the method but shipped no script. That makes the rule
unfollowable: a number nobody can reproduce is a number nobody can legitimately
change. `tools/measure_reference.py` is §10 made runnable, and
`--verify` re-derives §5's colour-budget table from `reference/` on demand.

It reproduces the document. All four documented shares land within 0.1
percentage points (0.04%, 2.61%, 2.05%→2.15%, 7.62%→7.65%), and `ui.jpg`'s ink
comes back at H=60.0 S=0.078 over **exactly** the 66,462 pixels §9 quotes, at
the same 4.62% coverage. Two entries in §2's table carry the document's own
rounding — `ash` is quoted at 0.2953 where the hex gives 0.29681, and `flare`
vs `void` at 18.69 where it gives 18.63 — so `art.test.ts` asserts a relative
tolerance sized to the document's precision rather than an absolute one, which
would be meaningless across a table spanning 0.0015 to 18.69.

### 21.2 One metric, three callers, and a one-pixel disagreement

The accent-share metric exists in TypeScript (the runtime meter) and in Python
(the document, and the frame check). That is the same rule implemented twice,
which CLAUDE.md says will diverge. It cannot be avoided — Bun has no JPEG
decoder and the document has to be checkable against its own sources — so the
mitigation is a fixture: Python exports what it measured and
`budget-reference.test.ts` asserts TypeScript lands on the same number for the
same pixels.

It caught them disagreeing immediately, by **one pixel in 9216** on the
counterexample image. `(mx/255 - mn/255) / (mx/255)` and `(mx - mn) / mx` differ
in the last ulp, and one pixel in that image sits close enough to S=0.45 for the
last ulp to decide which side it lands on. The metric is now defined on the
8-bit integers both implementations actually consume — readback bytes on one
side, decoded image bytes on the other — where there is no rounding left to
disagree about.

A one-pixel error does not matter for a 3% budget. It matters as a
demonstration: "any rule implemented twice will diverge" is not a claim about
sloppiness, it is a claim about arithmetic.

### 21.3 The accent layer is a render pass, not a shader branch

art-direction §4 says the accents "bypass the desaturate and are composited from
the colour target". Mechanically that has to be a second scene render, because
§3's grade is a pure function of luminance — anything sitting in the buffer
being graded comes out grey, a muzzle flash included.

It is split with a **camera layer** rather than multiple render targets.
MRT would mean a custom material on every object in the game to write the second
attachment; the accent objects are two InstancedMeshes. The accent pass shares
the base pass's depth texture, so a tracer behind a wall is still hidden by the
wall, and its materials write no depth so the haze term still has the base's.

The list of things on layer 1 is art-direction §4's list and nothing else.
Impacts stay on layer 0 — they are luminance, not colour — so moving one onto
the accent layer would not make it brighter, it would make it a sixth colour.

### 21.4 Four faults that only a browser could find

None of the GLSL had ever been compiled by anything. `bun test` cannot parse a
shader, so M2 got a Playwright harness (`tools/measure-frame.mjs`) that drives a
real browser through the dev room's stations and measures what the game actually
drew. Everything below was green in the test suite and wrong on screen.

**The frame was two stops too dark.** This pipeline owns `gl.render`, and
three's output encoding runs only when rendering to the default framebuffer — so
it never ran, and the canvas was receiving linear values. The transfer now
happens at the end of the composite pass, which is also the only place it can
be: the meter reads that target back, and §5's S>0.45 ∧ V>0.45 thresholds were
measured on sRGB images. Measuring linear values against them would report a
fraction of the true share and the budget would have silently always passed.

**The accent target was cleared to `void`, not black.** It inherits the
renderer's clear colour, which is the scene background. The composite *adds*
that buffer, so every pixel in the frame was getting a free `void` of extra
light — a black-point lift applied after the black point, on a look whose entire
dark end lives inside 1.3:1. It presented as the accent buffer having no zero in
it anywhere.

**The greybox was lit like a room.** Measured against §1's table it sat at 38%
below V=0.10 with *no pixels at all* above V=0.85, and that is not just flat —
it is why the colour budget read 0.00% while the gun was firing. A flash added
onto a mid-grey floor clamps to white and stops being colour. §2's crushed dark
end is not a stylistic preference, it is the mechanism that makes a small amount
of saturated colour legible. Rim-first lighting and a real black point put the
stations at 43–58% below V=0.10 with 0.4% above V=0.85, and the tracer reads
amber against the floor.

**The draw-call readout said 1.** Three resets `info.render` at the start of
every `render()` call and a frame here is eight of them, so the number was
whatever the last fullscreen blit cost — 1, forever, against a budget of 200.
The pipeline now owns `info.autoReset`. The real figure in the dev room is 19.

### 21.5 Chromatic aberration was removed, and it was mine

It was in neither the brief's M2 list nor art-direction; it went in because it
is genre-standard, which is not a reason. On a real frame it did two things
wrong at once. It **manufactures hue** — splitting R and B on a high-contrast
edge in an image that is otherwise a pure function of luminance produces visible
coloured fringes, and "a sixth colour is a bug" has no exception for colour that
arrives as an artefact. And its config number **could not be honest**: the
composite is sampled NEAREST, so a sub-texel offset displaces by a whole texel
or by none, and "0.35 pixels" actually meant "a full texel of fringe on about a
third of the edges" — a disguised constant of exactly the kind `feel/look.ts`
exists to prevent.

Both are fixable. Neither is worth fixing for an effect nobody asked for.

### 21.6 Where M2 differs from this document

- **No SSR, and no planar reflections either.** §11.1 proposed replacing SSR
  with planar reflections and that is still unaccepted, so neither was built.
  The wet floors that would justify either are M2 content that does not exist
  yet — the greybox has no authored materials. The proposal stands; this is
  not a decision against it.
- **No baked lightmaps.** §10.6 is right that this is "a content pipeline nobody
  has budgeted" — Blender bake, atlas, second UV set, glTF, and a re-bake every
  time the greybox changes. It needs scoping as a task, not absorbing into a
  rendering milestone. The lighting is three dynamic sources, which is what §6
  asks for anyway ("the press kit runs three practical sources for the whole
  shot"); the bake is what makes that cheap, not what makes it correct.
- **No shader warmup pass.** §10.2's stall is real and the fix is scoped there.
  The program count is on the look HUD so the stall is at least visible, but
  `KHR_parallel_shader_compile` and an off-screen warmup are not done.
- **GTAO reconstructs normals from depth** rather than reading a G-buffer.
  At 640×360 the error on a curved surface is smaller than a texel, and the
  alternative is MRT and a custom material on everything.
- **The internal resolution is stored as a DIVISOR**, not a target size. §7's
  rule is arithmetic — a width can be set to 853, a divisor cannot.

### 21.7 What M2 does not settle

The three things art-direction §11 lists as blocking M2 are all still blocking,
and none of them can be produced here:

- **The font.** Nothing was chosen. §9's HUD vocabulary is implemented as
  luminance and layout only.
- **The data cores.** `core.green` is still invented. `UNGROUNDED` in
  `palette.ts` names it in code so anything shipping a core glow can say it is
  running on a colour with no reference behind it.
- **The target frame.** This is the one that matters. Everything in the look
  store is a live slider precisely because measurement cannot answer "which of
  two defensible grades do you want" — it can only say where a frame sits
  relative to the references, which is what `bun run check:frame` prints.

The numbers now default to something inside the reference's tonal band. They are
a starting position, not a decision.


---

## 22. Viewmodel animation, and where the seam is

The viewmodel is driven by **four independent systems, summed** — not blended,
not sequenced through a state machine:

| System | Owns | Lives in |
|---|---|---|
| `CameraKick` | what recoil does to the AIM | `feel/recoil.ts` |
| `ViewmodelKick` | what recoil does to the GUN | `feel/recoil.ts` |
| `ViewmodelLocomotion` | bob, lean, jump, air, landing, idle | `feel/locomotion.ts` |
| `reloadPose` / `healPose` | the two scripted actions | `feel/recoil.ts` |

Summing rather than blending is the decision that keeps this tractable. Each
system owns exactly one cause, so they compose without knowing about each
other: firing while running produces the same recoil as firing while standing,
and landing mid-reload does both. A blend tree would need a rule for every pair
and would still be wrong for the third thing that happens at the same time.

Adding a fifth is additive — a new class with `update(dt, input)` and offset
fields, summed at the one place in `game/loop.ts` where the viewmodel is
written. Nothing existing has to be touched.

### 22.1 The gun's numbers travel with the gun

The question that decides whether this survives M5's "second and third weapons"
is not the systems — it is where the CONSTANTS live. Until now they all lived
in one global `feel.view`, which meant a second weapon could not have a
different rest pose, length, reload or sway. That would have surfaced as a
rewrite on the day the second weapon landed.

The split is now explicit, and it is a single question: **would this number be
wrong if you swapped the model?**

- **Yes → the weapon owns it.** Rest offset, model length and orientation,
  sway, and the reload pose. These live in `ViewmodelPoseConfig` in the weapon
  JSON, next to recoil, because architecture §8 already says a weapon is data
  and recoil already proved the shape. A rifle rests further out, is four times
  as long, and holds its magazine change longer — and none of that is client
  code. `content.test.ts` asserts a second weapon can differ in every one.
- **No → the body owns it.** Walk bob, strafe lean, the jump arc, the landing
  dip, breathing, the trauma model, the FOV punch. One global set, because
  duplicating them per weapon would mean a player whose GAIT changed when they
  swapped guns.

The pose block is **optional with defaults**, which is what lets a new weapon be
a fire rate and a damage number on day one and grow a hand-tuned pose later.
Optional is not unvalidated: a key that is present goes through the same range
checks as everything else, so a gun resting three metres inside the camera is a
build failure rather than something that ships.

### 22.2 What is still global and probably should not be

Two honest gaps, neither urgent:

- **The heal pose is on the body, and it should be.** Using a health pack is
  the player putting the gun down, not the gun doing something — so it stays
  global even though it moves the viewmodel. Worth revisiting if a weapon ever
  needs a different one-handed pose.
- **The idle is on the body, and that is the call.** Breathing is the player,
  so the phase, the period and the two amplitudes are global. How much a given
  gun sways while you breathe is a function of its weight, and the cheap
  version of that when it matters is a single `idleMult` in
  `ViewmodelPoseConfig` rather than a second copy of all seven numbers.

### 22.3 The tests that were quietly about nothing

Two tests in `locomotion.test.ts` asserted a value was ZERO where the real
property was "no cycle" — mid-air offset, and standing-still offset. Both were
true only because the feature that would break them did not exist yet, so each
one silently became an assertion about a missing feature and failed the moment
it arrived. Both now measure the thing they are named for: the mid-air one
checks the pose does not oscillate, and the tests about other systems settling
zero the idle explicitly rather than loosening their claims.

That pattern — a test that passes because a feature is absent — is worth
watching for. It is the same shape as §17.7's "the suite stayed green because
every M1 path was dark".

### 22.4 Every transition is a rate, and the tests measure that directly

Summing the systems solves how they COMPOSE. It says nothing about how each one
gets from one state to the next, and that turned out to be where the visible
problems were. Six of them, all the same shape: a value that a player changes
with a keypress or an edge, written straight into the frame.

The rule that came out of it:

> **Nothing in the viewmodel may be assigned. Every value is approached at a
> rate, and the rate is `1 - exp(-r·dt)`.**

`client/src/feel/smoothing.ts` is the one implementation. It exists as a file
rather than as four copies of one line because the two forms are easy to mix up
and only one of them is correct:

| Form | What it does | Where it breaks |
|---|---|---|
| `x += (t - x) · min(1, r·dt)` | linear fraction, clamped | reaches 1 on any frame longer than `1/r` — becomes an assignment |
| `x += (t - x) · (1 - exp(-r·dt))` | same fraction per unit TIME | nowhere |

The clamped form is not a rounding difference. `vmRisePerSec` is 110, so
`min(1, 110·dt)` clamps to exactly 1 at both 30 and 60 fps: the viewmodel kick
was **not a spring at all** on an ordinary machine, it was an assignment, and it
only started behaving like a spring above 110 fps. Measured peak across
30/60/144/240 fps was 0.180 → 0.210 → 0.206 → 0.201 — a 17% spread, and not
monotonic, so the gun hit hardest at exactly 60 and got weaker in both
directions. The same defect had already been found once, in the FOV punch (§20),
which is why the rule is now a file.

**States ease, impacts strike.** Two rates, and the distinction is the whole of
the tuning:

- A **state** is something the player is doing — sprinting, crouching, aiming,
  moving, being airborne. It eases at `strideBlendPerSec` (9/s, 77 ms
  half-life). All five multiply into ONE amplitude, `stride`, which is then
  eased once. Anything that scales the bob and is not in that product is a step
  function by construction, which is exactly what the speed factor and the
  `grounded` gate used to be.
- An **impact** is something that happened to the player — a takeoff, a
  landing. It gets an attack–decay envelope: an impulse is set on the edge and
  decays, and a shown value chases it at `impactAttackPerSec` (55/s, 13 ms
  half-life). Two lines each. Fast enough to read as a hit, not so fast that any
  single frame teleports — the landing used to move the gun 13 cm in one frame.

The test is a REFINEMENT, not a threshold, because a threshold cannot tell the
two cases apart. `locomotion.test.ts`'s `continuity` block runs one scripted
timeline — every stance entered and left, both edges of a jump, a strafe
reversal through zero, a stop — at 60 Hz and at 240 Hz, and requires the largest
single-frame movement in all six output channels to at least halve. A continuous
animation moves proportionally less per frame at a finer timestep; a step
function moves exactly as far, because a step is not a rate. That is what caught
the bob amplitude: `offsetX` came back at **1.17**, larger at the higher
framerate, because a shorter frame lands the cut nearer the peak of the sine.

Two more things fell out of writing it, which is the argument for the test:

- `stride` initialised to 1, which meant every spawn and respawn began at full
  bob amplitude and eased down — a 1.6 cm dip nobody had asked for.
- The scripted poses were SELECTED (`healProgress > 0 ? healPose : reloadPose`),
  a hard cut between two curves. They are summed now, like everything else in
  §22.

The one thing deliberately left abrupt is the frame you hit the floor.

---

## 23. M2's second half: what a round actually does

M2 is "the look", and the first pass at it was the *frame*: the low-res target,
GTAO, the split-tone grade, haze, the accent composite, bloom, dither, the
NEAREST upscale. All of that is about how the world is presented. None of it is
about the thing the player is doing eleven times a second.

What was still there when the frame was finished:

| Effect | What it was |
|---|---|
| Muzzle flash | a three-stop ramp on a billboard — the one part that was done |
| Tracer | an untextured `boxGeometry`, uniform colour, hard edges |
| Impact | **one untextured 22 cm quad of `#E8E6E0`, 0.55 s** |
| Blood | did not exist, despite being one of the five allowed accents |

The impact is the one that matters. A pale square stuck on a wall is a
placeholder, and it had survived two milestones because nothing in the test
suite asserted that a round arriving produced anything in particular — "it
produces one flat quad" and "it works" were indistinguishable.

### 23.1 An impact is an EVENT, and a decal is what is left over

art-direction §4 makes the argument in the course of talking about blood, and
the point generalises to concrete:

> "Blood must be sold by **motion**. The spray particle at the moment of impact
> is the hit feedback; the decal is just residue."

So a round arriving is now four things, in `game/effects.ts`:

- a **burst** — the flash at the moment of arrival, ~75 ms, `life²` so it
  collapses rather than dimming;
- **debris** — thrown into the hemisphere around the surface NORMAL, integrated
  with gravity and drag in honest units, and stretched along its own velocity by
  the distance it covers in `impactDebrisStretchSeconds`, which is the cheap
  version of motion blur and most of what makes a spark read as fast;
- **dust** — the only one that GROWS while it fades;
- the **decal**, which now lasts 6 s rather than 0.55 and is a textured chip
  rather than a square.

The material never changes their colour, because impacts are luminance and
art-direction gives no impact palette. It changes their PROPORTIONS: concrete
dusts and barely sparks, metal sparks and barely dusts, flesh does neither and
sprays the one hue on the list. Behaviour is the only channel available, and it
turns out to be enough.

### 23.2 Per-instance alpha, because "it fades" was a comment and not a fact

An `InstancedMesh` shares one material, so `opacity` belongs to the whole pool.
The old effect layer worked around this by SCALING — the decal shrank as it
aged — which reads wrong for a mark rather than a cloud: a crater is a fixed
size and one that shrinks makes the wall look like it is healing over.

three's `instanceColor` solves it for additive materials, where multiplying
toward black *is* a fade. It does not solve it for the decal or the dust, which
are alpha-blended: darkening them produces a dark smudge, and against §2's
crushed dark end a dark smudge is indistinguishable from a shadow.

`render/instanceAlpha.ts` is a float attribute and eleven lines of shader
injection. It carries one non-obvious line — `customProgramCacheKey`. three
caches programs by material class plus that key, and the combat layer has seven
`MeshBasicMaterial`s; without the override a patched material can be handed the
unpatched program, and the symptom is one mesh silently ignoring its alpha while
its neighbour works.

### 23.3 Three bugs a browser found, and one a test should have

`bun test` and `bun run check` were both green while all four of these were
live. §21 said the same thing about the GLSL; it is worth restating that the
effect layer has exactly the same property, because most of it is arithmetic
whose only output is a pixel.

1. **The billboard basis carried a scale factor of the camera distance in
   metres.** `billboardX.copy(axis).multiplyScalar(towards.dot(axis))` mutates
   `billboardX` — it is left holding `axis × (towards·axis)` rather than the
   unit axis, and `towards` is `cameraPos − position`, unnormalised. Tracers
   rendered as amber bars fanning across the entire frame, and the colour-budget
   meter measured them at **2.65%** — most of the 3% budget spent on five
   tracers. After the fix the same five read 0.00%. This one is now
   `render/billboard.ts` with `billboard.test.ts` asserting the basis is
   orthonormal across four orders of magnitude of camera distance, which is two
   lines and would have caught it before a browser ever ran.
2. **A billboard centred on a surface is half INSIDE that surface.** The burst
   and the dust were offset 2 cm along the normal, which is right for a decal
   lying flat and nowhere near enough for a 90 cm camera-facing quad: most of
   each one z-failed and the effects were invisible while their pools reported
   them live. They are now held clear by their own radius, which matters most
   for the dust, since a fixed offset that clears the surface at spawn is buried
   by the time the cloud has quadrupled.
3. **Negative alpha wrapped to 255 in a `Uint8Array`.** The chip texture's edge
   window used the unragged radius, which is 1.41 at a corner, so `(1 - r) * 4`
   was −1.6 and `Math.round` wrote −408 into an unsigned array. The corners of
   every decal came out fully opaque — the exact hard-edged square the line was
   written to remove, only brighter.
4. **Texel centres never reach a texture's edge.** `(y + 0.5) / H` runs from
   `0.5/H` to `1 − 0.5/H`, so a cross-section falloff of `1 − v²` leaves the
   outer rows at 23% alpha on the beam and 41% on the spark — a hard-edged
   rectangle around every tracer and every piece of debris. Anything additive
   has to reach zero at its own boundary or it is drawing its own geometry.
   `nothing has a hard edge` in `effects.test.ts` checks all four textures.

The fourth is the interesting one, because it is a pure function with no engine
involved and was caught by a unit test the moment one existed. The first three
needed a frame. That ratio — one in four catchable without a browser — is worth
knowing when estimating a rendering task.

### 23.4 Two feel numbers that were wearing disguises

CLAUDE.md: "a multiplier bolted onto a config value to make its units work —
that is a hardcoded feel number wearing a disguise. Give the config number
honest units instead." Two turned up here.

- `flashScale` was a multiplier on a 0.52 m quad. It is `flashMetres` now.
- The first-person flash was `flashScale × 0.55`, a bare literal in the render
  loop. It is `flashLocalMetres`, and it is a separate number rather than a
  fraction because the two flashes are at wildly different distances from the
  eye — what matters is the angle each subtends, and only an explicit size
  controls that. At the old value the flash covered roughly 60° of the screen:
  every shot whited out the impact it had just caused, so all the work at the
  far end of the round was invisible for its first 75 ms.

---

## 24. Five weapons, two hands: the loadout, and the two new fire modes

§8 promised that adding a weapon touches its own config file and nothing else,
and named the one exception in advance: *"a genuinely new behaviour — a
charge-up weapon, say. That adds one `fireMode` enum value and one entry in the
strategy table."* This is that promise being cashed, four times, and it is worth
recording which parts of it held and which needed structure that did not exist.

**Three of the four weapons were pure data.** The KR-7 (assault), the WSP-4
(SMG) and the pistol's demotion to secondary are JSON and nothing else — no sim
change, no protocol change, no render change. §8 was right about them.

**Two things needed code, and both were foreseen.** The PLR-3's burst and the
ARC-90's beam are `FireMode.Burst` and `FireMode.Beam`: two enum values and two
branches in `stepWeapon`, exactly as predicted. What §8 did *not* anticipate is
that both branches carry STATE across ticks — a burst's unspent rounds, a beam's
charge and its commitment — and state that crosses a tick has to survive
reconciliation, which means it goes on the wire. That is the real cost of a new
fire mode and it is not one enum value: it is three fields on `WeaponState`,
two bytes in the local block, and a protocol bump.

**One thing needed structure §8 never mentioned at all: carrying two.**

---

### 24.1 The loadout is one integer plus two weapons

`shared/sim/loadout.ts`. A player has `slots[2]`, an `activeSlot`, and a
`raiseTicks` countdown. `stepLoadout` resolves the slot request, then calls
`stepWeapon` on whichever weapon is up — so there is still exactly one weapon
implementation and it does not know that a second weapon exists.

The swap is **predicted**, for the same reason movement is. A weapon change that
waited for an ack would put a full round trip between the key and the gun
moving, and that is the most visible latency a shooter can have.

Three decisions inside it are worth the words:

**The swap is a RAISE, not a holster-then-draw.** The obvious model is two
timers with the switch at the boundary. It is also two integers on the wire, two
things to rewind, and a third state ("neither weapon is up") that every consumer
has to learn about. What it buys is a beat where a gun goes down. That beat is
worth having, so it is kept — as part of the raise: the active slot flips on the
tick of the input, and the new weapon is unusable for its own `raiseTicks` while
the viewmodel lifts it from below frame. One integer, one state, and the player
cannot tell the difference. What they *can* tell is that the railgun takes 0.6 s
to come up and the sidearm takes 0.2 s, which is the thing the mechanic is for.

**Stowing abandons everything in flight.** A half-finished reload, an unspent
burst, a part-charged amp. A reload that survived a swap would make the swap a
free cancel — start one, switch away, switch back with it still running — and
every one of those is a rule a player has to be *told* rather than one they can
feel.

**A live beam cannot be stowed at all** (`canStow`). Committing to the ARC-90's
discharge means committing to it; being able to duck out by tapping `2` would
delete the only cost the weapon has.

**The swap edge lives on the LOADOUT, not on the weapon.** `stowWeapon` clears
the weapon's `lastButtons` deliberately — so that coming back to a weapon with
the trigger already held reads as a fresh press rather than firing a burst
nobody asked for. If the swap edge read that same field it would see a held key
as a fresh press and the player would ping-pong between slots for as long as
they held it. Two edges, two histories.

---

### 24.2 The two new fire modes, and what each one commits to

Both are **commitments**, and that is the design rather than an implementation
detail. A burst you can cancel is a semi-auto with a worse trigger; a beam you
can feather is a machine gun with extra steps.

**Burst** (`PLR-3 TRIDENT`). One press buys `burst.count` rounds and the trigger
has no further say. `cooldownTicks` is measured from the LAST round out, not
from the press, so the cadence is the same whether the burst was clean or ran
the magazine dry mid-way — a rhythm the player can learn rather than a number
that changes with circumstance. Three rounds inside 80 ms read as one thump, and
inside 26 m three of them kill: the whole weapon is "land the burst, they drop".

**Beam** (`ARC-90 CINDER`). Four beats, four config numbers, because the player
experiences them separately:

| beat | number | what it is |
|---|---|---|
| wind-up | `chargeTicks` 22 | 0.73 s of telegraph, for you and for whoever is looking at you |
| bleed | `dischargePerTick` 3 | released charge drains 3× faster than it built, so feathering buys nothing |
| the beam | `drainPerTick` 1 | magazine ÷ drain ÷ tick rate = 2.5 seconds of owning the room |
| the bill | `ventTicks` 24 | 0.8 s of nothing at all, afterwards |

It fires one sample per tick — "rate of fire" is not a property a beam has, so
`drainPerTick` is the honest knob — with **no cone and no spray at all**. That
is what the wind-up buys, and it is the cleanest statement of the weapon: the
ARC-90 is not inaccurate, it is *slow to start and impossible to stop*.

`ventEndTick` is a separate field from `reloadEndTick` and not merged into it,
because the two do different things when they expire: a reload moves
ammunition, a vent moves nothing. Sharing the field would have the amp refill
itself for free every time it burned out, which is the opposite of a cost.

---

### 24.3 Penetration is a re-cast, not a second traversal

A death ray that stops at the first shoulder is a rifle. So a beam sample passes
through up to `beam.pierce` bodies, and only the wall ends it.

The obvious implementation — collect every intersection along the ray and sort
them — would be a second definition of what a hit is, sitting next to
`resolveShot`, which already knows about the rewind, the cover bound, the zone
multiplier and the falloff. So penetration is instead the SAME function called
again with an `ignore` set of everything the sample has already gone through.
`pierce` is capped at 16, so the repeated casts are bounded and tiny next to one
tick of movement.

The cost of getting this wrong would not have been a crash. It would have been a
weapon that quietly did single-target damage while its documentation said
otherwise.

---

### 24.4 What the local block had to grow, and what it deliberately did not

32 bytes → 43. Both slots' config id and ammunition, the active slot, the raise
countdown, the burst's unspent rounds and the beam's charge. 330 B/s per client
against a 30 KB/s budget, and `bun run check:protocol` reports it.

The argument for each is the same one v4 made about the magazine: these are pure
functions of the command stream right up until the server runs a step the client
did not, and after that *nothing else in the protocol can resolve them*.

Three things were deliberately left off:

- **The stowed weapon's fire credit, spray index and bloom.** Nothing about a
  weapon can advance while it is put away, and `stowWeapon` zeroes what would
  have been stale anyway.
- **A remote player's charge.** 22 ticks of a state nobody else can act on. The
  thing an enemy needs to see is the discharge, and that is unmissable.
- **A "beaming" state flag.** The replicated `stateFlags` byte has no bits left
  (see `SERVER_OWNED_STATE`), and it does not need one: a beam broadcasts a
  `SHOT_FIRED` per tick like anything else, and the client treats consecutive
  samples from one shooter as one live beam.

That last decision has a bandwidth consequence, and it is why
`tools/protocol-size.ts` stopped modelling the pistol. It was projecting the
event budget off `M1_WEAPON` — the 220 RPM sidearm, the *quietest* thing anyone
can carry — which understated it by a factor of four. It now derives the loudest
weapon from `sustainedRoundsPerSec`, which is `rpm / 60` for an automatic, the
burst's true cadence for a burst, and the tick rate for a beam. Seven players
all beaming is 22.4 KB/s: under budget, with 1.34× rather than 2× of headroom.

---

### 24.5 The consequences that reached other systems

Adding four weapons did not touch the renderer's shot path, the movement
solver, the lag-comp history or the AI. It did surface five places that had
quietly assumed there was one weapon:

1. **The player's hitbox came from the weapon.** `recordHistory` recorded every
   player using `M1_WEAPON.hitbox`. That was the same object as `HUMANOID_STD`
   by coincidence, and the day someone authored a weapon with a different
   `hitbox` field, every player in the room would have changed SHAPE with their
   loadout. It reads `HUMANOID_STD` now — the player's hitbox belongs to the
   player.

2. **The feel store was one weapon's numbers.** It now follows what is in the
   player's hands, which means the split between "the gun's numbers" and "the
   body's numbers" (§22) stopped being documentation and became code that runs:
   `weaponView(cfg)` is the set `applyWeaponFeel` assigns on every swap, and
   everything outside it survives untouched. A number in the wrong half is now a
   *visible* bug — a player's gait changing when they swap — rather than a
   comment nobody checks.

3. **The feel lab hardcoded `"vk9"` server-side.** Correct with one weapon; a
   silent desync generator with five. Dragging the SMG's rate of fire would have
   changed the SMG on the client and the sidearm on the server, and the lab
   would have measured the difference and called it recoil. The client names the
   weapon in the request now.

4. **The dev panel's teleports were bound to bare digits**, which are weapon
   slots. They moved behind Alt, and `tools/measure-frame.mjs` moved with them —
   a dev key that also swapped the gun would make whatever frame it was about to
   measure untrue.

5. **Weapon selection could be tapped faster than a tick.** `down` is a level
   sampled once per 33 ms, which is fine for movement and fatal here: tapping
   `2` for your sidearm is a reflex, and a swap that silently does not happen
   leaves the player shooting the gun they thought they had put away. Slot
   presses are latched on keydown and consumed by the command that carries them,
   like the trigger's sub-tick stamp and the mouse wheel.

---

### 24.6 What the tests learned

`weapon-prediction.test.ts` used to assert one property against one weapon. It
now runs the agreement tests **against every weapon in `ALL_WEAPONS`** and reads
every expectation off the config — because with five weapons "the client and the
server agree" is five properties, and the four new ones are exactly where the
risk moved. A suite that only exercised the automatic weapon would be green
while the pulse rifle fired four rounds on the client and three on the server.

Two existing tests turned out to have been measuring a weapon rather than a
mechanism, and both were strengthened rather than relaxed:

- **"recovery outruns the climb"** compared `M1_WEAPON.rpm` against the *live
  feel store*, which silently became a comparison between two different guns the
  moment the store started following the equipped weapon. It is now asserted for
  every weapon, against `sustainedRoundsPerSec` so a burst weapon's cooldown and
  a beam's tick rate are accounted for rather than its nominal rpm.

- **"the peak of the viewmodel kick does not depend on framerate"** was one
  assertion doing two jobs. The SMG's rise rate is 165/s — a 6 ms time constant,
  and one 30 fps frame is five of those. No integrator can report the peak of a
  curve it samples once, long after the peak has passed, and demanding that it
  does is demanding the spring be slower rather than correct. So the claim is
  split: a 10% spread across framerates that can resolve the rise, and
  **monotonicity in the timestep** across all of them. The second is a *better*
  test of the original bug than the spread was — `min(1, rate*dt)` made the kick
  an assignment at low framerates and a spring at high ones, so the measured
  peak went 0.180 → 0.210 → 0.206 → 0.201: not monotonic, and hardest at 60. A
  spread test tolerates that if the numbers happen to land close together.
  Monotonicity does not.

The tail test's tolerance is now derived from the weapon's own return rate
rather than being a flat 20% — because what is left after the exponential form
is right is pure sampling error, and its size is `rate × dt`. The flat number
was really the VK-9's rate in disguise, and it failed the moment a weapon
returned faster.

---

### 24.7 Still open

- **No audio.** Every weapon names its samples in `audio` and none of them
  exist, which is the same blocker M1 sign-off already carries. The ARC-90 needs
  the most: a wind-up, a catch, a two-and-a-half-second loop, and a vent. Its
  whole legibility to an *enemy* is currently visual only.
- **The viewmodel poses are unmeasured.** Each weapon carries a `viewmodel`
  block — rest offset, length, orientation — and the orientation in particular
  is a guess that the supplied models share the pistol's authoring convention.
  Every one of them is a live slider in the feel lab; none has been sat with.
- **The beam's colour budget is unmeasured against a real frame.** A 200 m
  accent column is the largest accent area the game can produce and exactly the
  case art-direction's 3% was written about. `beamCoreMetres` and
  `beamGlowMetres` are sliders and the look HUD's meter is the thing that
  decides them — that measurement has not been made.
- **Drones still borrow `M1_WEAPON`'s ballistics** for range and falloff shape
  while doing their own flat damage. Giving AI its own weapon config was M5's
  job and remains undone; it is now the last place a weapon config is used for
  something that is not a player's weapon.

---

## 25. The gun nobody could see, and the panel that hid it

Three things came out of the first play session with five weapons. One was a
bug with no symptom at the origin, one was a picture nobody had looked at, and
one was a tool that had been in the way for two milestones.

### 25.1 `Box3.setFromObject` returns WORLD bounds

The viewmodel was invisible. Not misplaced by centimetres — gone.

`fitModel` scales a loaded glb so its longest axis is the weapon's own
`lengthMetres` and then recentres it on its bounds. It measured with
`Box3.setFromObject`, which returns **world** bounds, and that is fine exactly
once: while the model is still detached, world and local are the same thing.

Five weapons meant the model had to be refitted when the player swapped, which
moved the call from a `useMemo` during render — before the object was in the
scene graph — to an effect that runs after React has parented it to the group
that TRACKS THE CAMERA. From then on the recentre subtracted the camera's world
position from the model's local position, and the gun was left tens of metres
behind the player.

The part worth remembering is that **the bug has no symptom at the origin**. At
(0, 0, 0) world and local agree and everything looks right. The dev room spawns
at (−8, 0, 12), which is the only reason it showed at all.

`localBounds` computes each mesh's geometry box through
`inverse(object.matrixWorld) · child.matrixWorld`, which is independent of the
parent, of the object's current scale, and of anything the caller did first. It
is in its own file with a test that parents the model to something translated
before measuring — every other test in that file passes against the broken
version.

A second fault sat underneath it and would have survived the first fix: the
refit was keyed on the POSE NUMBERS alone. Marking the pose dirty when a load
resolves and then waiting for React to commit the new model leaves a window
where the old model is still mounted — that frame fits the old model and records
the new pose as done, so the model that actually arrives is never fitted. It
stays at scale 1, which for these assets is a gun nine times too big with the
camera inside it. It is keyed on object identity now, which has no window.

### 25.2 Every weapon pointed backwards, and had since M1

All five supplied glbs run their long axis along +X with the muzzle at +X, so
facing one down the camera's −Z is a **+90°** turn about Y. `yawDeg` was −90,
and had been since the pistol arrived in M1.

There is no test that would have caught this and there should not be one. A
viewmodel is a picture; the only test for a picture is looking at one. What CAN
be recorded is the measurement — the model's own bounds are 1.9 × 0.844 × 0.208,
the long axis is X, and +90 is what maps it to −Z — so that the next person
changes the number for a reason rather than by trying both.

Two things fell out of fixing it:

- **The orientation was a React `rotation` prop**, so the feel lab's three
  orientation sliders moved numbers that never reached the model. The feel store
  is a plain mutable object by design and nothing re-renders when it changes —
  which makes any tuning value read as a prop a control connected to nothing.
  Pose and fit are applied imperatively in the frame callback now, four float
  compares a frame.
- **`restZ` has to scale with the weapon.** The fit centres a model on its own
  bounds, so a weapon of length L straddles the rest point by L/2 either side.
  At the pistol's −0.25 the 1.12 m railgun put 56 cm of itself behind the camera
  and the remainder across the whole frame.

### 25.3 The dev panel was in the way, twice

It **obscured its own subject**: a column of buttons over the middle of every
capture, and `?hud=0` — the switch that takes the interface away so a frame can
be judged — took the controls with it. The tool and the subject could not be on
screen at once.

Its **key bindings owned keys the game wanted**: `1`–`9` teleported, which
stopped being free the moment weapons had slots, and `M`, `N`, `G`, `P`, `0`
and `.` were each one collision away from the same problem. Moving the
teleports behind Alt was a patch on the shape, not a fix — a dev key that also
does something in the game makes whatever you were about to look at untrue.

A console has neither problem: one key, on screen only while you are typing,
and **no bindings at all**. The command table is a pure function of a string in
its own file, so prefix resolution, ambiguity, argument validation and
context-dependent completion are all tested without a DOM.

Three things it needed underneath, each interesting for its own reason:

**`S_DEV_REPLY`, and why it is not a version bump.** `runDevCommand` has always
produced a sentence and always thrown it into a server-side log, which is the
wrong place: the person who needs to know a command was refused is the one who
typed it. The version gate exists so a stale tab cannot misparse a packet whose
LAYOUT moved; a new server→client id moves no byte of any existing message and
the client's dispatch already ignores ids it does not know. An old client drops
these and is otherwise correct.

**A "keep this hand" sentinel.** `give` names one weapon, so `SetLoadout` needed
a third meaning beyond "this weapon" and "empty": 0xFF leaves a slot alone.
Without it every `give kr7` would silently disarm the sidearm — the kind of rule
nobody discovers until they reach for it.

**A flag on `InputSampler`, not an event trick.** The first version swallowed
keys from a capture-phase listener, and it could not work: `stopPropagation`
during CAPTURE prevents the event descending to its target, so the console's own
text field never received a character. The event phases cannot express "this
element yes, that listener no". A flag can, and it states the rule plainly —
while the console is open the game receives nothing. Everything held is released
on the way out, or opening the console mid-sprint leaves `W` latched, which is
the failure `onBlur` already exists to prevent arriving through another door.

### 25.4 The armoury: map data, not entities

Weapon racks in the dev room: walk up, press `F`, take that weapon.

The obvious implementation is an archetype, a spawn record and a `configId` on
the wire. It would work and it would cost bytes per client per tick to replicate
a fact neither side can disagree about — a rack never moves, never runs out and
never disappears, so both sides have everything they need the moment
`S_WELCOME` names the map. Ammunition and health packs ARE replicated, and the
difference is exactly that they can be taken: `Health` carries whether one is
still there and two clients must not disagree about it.

So a rack is map data, the client builds its scene graph once from it, and the
whole feature costs nothing on the wire.

What that buys has to be paid for in one place: **the range check has exactly
one implementation** (`sim/racks.ts`). The client draws "F · TAKE ARC-90 CINDER"
from it and the server honours the key from it. A prompt derived from a second
definition of "close enough" would appear on a tick where the key does nothing,
which reads as an input bug and is not one.

Three rules the interaction needed:

- **Edge-triggered, not level.** Standing at a rack with `F` held would re-equip
  thirty times a second and refill the magazine every one of them.
- **Taking the weapon you already hold does nothing.** Same argument from the
  other side: otherwise every rack is an ammo crate you can lean on, and the
  reload becomes optional in the one room where reload timing is measured.
- **It changes the CHOICE, not the weapon state.** `conn.loadoutKeys` is what a
  respawn re-issues from, so a weapon taken off a rack is still in your hands
  after you die — which is what makes the dev room usable for tuning something
  that kills you.

The row itself is derived from the weapon registry rather than typed out, so a
sixth weapon dropped into `config/weapons/` grows a sixth rack without anyone
editing a map. That is the same promise §8 makes about the sim, applied to the
room the sim is tested in.

The one real cost is bytes: five weapons at 12–15 MB is 65 MB of glb fetched in
the background when the dev room mounts. It is worth paying there and nowhere
else — the fetch doubles as a warm cache, so every model the racks pull down is
one the viewmodel does not stall on later, and a raid map has no racks and pays
none of it.

---

## 26. Two effects that were drawn every frame and could not be seen

Three things came back from a play session: *"the weapons are the wrong way
around"*, *"no visible laser (also weren't there visible trails for the bullets
originally?)"*, and *"love and polish"*. The first two turned out to be one
class of fault twice, and it is a class §21 named but did not exhaust: **a
rendering bug with no error, no wrong number, and nothing missing from any
readout.**

### 26.1 The guns pointed backwards, and a thumbnail said they did not

`yawDeg` on all four new weapons was `+90`. I had set it during the previous
session by looking at a 640×360 capture and deciding the barrel was on the
correct side. It was not; the guns were pointing back at their owner, and it
took a person playing the game to say so.

The fix was not to flip the sign and hope. Each `glb` was parsed, its triangles
rasterised to a side-on orthographic image, and the images looked at. All five
models are authored the same way — **muzzle at −X, grip and stock at +X** — and a
yaw of −90° about Y maps −X onto −Z, which is where the camera looks. So −90 is
the convention, it lives in `VIEWMODEL_POSE_DEFAULTS` once, and all four
per-weapon overrides are gone. An override in a weapon's config now means "this
model was authored differently", which is the only thing it should ever mean.

The general lesson is about the evidence, not the axis. A viewmodel is a
picture; the only test for a picture is looking at one; and a 640×360 thumbnail
of a gun that fills a third of the frame is not looking at one. Where a
screenshot is too small to settle a question, render the asset itself at a size
that can.

### 26.2 An effect drawn along the view axis has no screen-space extent

The beam was worse, because every single readout said it was working. Live in
the pool, one instance, alpha 1.0, on `ACCENT_LAYER`, `frustumCulled={false}`,
matrix written every frame with a clean orthonormal basis and a length of 27.1
metres, the HUD reading `DISCHARGE` and the amp draining. Nothing to fix,
according to everything the game could tell us. And an empty frame.

The geometry is the whole story. A tracer and a beam are both a unit quad rolled
about their own axis to face the viewer (`billboard.ts`), and **that quad's plane
always contains its axis**. Point the axis down the view direction and the plane
contains the view direction too — the quad is edge-on, and a plane seen edge-on
projects to a line of zero width.

Every shot the local player takes runs down their view axis by construction. So
this was true of every tracer and every beam the player had ever fired. The
tracer's origin was the eye, so it projected to a single point at the crosshair.
The beam had a 12 cm downward nudge (`BEAM_LOCAL_DROP`), which does not help:
it makes the quad a horizontal ribbon 12 cm under the camera, still edge-on,
now a wedge about 24 px tall at 720p with most of it behind the viewmodel.

It is worth being precise about why an offset alone cannot fix this, because the
obvious repair is to make the nudge bigger. It cannot work at any size. The quad
contains its axis; the axis is the view direction; therefore the plane contains
the view direction, whatever the offset. What has to change is the **axis**.

The fix is what a real gun does: the round leaves the *barrel*, which is down
and to the right of your eye, and travels to a point on your view axis. That
line is off-axis at the near end and converges at the far end, so it has real
screen extent along its whole length — a wedge from the lower right of the frame
to the crosshair, which is what a first-person laser has looked like since
Quake. It is also simply true, which is why it looks right.

**The muzzle is derived, never tuned.** `ViewmodelPoseConfig` already says where
the gun on screen ends: the model is centred at (`restX`, `restY`, `restZ`) and
is `lengthMetres` long down −Z after its yaw, so the muzzle is
`restZ − lengthMetres/2` and costs nothing to know. The VK-9 fires from 43 cm in
front of the eye and the ARC-90 from 1.34 m, which is a difference between those
two guns and not a constant either of them should have been carrying. This
deleted four hardcoded feel numbers — the flash's `0.55` forward and `0.09`
down, and the beam's `BEAM_LOCAL_START` and `BEAM_LOCAL_DROP` — each of which
was a guess at a quantity the weapon config already held. One definition, in
`render/localMuzzle.ts`, used by the flash, the tracer, the beam and the charge
orb.

What it deliberately does **not** read is the viewmodel's live transform. Sway,
bob and kick move the gun a couple of centimetres, and a beam anchored to them
would swing its far end metres across the room: a 2 cm wobble at the muzzle is a
40 cm wobble at a wall 28 m away. The muzzle comes from the REST pose, which is
where the barrel is on average and stays put while the gun jumps about in front
of it.

### 26.3 The beam was also wearing the tracer's gradient

Half the invisibility was geometry and half was the ramp. Both effects sampled
`makeTracerTexture`, whose alpha is `u³` along the length — correct for a round
in flight, which is bright at the head and fades behind it. A beam is not in
flight. It is a standing column, and `u³` on a standing column puts every scrap
of its opacity at the FAR end, which for the shooter is the point on the
crosshair where the whole thing converges to nothing. Twenty-seven metres of
beam, rendered as a few pixels at the tip.

`makeDischargeTexture` is the opposite ramp: opaque along its whole length, hot
at the muzzle and cooling over the first third, easing out over the last tenth so
the column does not end in a hard edge where it meets the wall — the impact
burst covers that seam. Same two palette stops, so no new colour enters the
frame.

### 26.4 What the test asserts

Not "the muzzle is at position P" — that is the implementation restated. The
test projects the drawn line's two endpoints through a real `PerspectiveCamera`
and asserts they land **more than a tenth of the frame apart**, for all five
weapons' poses. It also asserts the property in its negative form: the
eye-anchored line the code used to draw is measured at a separation of zero.
That second assertion is the one that would have caught this before a browser
ever ran, and it is two lines.

The measured cost, from the look HUD with the budget meter on: the ARC-90's beam
at its full 28 m is **0.26% accent coverage** against art-direction's 3% target
and 5% hard fail. The open question in CLAUDE.md — whether `beamCoreMetres` and
`beamGlowMetres` fit inside the budget — is answered, and it fits with an order
of magnitude to spare. It is worth saying that this number was previously 0.00%
for the honest reason that the beam was not being drawn.

### 26.5 What the beam's width is actually constrained by

With the beam visible for the first time, its two width sliders could finally be
judged against a frame instead of guessed at, and the answer was the opposite of
what the frame suggested. The shipped `beamGlowMetres` of 1.35 makes a very wide
column — at a 1.34 m muzzle it fans across most of the lower frame — and the
obvious reaction is to narrow it.

Narrowing deletes the weapon. The internal target is 320×180 (art-direction §7),
so a 0.38 m column is under a pixel across for most of its length and the
discharge reads as a faint smudge; at 640×360 output the measured accent
coverage falls from 0.84% to 0.13%, which is the meter agreeing that there is
almost nothing there. **The low internal resolution is the binding constraint on
every accent effect's width**, not the colour budget — the budget has room
(1.53% peak against 3%) and the pixel grid does not.

That generalises past this weapon: any accent that has to be legible has to be
wide enough to survive the downsample, and `tracerWidthMetres` at 13 cm for a
9 mm round is the same trade already made once and already documented in its own
comment. It is worth stating as a rule rather than rediscovering it per effect.

---

## 27. Polish pass: the gun's distance, the plate, and where a mark lives

Six complaints from a play session, and they split cleanly into two kinds:
three that are numbers, and three that are the same structural mistake in three
places. The numbers are in the weapon JSON and need no explanation here. The
structure is worth writing down, because the structural fault is one this
document has already made twice under different names.

### 27.1 The rest pose measured the wrong end of the gun

Every weapon shipped with `restZ = −0.21 − lengthMetres/2`, which is the rule
"put the model's REAR 21 cm in front of the eye". §22.1 records that rule being
adopted and CLAUDE.md records it as an open question. It is wrong, and the way
it is wrong explains why it survived: 21 cm sounds close.

`fitModel` centres a model on its own bounds, so the rule fixes the near end and
lets the far end fall where the length puts it. On the KR-7 that is a muzzle
1.07 m from the eye and on the ARC-90 1.34 m. A metre of gun stretching away
toward the crosshair does not read as a weapon being held; it reads as an object
in the room, which is exactly the report — "the weapons feel too far away from
the player".

The rule is now "put the MUZZLE at a fixed distance":

    restZ = −(muzzleMetres − lengthMetres/2)

with `muzzleMetres` from 0.42 on the sidearm to 0.86 on the railgun. The rear
lands at or behind the eye plane, which is where a shouldered weapon's rear is,
and the part that crosses the near plane was never visible. `restX` and `restY`
had to come in with it: screen position is the RATIO `x/|z|`, so halving the
distance while leaving them alone throws the gun into the corner of the frame.

The distances themselves are still sliders and still want a person to sit with
them. What has changed is which end of the model the number is about.

### 27.2 A mark on a surface is not a point and a normal

The decal was a fixed-size quad, centred on the impact point, oriented by
`setFromUnitVectors(unitZ, normal)`, in world space, for six seconds. Three
distinct bugs, all reported from one session:

- **It hangs in the air.** A round that hits a crate leaves its mark at the
  world position the crate was at. Shove the crate and the hole stays behind.
- **It peeks over corners.** 13 cm of decal centred within 6.5 cm of an edge
  hangs off it. On a 56 cm crate that is a quarter of every face.
- **It has no U axis.** `setFromUnitVectors` picks an arbitrary roll about the
  normal, so there is no basis in which to say "clip this to the face" even if
  you wanted to.

The fix is one idea: **a decal is placed in the space of the thing it landed
on**, with an explicit tangent basis and half-extents already clipped to that
surface's face. `client/src/game/decals.ts` does the geometry at spawn and
`useCombatFrame` transforms it back out every frame. For static geometry the
owner space IS world space and the transform is free; for a crate it is the
interpolated orientation the renderer already had, so a mark rides the crate
through being shoved, tumbling and settling with nothing per-frame to maintain
and nothing on the wire.

Two details are load-bearing:

- **The owning box is the one whose FACE the normal points off**, not the first
  box that contains the probe point. A crate resting against a wall is inside
  both, and `CompositeWorld` queries the static half first — so "first
  containing box" attributes every mark on that crate to the wall, and the mark
  then refuses to move when the crate does. The candidate is chosen by distance
  to the expected face plane.
- **A prop is refitted against its ORIENTED cube**, not against the
  `DynamicBoxWorld` bound that found it. The bound is the right shape to find a
  crate with and the wrong one to clip against: a tilted crate's axis-aligned
  bound is bigger than the crate and none of its faces are the crate's.

Clipping is a slide, then a shrink, and the order matters. A round landing 2 cm
from an edge leaves a full-size mark 6.5 cm from it — a real chip does not stop
at the edge, the material past the edge simply is not there to mark. Only a face
NARROWER than the decal shrinks it.

Bodies get no mark at all. There is nowhere to put one, and art-direction §4
already says the spray is what carries a hit on flesh; a chip stuck to a player
in world space is the hovering bug with a person instead of a crate.

### 27.3 The beam was a plate, and the flare is what made it obvious

"The seam (that it's only a plate) is visible" is a precise report and it had
three causes, only one of which is the obvious one.

**The flare was applied to the column.** `beamFlareMult` is 3.2 and
`beamGlowMetres` is 1.35, so for the first 130 ms the beam is a 4.3 m wide quad
passing 60 cm from the shooter's eye. It intersects the floor, and a quad
intersecting a plane draws a perfectly straight line along the intersection —
which is the "seam". The flare belongs on the emitter, which is a billboard and
therefore cannot intersect anything: `beamFlareWidthMult` is what the column
gets now, and it is 1.5.

**The column had a hard end at the muzzle.** `makeDischargeTexture` faded the
far end into the impact and left `u = 0` at full alpha, so the beam began as a
rectangle. For everyone else that rectangle is edge-on at 20 m and invisible;
for the shooter it is 60 cm away and it is the thing they are looking at. Both
ends ramp now, measured from the first texel's CENTRE rather than from `u = 0` —
the same off-by-half-a-texel that §23.3 records for the spark, and
`nothing has a hard edge` caught it again.

**A cylindrical billboard has no answer for being viewed along its own axis**,
and the shooter is permanently in that case: their beam runs from the viewmodel
muzzle to the crosshair. There is no roll that helps, because the quad's
cross-section is the same 1.35 m however it is rolled, and at 60 cm that is most
of the frame. So the column narrows as the view lines up with it
(`beamAxialNarrow`) and the emitter flare takes over — which is also what the
effect should look like. A beam pointed at you is a dot, not a curtain.

What makes it read as lethal rather than as a light being switched on is not
width. It is the white-hot filament inside the amber sheath (the same two
palette stops the tracer already interpolates between — no sixth colour), the
flare at the emitter, and the arcs.

### 27.4 Arcs, and why the emitter is a clock

The ARC-90 had no particles at all. It has one class now — an `Arc`, a short
filament that snaps out of the emitter or off whatever the beam is cutting and
retracts as it dies. A filament rather than a spark because the two say
different things: a spark is material coming off and an arc is current finding a
path, and the weapon that leaves scorch marks wants the second one.

It is emitted from `update` on a fixed interval with the remainder carried, NOT
from the arrival of a sample and NOT as a per-frame probability:

- Hanging it off samples would make the shower stutter with the network, which
  is the mistake the beam itself avoids by being a level (§26.3).
- A per-frame probability throws half as many particles at 30 fps as at 60, so
  the effect silently becomes a function of the machine — the same class of bug
  as `x -= x * rate * dt` in §22.4, and it gets the same test.
  `arcsSpawned` exists so that test can count emissions rather than live
  particles, which are a rate times a lifetime and would hide a doubling.

### 27.5 A beam scorches; it does not chip

`IMPACT` has carried a flags byte since M1 and it has always been zero. This is
what it was reserved for: `IMPACT_FLAG.Burn`, set from the firing weapon's fire
mode, because the receiver genuinely cannot work it out — `SHOT_FIRED` names the
weapon, an impact is a separate event with no weapon on it, and pairing the two
would mean matching on position and hoping.

The mark is a second texture and a second mesh rather than a tint, because the
two are opposite shapes. A chip is a bright fractured rim around a dark hole: a
bullet REMOVES material and the fresh edge catches light. A burn is a black core
that eats light with a thin ember ring — which the chip's material could not
draw at all, since it is multiplied by `IMPACT_LUMINANCE`.

Everything else about a burn is a multiplier on a number the bullet impact
already has, per CLAUDE.md's rule that material changes an impact's proportions
and never its palette: a smaller arrival flash (a beam arrives continuously, it
does not crack), more embers thrown slower, smoke instead of dust, a bigger
mark, and two arcs.

### 27.6 `?hud=0` took the console away, again

§25.3 records the dev panel being deleted for two sins, one of which was that
`?hud=0` removed its controls, so "the tool and the subject could never be on
screen together". The console that replaced it was mounted behind the same
`SHOW_HUD` flag and inherited the bug exactly.

It is worse in the console's case, because `?hud=0` is the mode a frame is
MEASURED in. `tools/measure-frame.mjs` drives the console to teleport between
six stations; with no console on the page, six `tp` commands went to the
document and were discarded. The tool captured six copies of the spawn view and
reported six numbers, and none of the six was of the station it was labelled
with. Nothing errored, because a keystroke that lands nowhere raises nothing.

Two fixes, and both were needed:

- The console is mounted whenever dev is on. What `?hud=0` takes away is the
  one-line HINT, which is the only thing it draws while closed.
- The driver waits for the input to exist rather than sleeping at it. The
  console focuses its field in a `requestAnimationFrame`, and the measurement
  browser runs on SwiftShader at single-digit frame rates, so one frame is over
  100 ms and the tool's fixed 120 ms wait was a coin toss.

The lesson is the one §25.3 already drew and did not generalise far enough: **a
dev tool must not be gated on the flag that turns off the thing it measures.**

---

## 28. Throwables: four kinds, one fuse, and a mesh that would not draw

Grenades were M5 content and arrived early, like the weapons did. The bet is
the same one §8 made and §24 tested: a new piece of content is a JSON file, and
a genuinely new BEHAVIOUR costs one enum value and one branch. Four kinds
shipped at once precisely so the bet was tested by more than one example.

### 28.1 What the four kinds actually cost

`ThrowableKind` has four values and `Throwables.stepOne` has four cases, and
that is the whole of the code that differs between them:

- **Explosive** is the base case. The fuse runs out, `detonate` applies the
  blast. No branch of its own at all — it is the `default`.
- **Swarm** overrides what detonating MEANS: it fans out into children and
  never explodes itself. The children reuse the same `Flight` record, the same
  integrator and the same blast spec as their parent, and are separated only by
  a `seeker` flag that turns on steering.
- **LaserMine** has no fuse. It replaces "when does this go off" with a query —
  is anybody standing in the beam — and everything else about it is shared.
- **Smoke** does no damage at all. Its `detonate` broadcasts a radius and
  returns; the cloud is a client-side effect keyed on that one message, because
  smoke in this game blocks SIGHT, and sight is drawn rather than simulated.

The flight, the bouncing, the arming window, the replication, the line-of-sight
check, the damage falloff and the impulse into props are common to all four. A
fifth — a flashbang, a beacon, a breach charge — is a config file and a case.

Two things are worth stating as rules rather than as observations:

- **A blast's damage takes a DISTANCE, not two points.** `explosionDamage` is
  deliberately unable to do the raycast itself, so a caller cannot forget it.
  Blast through walls is the most infuriating thing an explosive can do and it
  is invisible in a damage log — `throwables.test.ts` has a target inside the
  radius and behind a wall for exactly that reason.
- **Falloff is SQUARED, not linear.** Linear spends most of the radius doing
  meaningful damage, which makes the edge feel arbitrary; squared concentrates
  the punishment and makes backing off work, which is the decision a grenade is
  supposed to force.

### 28.2 Nobody predicts a grenade

The whole system runs on the authority. `sim/collision.ts` makes the argument
for crates and it is the same argument: a thrown device stops being a function
of the local command stream the tick it leaves the hand. The honest cost is one
round trip between the button and the object appearing, and the honest
mitigation is that the throw ANIMATION is local while the object is not.

The belt — which slot is selected, how many of each remain, the cook timer —
is therefore SERVER-OWNED and rides in the local block every tick. That is the
rule `SERVER_OWNED_STATE` already established: a player who throws while
standing still never diverges in position, so a count that only travelled with
a position correction would never arrive at all.

Two protocol changes paid for it. The command's button field widened from u16
to u32, because throwables took bits 14 and 15 and those were the last two
free; and the local block grew six bytes. Both are `PROTO_VERSION` 10.

### 28.3 A projectile bounces; the movement solver slides

`stepProjectile` is deliberately not `moveAndSlide`. The movement solver removes
the velocity component going into a surface and keeps the rest, which is exactly
right for a person walking into a wall and exactly wrong for a grenade hitting
one — a grenade that slid down walls would have no arc, and the arc is the skill.

The sweep is a RAY against boxes expanded by the body's radius, which reuses
`rayVsAabb` rather than growing a second definition of what a hit is, and is
exact for a sphere against an axis-aligned box. It also cannot tunnel: a test
throws a body at 400 m/s at a 1 m wall, which is 13 m of travel in one tick.

The contact normal it records is not bookkeeping — it is where a mine's beam
points. A device that comes to rest writes an orientation aligning its local +Y
to that normal, which is already-replicated data, so the client learns which way
the tripwire shines without a byte being added.

### 28.4 A barrel is a crate that explodes

Explosive barrels are the same body as a crate — same cube, same mass, so
Rapier and the movement solver cannot tell them apart — with a `PropKind` and
some health. `configId` on a prop was a reserved zero until now and carries the
kind.

Chain reactions are not a feature. `applyBlast` damages props, a barrel at zero
health is a blast, and the recursion terminates because a dead barrel is skipped.
That falls out of `ExplosionSpec` being a shared type rather than a field on
`ThrowableConfig`: the code that decides who a blast hurts cannot tell whether
it came from something somebody threw.

### 28.5 Three meshes that would not rasterise — SOLVED in §29.1

**The record below is what was known at the time and it was wrong about the
scope.** The cause was `Matrix4.lookAt`'s argument order, the meshes were never
the problem, and it had been eating the muzzle flash since M1. §29.1 has it.
Kept as written because the shape of the investigation is the lesson: every
piece of state was verified correct, in a real browser, and every one of those
checks passed — because the bug was in a value none of them looked at.

<details>
<summary>What was believed at the time</summary>


This is a defect, it is in the tree, and it is written down here rather than
quietly left out.

The explosion's shockwave ring, the wind-up's intake ring and the smoke cloud's
own billboards were each an `InstancedMesh` added to `Combat.tsx` in one pass.
None of the three ever drew a pixel. What was verified, in a real browser, on
frames where the effect was live:

- the mesh is in the scene graph, `visible`, with `frustumCulled` off;
- `layers.mask` is 1, and the base pass renders layer 0;
- `count` is the full capacity and `instanceMatrix.needsUpdate` is set;
- the written matrices are valid, orthogonal, correctly scaled, and project to
  the middle of the frame — checked by hand against the camera;
- `instanceAlpha` exists on the geometry and the live entries are non-zero;
- forcing the material opaque, white, additive, and depth-test-off changes
  nothing.

Meshes added to the same component ONE PASS EARLIER — the scorch decals, the
arcs, the emitter orb — all draw correctly. That is the shape of the clue and it
has not been run down. `enableInstanceAlpha`'s `customProgramCacheKey` returns a
constant for every patched material, which is the most suspicious thing in the
neighbourhood, but no experiment has yet implicated it.

What shipped instead: the smoke cloud is emitted into the DUST pool, which has
drawn every impact since M2. That is a better design regardless — smoke IS dust
that lasts, it wants the same billboard, the same texture and the same growth
curve, and it costs no extra draw call. The two rings are simply gone;
`makeRingTexture` is kept because the texture is right and a shockwave is the
only part of an explosion that says how big it was.

**The smoke cloud is still not visible on screen**, and the same investigation
above says the dust pool did not draw it either. Whatever this is, it is one
bug and it is upstream of all of it.

</details>

The last paragraph was the only fully correct sentence in the section: it was
one bug, and it was upstream of all of it.

### 28.6 What this left open

- Audio, which was already blocking and now has four more events wanting it —
  a bounce, a fuse, a detonation and a mine arming.
- Smoke does not yet block AI perception. It blocks a player's SIGHT because it
  is drawn; a drone looks straight through it, which is a real gameplay hole
  the moment M3's patrols matter.
- No throw arc preview. `stepProjectile` is in `shared/` partly so one can be
  drawn from the same curve the grenade will actually take, and drawing it from
  anything else would be a lie.
- Barrels are every fourth crate rather than map-authored placement, which is
  right for proving the chain and wrong for a real map.

---

## 29. The throwables polish pass, and the billboard that faced backwards

Five complaints from a play session — "they don't fly far", "the effects are
weak", "the seekers don't form a dome and the tracing looks boring", "the laser
mine doesn't stick to walls and uses the death laser from the weapon instead of
its own thin red one", "the smoke doesn't spawn smoke". Four of the five were
throwable problems. The fifth was not a throwable problem at all, and finding
that out is most of this section.

### 29.1 Every full billboard in the game faced away from the camera

`§28.5` recorded three meshes that would not rasterise, with every piece of
state verified correct in a real browser and no explanation. The explanation is
one line, it was present since M1, and it was never about those meshes.

Seven call sites in `useCombatFrame.ts` built a camera-facing quad like this:

```ts
quaternion.setFromRotationMatrix(matrix.lookAt(position, cameraPos, up));
```

`Matrix4.lookAt(eye, target, up)` builds its +z as `eye − target`. With the
PARTICLE as the eye that is `position − cameraPos`, which points **away** from
the viewer. A `planeGeometry`'s front face is +z, so every one of those quads
presented its back face and `FrontSide` culling deleted it before rasterisation.

The trap is that `Object3D.lookAt` — the thing everyone reaches for, and the
thing this was written from memory of — passes its arguments the OTHER WAY
ROUND internally (`_m1.lookAt(_target, _position, up)`). Same method name, same
three vectors, opposite convention, and no error either way.

What was invisible, for two milestones: the muzzle flash, the impact burst, the
impact dust, the beam's contact orb, the beam's emitter flare, the charge orb
and the arcs. The frame check has been reporting `firing 0` at 0.55% accent
since the fix and reported essentially nothing before it, which is the muzzle
flash arriving.

Two things are worth extracting from how long this survived:

- **Every check that was run passed, because none of them looked at the
  rotation.** Mesh in the graph, `visible`, not frustum-culled, `count` right,
  matrices "valid, orthogonal, correctly scaled, and project to the middle of
  the frame" — all true. An orthogonal matrix that is rotated 180° about the
  wrong axis is still orthogonal, still correctly scaled, and still in the right
  place. The one question nobody asked was which way it FACED.
- **It hid behind the things that did work.** The beams use
  `cylindricalBillboard`, which is a different function and is correct; the
  decals use `Matrix4.makeBasis`. So the frame always had *something* on it when
  a weapon fired, and "the muzzle flash is a bit weak" is not a bug report
  anyone files.

`faceCamera` now lives beside `cylindricalBillboard` in `render/billboard.ts`,
for the reason that file already existed: the other billboard was wrong in
exactly this shape of way, and a test of one dot product would have caught
either. `billboard.test.ts` asserts the front face points **at** the camera —
not merely on the correct side — across five camera positions including both
+y poles.

### 29.2 A thrown body is not a jumping player

Every throwable carried `body.gravity: 22`. That is `MOVE.gravity`, tuned so a
jump peaks at the right height and feels right coming down, and it has nothing
to do with a grenade. With `dragPerSec: 0.2` on top, a level throw travelled
about eight metres — a lob, not a throw, and no amount of arm animation fixes a
number.

Gravity is 15 now, drag is 0.05, and the speeds went up. A level frag throw
covers 28 m measured in a browser and 18–45 m asserted in a test. The test is a
band rather than a value, because the exact distance is a feel decision and the
test's job is to stop the next silent regression; there is also a test that
simply reads the configs and fails any throwable whose gravity is above 18,
which names the regression rather than its symptom.

### 29.3 `sticky` — and why `restitution: 0` was not already it

The mine had `restitution: 0, friction: 0.1`, which cancels the velocity the
body has **at the moment of contact**. Gravity is then applied at the top of the
next step, so a mine against a wall immediately starts falling down it, and
`restSpeed` only catches it once it has slid. Where a mine IS is the trap, so
this is not a cosmetic difference: a mine that slid to the floor put its wire
straight up out of the corner instead of across the doorway.

`ProjectileMaterial.sticky` ends the flight on first contact, before the
reflection, and fixes the contact normal — which is what `alignYTo` turns into
the wire's direction. One flag, one branch, one config field.

### 29.4 The client rotated by the conjugate

Found by the test written for §29.3. `updateMineBeams` derived the wire's
direction by rotating +Y by the mine's replicated orientation, using

```ts
const dx = 2 * (ox * oy + ow * oz);   // should be 2(xy − wz)
const dz = 2 * (oy * oz - ow * ox);   // should be 2(yz + wx)
```

which is the second column of the **transpose** — the conjugate rotation. On a
floor mine the quaternion is the identity and the two agree exactly, so it was
correct in every case anybody had looked at, and mirrored on every wall and
ceiling. "The mine doesn't stick to walls" was partly this: it stuck, and then
pointed the one thing that proves it into the masonry.

### 29.5 The dome

Seekers fanned out on a jittered cone and then fell. Six grenades scattered on
the floor is not area denial — there is nothing to walk around, because there is
nothing to see.

Each seeker now gets a **station**: a point on a hemisphere of `domeRadiusM`
around the burst, placed by a golden-angle spiral so seven of them spread over
the shell instead of forming a ring. The launch velocity points at the station,
so the fan and the dome are one motion. `steerTowards` was already the
mechanism and the approach speed is proportional to the remaining distance, so
a seeker settles rather than orbiting and there is no "arrived" state to be in.
Gravity is cancelled while stationing, exactly as it already was while chasing.

It gives up. `stationPatienceTicks` of no improvement in closest approach and
the seeker adopts wherever it is — CLAUDE.md's rule about bounding an attempt on
progress rather than on arrival, and necessary here because a dome thrown at a
corner puts half its stations inside the wall. A test with a 1.5 m ceiling
asserts every seeker has stopped moving rather than grinding upward.

### 29.6 The tracing, and what a 15 cm object looks like at 20 m

A seeker is a 15 cm sphere at 9 m/s against a 320×180 internal target: one
pixel, sometimes two. Seven of them holding a dome is seven pixels of the most
interesting thing on screen, which is the same discovery §27.3 made about a
0.38 m beam.

`Effects.seekerTrail` is a per-seeker pair of clocks — motor sparks into the
debris pool, exhaust into the dust pool — fed from the replicated position once
a frame, with the velocity derived from the previous frame rather than
replicated. Both are clocks with the remainder carried, never per-frame
probabilities. Per-seeker state is a `Map` keyed on entity id rather than a
pool, because recycling the oldest slot would hand a seeker somebody else's
previous position and spray a frame of exhaust across the room; it is swept
every frame against a stamp, the same way anything else that tracks named
entities has to be.

The result draws the dome in the air, which is the point. The first tuning was
too dense — it closed into a solid bowl, and blocking sight is the VL-9's job —
so the exhaust is six puffs a second at 13 cm rather than nine at 22.

### 29.7 The tripwire is not the ARC-90

`Beam` is the right machine for a standing line refreshed every frame, and the
mine reused it. The reuse went one step too far and took the ARC-90's
*appearance* with it: a 1.35 m amber column out of a 16 cm canister, in the
accent of the weapon that kills six people through a wall.

`BEAM_STYLE` forks the look at one field. The tripwire is one thin quad, a lamp
on the mine and a dot where it lands — two meshes against the discharge's four,
because the whole point of it is that it is one line. Arcs are gated on
`Discharge`, or a mine sat there throwing 68 filaments a second forever.

The hue is `ACCENT.bloodFresh`, which is **not** a sixth colour — it is entry 2
on art-direction §4's list of five — but it is a reuse worth stating: "danger"
and "someone is bleeding" are now the same stop. Both are the same warning and
the contexts never overlap, so it is defensible, but it is an art-direction call
and it should be made by the art director rather than inherited from a render
decision. The alternatives were a red of its own (the sixth colour the budget
forbids) or the team hues, which is where §4 actually files gear accents and
which is not red.

It is drawn ADDITIVE, and that is what makes it work at all. §4 measures
`bloodFresh` at 1.13:1 against mid-grey — as a surface it is nearly invisible —
but a tripwire is not a surface. It adds its own luminance to a dark room, so
the contrast ratio that governs blood on a wall does not apply to it.

**Width is a resolution number, and it was measured.** Counting the wire's own
pixels in a captured frame at the range station: 3.5 cm gave 64, 9 cm gave 64,
15 cm gave 2192, 24 cm gave 2432. That is not a curve, it is a cliff — below
about 12 cm the wire is sub-pixel for its whole length and renders as nothing,
with the emitter lamp the only tell that a mine is there. 18 cm is above it with
margin. §27.3 found the same cliff on the ARC-90 and drew the same conclusion:
narrower is not subtler, it is absent.

### 29.8 A grace period spent in render seconds

Found while chasing the tripwire. `beamHoldSeconds` is 0.12 — "three ticks
without a sample" — and it was decremented by the render `dt`. On any machine
below about 25 fps a whole grace period elapses inside one frame, so every beam
in the game switches off between refreshes. The tripwire made it obvious because
it is refreshed from local state every single frame and still strobed; the
ARC-90 has exactly the same bug and hides it behind a high frame rate.

Same family as the decay rules CLAUDE.md already lists: a duration consumed at
frame rate is a feature that quietly stops existing when the machine is having a
bad time. The decrement is clamped to half the grace, so a beam always survives
at least two frames whatever the frame rate; what actually ENDS a beam is the
explicit `endBeam` on the tick its amp runs dry, which was always there.

### 29.9 The blast

Everything an explosion throws still comes out of the pools a rifle round
already uses — that part of §28 was right and is unchanged. What changed is the
population:

- The fireball is **two** quads, a wide soft one and a small hard core that dies
  first, for the reason the muzzle flash is a three-stop ramp. One value reads
  as a lamp switching on.
- Debris is two populations out of one pool — slow heavy shrapnel and fast light
  sparks. One population reads as gravel however many of it there are.
- The smoke column is a STACK of puffs up the vertical, each higher, wider,
  slower and later than the one below, scattered off the axis so it has a width.
  One puff at the centre is a disc.
- The shockwave front is back, on the base layer. It is the only part that says
  how BIG the thing was. Luminance rather than accent, and that is a budget
  decision as much as an art one: it reaches the blast's real radius, and a
  6.5 m annulus filling the near field on the accent layer would spend the whole
  3% on one grenade. A pressure front is not fire. `makeRingTexture` was built
  out of the muzzle ramp and is built out of `RAMP` stops now.
- `blastFrontSpeed` is 24 m/s rather than 34, so a frag's front takes 0.27 s to
  arrive instead of 0.19 — eleven frames at 60 fps reads as a flash, not a wave.

`MAX_DEBRIS` is sized off the explosion now (320) rather than off the rifle
round, because the biggest blast in the game throws 188 pieces and a barrel
chaining into a second barrel should not eat the rounds being fired at it.

### 29.10 What this left open

- The blast's smoke column and the seeker exhaust both draw from `MAX_DUST`,
  which is 220. Two smoke grenades plus a barrel chain plus a swarm would
  contend. Nothing has been measured under that load.
- The whole of §28.6 still stands, minus the shockwave ring.
- The tripwire's hue is a reuse of the blood stop and wants an art-direction
  decision — see §29.7.
- Nothing here is signed off by eye. Every number is a `leva` value, the
  measured ones say what they were measured against, and the rest are still a
  live slider waiting for a person to sit with them.

---

## 30. Per-device visuals, and a cloud you cannot see through

Three more from the same play session. One was a defect with a cause already
fixed, one was a number, and one was a real gap.

### 30.1 "The laser doesn't activate when placed on a wall"

Already fixed by §29.4, and worth recording because the symptom and the cause
sound unrelated. The mine stuck to the wall fine and armed fine; the CLIENT
derived the wire's direction by the conjugate rotation, so on a wall it pointed
the wire INTO the masonry. `raycastWorld` then returned about 8 cm — the body's
own standoff — and an 8 cm stub of wire is nothing at all. On a floor the
quaternion is the identity, the conjugate is the same rotation, and the wire
was correct, which is why it had never come up.

Verified afterwards in a real browser at the dev room's spray station: a mine
thrown at the wall 20 m away sticks at 2.27 m up, arms, and puts a 12 m wire
straight out into the room. Two server tests pin the halves that can be pinned
— that `Armed` is set on a wall, and that the resting body sits more than its
own radius clear of the face so a ray along the normal escapes at all.

### 30.2 A cloud you can see through is not smoke

The smoke cloud was drawn out of the dust pool, which was the right call for the
geometry and the wrong one for the ALPHA. Impact dust fades on `life²` — a
quarter opacity at the halfway point — because a wall chip that hung around
opaque would be a wall chip you could hide behind. A smoke grenade's entire
function is that you can hide behind it.

`Dust.smoke` is one boolean and it forks two things:

- **The curve.** Smoke holds at `smokePuffOpacity` and fades over the last
  `smokeFadeFrac` of each puff's life.
- **The mesh.** Impact dust is near-`bone`; at a smoke screen's opacity that
  same colour is a glowing white cloud — fog lit from inside, and the brightest
  thing in a frame whose palette is crushed at the dark end. Smoke is `ash`.
  One pool, one loop, two `InstancedMesh`es, exactly as `Debris.blood` already
  works.

Density is a trade and it is flagged rather than settled. 40 Hz put ~150 puffs
in a 220 pool and left one grenade owning it; 26 Hz with wider puffs freed the
pool and read visibly thinner, because a wider puff of the same soft falloff
covers more area at lower density. It sits at 32 Hz. Every one of these is a
large alpha-blended billboard, so this is the one effect in the game where
OVERDRAW is the cost that matters rather than instance count, and it has only
been judged under a software rasteriser. Check the perf HUD before raising it.

### 30.3 The canister outlives its own cloud

A smoke grenade used to vanish at the instant its cloud appeared. A cloud with
no source in it is weather: there is no edge to locate, nothing to shoot at, and
no way to judge how old it is.

`THROWABLE_STATE.Spent` — one bit in a byte that was already replicated. On its
fuse the canister broadcasts the cloud, clears its fuse, sets the bit and takes
an expiry of `smoke.lifeTicks`; the client sees the bit and runs `ventTrail`,
which is the seeker's per-entity clock table again feeding puffs straight up out
of the can. Nothing else uses `Spent`, and nothing else should: a frag IS its
explosion.

### 30.4 Four devices, four bodies, four ways of moving

One box for all four was defensible while the behaviour was the content and the
mesh was a placeholder. It stopped being defensible the moment a player carried
all four, because a frag, a swarm canister, a mine and a smoke pot do completely
different things to the next ten seconds and telling them apart on a dark floor
was reading a lump.

The palette will not spend a hue on a grenade — art-direction §4 reserves colour
for five things and this is none of them — so the separation has to be
SILHOUETTE:

| | body | how it moves |
|---|---|---|
| M-4 SPLIT | faceted ball | tumbles end over end in flight, lies still when it lands |
| HK-2 SWARM | hex canister, wider than tall | same, and it looks like a container for seven other things |
| TW-1 PICKET | flat puck | uses its REPLICATED orientation; spins about its own normal while arming and stops dead when it goes live |
| VL-9 CURTAIN | tall thin can | tumbles, then lies venting for the life of its cloud |

The mine's geometry does real work: a `cylinderGeometry`'s axis is +Y and
`alignYTo` puts the body's +Y on the surface normal, so a puck lies flat on a
floor, a wall or a ceiling with no extra rotation anywhere. Its arming SPIN is
the arming window made visible — the window an alert player has to shoot it in,
which was previously a 15% scale change nobody could see.

Four instanced draws plus one shared lamp, against a budget of 200.

**The lamp, and what its blink is worth.** It blinks faster as the fuse runs
down, on `RemoteRenderState.spawnedAtMs` — the first frame THIS CLIENT had a
sample for the entity. That is deliberately not called spawn time and it is
deliberately not replicated: a per-entity countdown would be a byte per device
per tick for something a player reads as "soon" rather than as a number. The
honest caveat is that a COOKED frag arrives with a shortened fuse and this
cannot know, so its light blinks slower than the truth — which is at least the
safe direction to be wrong in.

### 30.5 A seeker that has decided about you

`Throwable.targetEid` is server-only and should stay that way: WHO a seeker is
chasing is nobody else's business, and the position already shows it. WHETHER it
is chasing is the one question the person being chased has to be able to answer,
and a seeker holding the dome and a seeker committed to you are the same 15 cm
sphere.

`THROWABLE_STATE.Hunting` is one more bit in the same already-replicated byte.
It scales the whole trail by `seekerHuntBurn` — rate, speed and size together,
so the difference reads at a glance instead of needing to be looked for — and
spins and enlarges the body, which is the part that still reads when the trail
is behind cover. It CLEARS when the target leaves the acquire radius; a bit that
latched on forever would be an alarm rather than a tell, and there is a test for
exactly that.

### 30.6 What this left open

- Smoke still does not block AI perception (§28.6), and it is now much more
  obviously wrong: the cloud is opaque to a player and a drone looks straight
  through it.
- The smoke cloud's puff density has not been measured on real hardware. See
  §30.2.
- The frag and swarm bodies are primitives chosen for silhouette, not models.
  They are legible, which is the bar for a greybox; they are not art.
- The lamp's blink is approximate for a cooked frag — §30.4.

---

## 31. M3 — the raid, and the three floors nobody could reach

M3 is the brief's loop made real: insert at a staggered edge spawn, twelve
minutes, three doors known at the start and a fourth at T-4:00, vaults with
data cores in them, corporate security in the corridors, and one life. Die and
your kit stays where you fell until the raid ends; get out and you keep what you
were carrying.

Everything is session-local, as the brief scopes it. There is no database, no
stash and no meta service — a raid ends, a result is shown, and twenty seconds
later everybody is re-inserted into a fresh one.

### 31.1 The map came with three prerequisites

The headline is SPIRE: ninety-six metres by sixty-four, four levels, one atrium
open the whole way up, 188 axis-aligned boxes and two draw calls. It is a
greybox and it is meant to be. What was not expected is that none of it could be
built until three things underneath it were fixed.

**The solver had no step-up.** Nothing had noticed for three milestones, and the
reason is worth writing down: a shooting range is one storey tall, and the
greybox's "steps" are 0.8 m boxes, which is just under a jump. On a map whose
headline feature is four floors that stops being viable immediately — sliding
removes the entire velocity component going into a surface, and a twelve
centimetre kerb has the same normal a wall does, so fifteen metres of climb is
nineteen jumps.

`moveAndSlide` now runs the solver twice when a step is blocked and keeps
whichever went further along the floor plane: slide normally, then sweep up by
`stepHeight`, slide again from there with the vertical velocity removed, then
sweep back down. Three properties make that shape worth the extra sweeps rather
than a special case inside the slide loop. It cannot climb anything the raised
hull would not fit through, because step two is the same collision code and not
a relaxation of it. It costs one comparison when nothing is in the way. And a
step that would end in mid-air is REJECTED at step three, so walking off a ledge
is still walking off a ledge rather than a hop over it.

**`sweepBox` did not report a flush contact.** It compared entry times with `>`,
so a hull resting EXACTLY on a face entered at t = 0, tied, and came back as no
hit at all — after which the caller moved into the surface and depenetration
shoved it out again on the next tick, forever. That was invisible for three
milestones because the outcome of the oscillation is "you stand still against
the wall", which is what walking into a wall looks like anyway.

It stops being invisible the moment there are stairs. The slide loop parks a
blocked player flush against the thing it stopped them at — that is what being
blocked means — so a flush hull is the state every walk into a step arrives in,
and a flush hull produced no CONTACT, so the step-up above was never offered the
one case it exists for. `>=` reports the tie as the real hit it is. A hull
genuinely inside a box still reports nothing, because every axis's entry time is
negative there, so depenetration keeps its job.

One existing test moved by a tick: a player now leaves a ledge as soon as their
hull genuinely clears it rather than one tick later. The coyote-time test walked
a fixed six steps and had been landing exactly inside the window; it walks until
airborne now, which is what it was always trying to say.

**`StaticAabbWorld` was brute force.** M0's comment said it would become a grid
"when the map grows", and twenty boxes became a hundred and eighty. The grid
buckets INDICES rather than boxes and merges the touched cells' lists in
ascending order, with a stamp array rejecting duplicates — so `query` returns
exactly what brute force returned, in exactly that order. That is not tidiness:
the order decides which surface wins a tie, and a tie resolved differently on
the two sides is a desync. Boxes too large to bucket (the floor) go in a
spanning list tested on every query, which is what they cost before.

### 31.2 The reachability test found six floors nobody could reach

Every geometric test in `maps.test.ts` before M3 checked a POINT: this spawn is
clear, that target is above the floor, that pickup is not inside a wall. All of
them passed on the first draft of SPIRE, in which the upper three levels were
perfectly well formed and completely cut off.

Three separate mistakes, each invisible to a point check:

1. **A missing spread operator.** `push(slabWithHole(...))` pushed an ARRAY into
   the box list instead of four boxes. The entire service block had no floors at
   levels 1 and 2. TypeScript would have caught it — `push` is `(...b: Aabb[])`
   — and did not, because the same call site was correct three lines below and
   the type error was reported against a file nobody re-ran `tsc` on until later.
2. **A flight pointing the wrong way.** The roof staircase climbed AWAY from the
   well, which put its bottom step in mid-air over a ten-metre drop. A flight
   starts on a floor, and at L2 the floor is everywhere the well is not.
3. **A roof hatch sized by the treads.** The obvious rule — cut a hole over
   every tread whose top is above the slab's underside — is wrong by two treads,
   because the step-up's first move is to LIFT the hull and the lift is what
   hits the ceiling. A player standing 1.9 m below a slab with a 1.8 m hull
   cannot climb. Chasing that two treads at a time got it wrong twice; the
   answer is to open the roof over the whole flight, which is what a stairwell
   is anyway.

So `maps.test.ts` now walks. It floods outward from the spawns using the real
`moveAndSlide` with the same step height prediction runs, and asserts that the
reachable set contains every extraction zone, every vault, every pickup and
every dev station. It is slower than the rest of the file put together and it is
the only test in it that would have failed on any of the three faults above.

`flightTo` exists for the same reason: it places a flight by where it ARRIVES
rather than where it starts, so the call site names the landing edge and the
`steps × run` subtraction happens once, in one place, correctly.

### 31.3 What is map data and what is replicated

The rule from `MapWeaponRack` decides all of it: a thing is map data when both
sides already have everything they need the moment `S_WELCOME` names the map,
and replicated when it can CHANGE in a way two clients could disagree about.

| | where it lives | why |
|---|---|---|
| Extraction zones | map data | Where they are never changes. Which are OPEN is one byte at 1 Hz. |
| Vaults | replicated entities | They can be emptied, and two clients must not disagree about whether one still holds anything. |
| Bodies | replicated entities | Same, plus they appear mid-raid. |
| Patrol routes | map data | Enemies are placed by the level; a rectangle of random points is what you use when nobody has decided. |
| The raid clock | derived | A pure function of a tick and the start tick, sent as state rather than derived on the client — see below. |

The raid SEED is deliberately not sent. "Predict the rule, not the result" is
the right instinct and it does not apply here: the client gains nothing from
deriving which door opens at T-4:00, because the answer changes once, twelve
minutes apart, and arrives in a 1 Hz message that is already being sent. The
seed it would need is also the one M4 derives loot from, and handing that out is
how a client knows what is in a vault before it opens one.

### 31.4 Channels, and the one rule that matters about them

Extracting, cracking a vault and stripping a body are one mechanism with three
durations. All three are SERVER-OWNED and none is predicted, because not one of
them is a function of the local command stream: extraction depends on a zone
being open, cracking on a vault still holding something, looting on a body still
being there. The client draws the bar from the local block; authority decides
whether it fills.

**A channel advances once per TICK, not once per command.** The rack edge and
the throw edge live inside the command loop because both are edges on a command,
and a client draining a backlog of three has three chances to have pressed the
button. A channel is the opposite: it is a duration, and running it in the loop
would let a client that hitched and sent four commands at once extract in six
seconds instead of eight. Same family as `beamHoldSeconds` being spent in render
seconds (§29.8) — a duration consumed at anything other than its own rate stops
being the duration it says it is.

**Taking damage does not interrupt an extraction.** The brief says extraction
must be "uninterrupted", and the obvious reading — any hit resets it — makes a
single drone plink a permanent denial of a door, which turns the fourth zone
from a decision into a lottery. What extraction already costs is the right cost:
eight seconds standing still, in one of four places everybody knows, with
`STATE.Extracting` replicated to every client. Leaving interrupts. Dying
interrupts. **This is a design call and it is the one in M3 most worth
arguing with.**

**Interaction has one resolver.** By M3 there are three things `F` can be
pressed at, and the obvious implementation is three range checks on the client
to draw a prompt and three more on the server to honour the key — six
definitions of "close enough" for three things. Worse, three separate checks
cannot answer the question that actually matters, which is not "am I near a
vault" but "what would F do RIGHT NOW", and both sides have to agree. So
`interactionAt` returns at most one answer and nearest wins.

### 31.5 An extracted player is a flag, not a removal

The obvious implementation of "they left" is to destroy the entity and zero the
connection's `eid`. That cannot be done: an eid of zero already means
"unassigned" in half a dozen places, and recycling it for "left successfully"
would have a live connection treated as a joining one.

So extraction sets `ClientConn.extracted`, the room skips those clients in the
handful of loops that iterate players (blast targets, drone targets, hitbox
history), and the snapshot builder drops them from `currentStates` — which
removes them from every other client's view through the ordinary removal path
that already existed. They are out of the world without being out of the
process, which is what they need to be, because they are still connected
watching the result.

### 31.6 A guard is a route of one node plus a leash

M1's drones flew to random points inside a rectangle, which is right for a
shooting range and wrong for a raid in two ways. The rectangle is not the room,
so a random point is inside a wall often enough that the give-up rule became
load-bearing; and a patrol nobody authored cannot be designed against, when
which corridors are dangerous IS the level design.

Routes are map data now, and the waypoints are THREE-dimensional. M1's `{x, z}`
plus "hold a fixed height above whatever is underneath" is exactly right in a
room with one floor and useless in a map with four: a route crossing the bridge
would fly to the right coordinates on the atrium floor nine metres below it. A
drone in pursuit climbs to its target for the same reason — without it, a player
who walks up one flight of stairs is permanently safe.

A route of ONE node is a guard post, and that is not a special case: a drone
that has arrived at its only waypoint holds station on it. What makes a guard a
guard is `leashMetres`, which lives on the ROUTE rather than in the enemy
config — what a drone IS belongs in `config/enemies/`, and how far it may follow
you is a level-design decision that belongs next to the vault.

`vault_guard` is a JSON file and nothing else, which is §8's promise holding for
the second time. The only code the second enemy type cost was a table mapping
entity id to config, which existed because `M1_DRONE` had been read directly
wherever a drone's health, hitbox or damage was needed — correct for exactly as
long as there is one of them, and the same coincidence §24 found between
`M1_WEAPON.hitbox` and `HUMANOID_STD`.

### 31.7 What the HUD spends its boldness on

The brief is unusually specific: "Ammo and the raid timer are the loudest things
on screen", and "**Spend your boldness on the extraction timer** — the 8-second
channel is the most tense moment in the game and the UI should make it feel that
way."

So there are two loud things and nothing competes with them. The clock is top
centre at a size nothing else approaches; it changes WEIGHT under a minute and
pulses on the second under thirty. The channel is centre screen under the
crosshair at a quarter of the frame's width, deliberately in the way, and it
counts DOWN in seconds rather than filling a percentage — "three seconds" is a
decision about whether to hold and "71%" is trivia.

Neither uses colour. `ACCENT.coreGreen` appears exactly once in the whole
renderer, on the vault glow, on `ACCENT_LAYER`, and it is legal because
art-direction's fifth place is data cores and those are data cores. Extraction
pads get luminance and MOTION instead: a closed pad is a scuff, an open one is a
lit ring, one somebody is channelling on pulses on the channel's own clock. A
door is not one of the five, and "but it is important" is the argument that
turns five colours into seven.

### 31.8 Two things only a browser could tell us

**Teleporting between two extraction pads kept the first one's progress.** A
zone has no entity, so `channelTargetEid` is 0 for every extraction, and the
channel's identity check could not tell two of them apart — five seconds of DOCK
finished as five seconds of ROOF and the HUD said DOCK the whole way. The zone
id is part of the identity now. Only reachable by dev teleport on this map,
because SPIRE's pads do not overlap, and there is now a test asserting they
never will.

**`tp <station>` moved you and never turned you.** Every station in every map
carries a yaw whose entire job is "stand here and look at THAT", and not one of
them had done anything since the console was built. `Room.teleportClient` sets
`Rotation.yaw` server-side and it survives exactly one tick: a command carries
ABSOLUTE angles — the M1 deviation — so the client's own aim arrives on the next
tick and authority adopts it, as designed.

That is not a bug in the deviation, it is the deviation being right, and it puts
the fix on the client: the console already resolved the station by name out of
map data both sides hold, so it knows the yaw without anything new going on the
wire, and `GameClient.setAim` applies it next to the `sendDev`. A
position-discontinuity heuristic was tried first and could not work — by the
time a snapshot carries the teleport, the yaw in it is already the client's own.

The cost of not having noticed: eight screenshots of SPIRE taken from eight
stations were all at yaw 0, which is how a vault four metres in front of a
camera came to look missing, and how half an hour went into looking for a
rendering bug that was not there.

**`check:frame` had the dev room's stations hardcoded.** That is the rule about
nothing hardcoding which map it is on, in the tooling rather than the game. It
takes the map's own stations now — and it turns on god mode, because a raid map
SHOOTS BACK. Without it the tester died somewhere around the sixth station and
every later capture was of a corpse's camera, with no symptom except the firing
capture reporting that it had fired no rounds.

Measured on SPIRE at 1280×720: every station inside the colour budget, the vault
glow at 0.08% where it is closest, against a 3% target and a 5% hard fail.
Measured tick cost with 8 players all firing: median 0.195 ms, p99 1.3 ms,
against a 5 ms budget.

### 31.9 What M3 does not settle

- **Damage does not interrupt extraction.** §31.4. The one design call here most
  worth arguing with.
- **Weapons are not lootable.** A body yields cores, ammunition and packs.
  Taking a gun off one needs somewhere to put the gun you are holding, and that
  is an inventory screen rather than a keypress; M4 has the screen.
- **Area-of-interest culling is still not built.** §5.3 calls it "the only
  anti-wallhack a browser client gets" and scopes it to M3, and `inInterestSet`
  still returns true for everything. The budget holds without it, which is
  exactly why it did not get built, and that is not a good reason. SPIRE is the
  first map with sightlines worth culling.
- **Drones are still not solid to player movement** (§15, and M1's open
  deviation). Unchanged.
- **No fall damage.** A fourteen-metre drop off the roof is free, which makes
  every vertical commitment one-way in only one direction. That is deliberate
  for now — it makes disengaging always available — but it is a design decision
  nobody has signed off.
- **The result screen is a placeholder for a lobby.** M3 re-inserts everybody
  into a fresh raid after twenty seconds because there is nowhere else to send
  them. M4's meta service is where that goes.
- **Smoke still does not block AI perception** (§28.6, §30.6). Unchanged, and
  now there are guards worth blinding.

---

## 32. The first play session on SPIRE, and five things it found

M3 shipped playable and was then played, which is a different test. Six
complaints came back and they resolve into five faults. Two are graphics bugs
of the kind §21 and §29 have already made a habit of — nothing had ever
LOOKED at the thing. One is a gameplay bug that was invisible because the
feature it broke fails silently. One is a model that was never designed. One is
a number that was set for a milestone that has since ended.

None of them is a design disagreement, which is the encouraging part: the raid
loop itself was not what came back.

### 32.1 Accents rendered through walls, because the accent pass had no depth

**"Lasers and glows show through walls."**

They did, and the reason is structural rather than incidental. §21 established
that accents are a separate RENDER PASS composited after the grade — the grade
is a pure function of luminance, so anything inside it comes out grey, and a
muzzle flash has to arrive afterwards. The pass renders `ACCENT_LAYER` to its
own target and the composite adds it.

What that target did not have was **the world's depth**. It was created with
`depthBuffer: true` and therefore had a depth attachment, but that attachment
belonged to the accent pass alone and was cleared at the start of it. The base
pass had already drawn every wall in the map into a completely different
buffer. So the tracers, the beam, the mine's tripwire, the muzzle flash and the
vault cores were depth-tested against an empty world: they occluded each other
correctly and were occluded by nothing else. Measured with a vault core four
metres away and a wall in between: 240 lit pixels with line of sight, 64
through the wall, where the honest answer is zero.

The fix is to give the accent target its own `DepthTexture` and **copy the base
pass's depth into it** before rendering, with a WebGL2 `blitFramebuffer`:

```
gl.clear(true, true, false);      // colour and stencil; NOT depth
this.copyDepthInto(gl, this.accentRT);
camera.layers.set(ACCENT_LAYER);
gl.render(scene, camera);
```

Three things about that are worth writing down, because two attempts failed
before this one:

- **A `DepthTexture` cannot be shared between two render targets.** In three
  r180 `DepthTexture.renderTarget` is a single back-reference, so assigning one
  texture to both targets does not share it — the second assignment steals it,
  and probing `depthTexture.renderTarget === accentRT` returns `true` while the
  base pass silently writes somewhere else.
- **A shader pass that writes `gl_FragDepth` is not a substitute.** One was
  written; it ran thirty-two times a frame and drew literally nothing, with
  `colorWrite` forced on and a red output to prove it. Which leads to the
  third thing.
- **With `GL_DEPTH_TEST` disabled, depth WRITES are discarded too.** This is
  the part that is easy to get wrong from memory: `depthWrite: true,
  depthTest: false` writes no depth at all. A pass that means "overwrite the
  depth buffer unconditionally" needs `depthTest: true` with
  `depthFunc: AlwaysDepth`.

The blit is one call, needs no material, and costs nothing measurable. The
accent materials write no depth of their own, so the copied depth survives the
pass intact for anything downstream that wants it.

`Pipeline.depthCopyFailed` is a public flag rather than a throw: a driver
without a readable framebuffer handle should degrade to the old behaviour
rather than take the frame down, and the look HUD can say so.

### 32.2 Laser mines did nothing on walls, because a player was a POINT

**"Laser grenades don't seem to work on walls."**

They worked perfectly on floors and not at all on walls, and the whole of the
difference is that `mineTripped` measured the target as a single point at
centre of mass.

The mine's beam runs along the surface normal of whatever it stuck to. On a
floor that is straight up, so a 1.8 m player's entire height lies ALONG the
beam: `along` absorbs it, the perpendicular distance is the horizontal miss
distance, and walking over the mine trips it every time. The point model is
accidentally right, which is why it shipped.

On a wall the beam runs horizontally at whatever height it stuck at, so the
body's height is entirely PERPENDICULAR to the beam. A mine 1.5 m up a wall
measured 0.6 m to a standing player's chest against a 0.35 m wire and never
fired. The mine armed, the wire drew, the player walked through it, and nothing
happened — which is the worst failure mode a trap has, because it is
indistinguishable from the trap being badly placed.

It is a segment-to-segment test now: the beam against the target's vertical
axis, `BlastTarget.halfHeight` carrying the height. The general clamped form
(Ericson §5.1.9, including the second clamp of the first parameter that
everyone leaves out) is a dozen lines and is right at every mounting angle,
including the ceiling, which a fatter radius would not be.

Two tests guard it, at 1.5 m and at 0.35 m — deliberately one above and one
below a standing player's centre of mass, so a "fix" that merely moved the
sample point passes one and fails the other. Both fail against the old code.

**The general rule: a thin volume tested against a point is only correct in the
axis the point happens to lie on.** The floor case hid the wall case for a
whole milestone because it is the case anybody testing a mine tries first.

### 32.3 The drones looked bad because two of them were one lozenge

**"The bots are uninteresting and look bad."**

The model was a capsule and a small sphere. In a monochrome frame at forty
metres that is a lozenge: nothing about it says which way it is facing, that it
is a machine, or that it is doing anything.

It is four instanced meshes now — one draw call each, however many drones there
are:

| part | what it is for |
|---|---|
| hull | a flattened box. Hard edges and a long axis, so it has a front |
| booms | two crossed bars above it that SPIN. The quadrotor read, and the state channel visible at range |
| sensor head | forward-mounted sphere. This is the ×3 crit zone, drawn as its own object so aiming for it is a choice the player can see |
| lamp | an unlit plate on the head's face. Its BRIGHTNESS is the drone's state |

All four are luminance. art-direction §4 spends colour in five places and an
enemy is not one of them.

**The material was the actual bug, though.** The hull went in at
`metalness: 0.45` and rendered as a black slab — there is no environment map in
this scene (§11's SSR and planar reflections were both cut), so a metallic
surface has almost nothing to reflect and three lights are not enough to save
it. The drone was a silhouette-shaped hole with a lamp in it. At `0.1` it reads
as an object, the same way the `#9a968c` props next to it always have. This is
a small enough mistake to be worth stating as a rule: **in a scene with no IBL,
metalness is a way to make something invisible.**

The lamp is `DoubleSide` on purpose. §29.1 cost this project every full
billboard in the game to one swapped argument pair, and a 13 cm plate is not
worth a second chance to get a facing sign wrong — from behind, the head it is
mounted on occludes it anyway, which is the answer single-sidedness would have
given.

### 32.4 …and they were uninteresting because everything they knew was secret

The behaviour was not actually thin. §19 built a turn rate, an aim-tolerance
gate on the trigger, a wind-up before the first round, and destabilisation from
being hit, precisely so that an enemy would be readable.

**The client was told none of it.** A drone replicated `stateFlags = 0`, with a
comment saying "a drone has no crouch" — true, and beside the point. From the
outside a drone was a machine that either was not shooting you or was.

`DRONE_STATE` is four bits in that byte: `Alert`, `WindingUp`, `Firing`,
`Staggered`. It costs **nothing** on the wire — the byte was already in the
per-entity record and was always zero — and it is derived in `droneStateFlags`
from the state the flight step already keeps, rather than stored, so there is
one source of truth for "is it winding up" and it is the same value the trigger
reads. A second copy updated alongside would be a lamp that lies on exactly the
ticks it matters.

The client spends it on three channels, on purpose, because they read at
different ranges: the rotors are a silhouette change at forty metres, the lamp
is a point of light at any range at all, and the shudder only reads up close
where it matters that the round you just landed spoiled the shot. Nothing is a
step function — the lamp is approached through `feel/smoothing.ts` (a lamp that
snaps to full is a lamp you did not see change, which is the opposite of a
telegraph) and the rotors accumulate an angle from a rate, so a rate change
never jumps the blades.

It is not an ESP feed: it says what a machine two metres away is visibly doing,
and area-of-interest culling is what is meant to stop you learning it through a
wall — the same rule that already governs position, and still not built (§31.9).

**One behaviour change came with it.** The standoff strafe was a hardcoded
`+1`. One line, and it meant every drone in the game orbited clockwise at a
constant rate for the whole of its life — a target on a turntable, and a player
who notices leads every drone the same way forever. It is a sign drawn per
drone from `hash32(eid, seed)`, flipped on a jittered 50–100 tick timer so the
period is not countable, and flipped again on the round that STAGGERS it.

That last flip is once per stagger, not once per hit, and the difference
matters: at 620 RPM a per-hit flip is ten reversals a second, which averages to
standing still. Once per threshold crossing is once per burst that actually
connects, and it reads as the drone breaking the other way because you hit it.

### 32.5 The internal resolution, and why 480p is the one number we cannot have

**"Up the game resolution a bit, maybe 480p."**

`resolutionDivisor` was 4, which at 1280×720 is 320×180. It is 2 now — 640×360,
four times the pixels, and the resolution art-direction anchors its own numbers
on.

480p specifically is the one number the rules forbid. art-direction §7 and
CLAUDE.md both require the internal target to be an **integer divisor** of the
output and name this exact case: "640×360 is exact for 720p/1080p/1440p/4K;
853×480 and 426×240 are not." A non-divisor means the NEAREST upscale takes
some output pixels from one source texel and their neighbours from two, so the
pixel grid beats against itself and crawls under any camera motion — on a look
whose entire premise is that pixels stay pixels.

If 480p specifically is wanted, the honest route is to change the OUTPUT to
something 480 divides into (960×540 at divisor 2 is 480×270), not to break the
divisor rule.

The divisor is worth its own note beyond the arithmetic. §27.3 and §30 both
found effects that were **absent rather than subtle** because their width fell
below one texel of the internal target — the ARC-90's glow at 0.38 m, the
mine's tripwire, which measured 64 lit pixels at 3.5 cm and 64 again at 9 cm
before jumping to 2192 at 15 cm. Doubling the internal resolution halves the
metres-per-texel, so several things that were tuned against a 320×180 target
now have twice the room they were tuned in. That is a reason to re-look at
them, not a reason to hold the change.
