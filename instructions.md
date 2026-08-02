# Steel Shadow — Kickoff Prompt (v2, extraction)

> Paste as your **first** message in Claude Code, from the repo root, with `CLAUDE.md` in place.
> This prompt deliberately ends by asking for a plan, not code.

---

## The pitch

**Steel Shadow** — a browser-based PvPvE extraction shooter. Monochrome cyberpunk, hi-fi pixel art, brutal gunplay, and gear you can permanently lose. *Ghost in the Shell* rendered on a machine that shouldn't be able to render it.

### The raid (v1)

8 players, solos or duos, one dense vertical map. You insert at a staggered edge spawn with a loadout you chose and paid for. Corporate security drones patrol the interior and guard the vaults. You are here for **data cores** — pulled from vaults and from the harder AI — plus whatever you strip off weapons, attachments, armour, and the people who came for the same thing.

- **12-minute raid timer.** Three extraction points are known at insert. A fourth opens at T-4:00 at a random location and is announced to everyone.
- Extracting requires standing in the zone for **8 seconds**, uninterrupted, unconcealed. It is the loudest thing you will ever do.
- **Die and you lose everything you carried.** Your body stays lootable until the raid ends.
- **Extract and you keep it**, permanently, in your stash.
- A **free basic loadout** is always available, so a bad run never hard-stucks a player.

That's the loop: the AI forces you inward, the loot pulls you deeper, the timer pushes you out, and the other players are between you and the door.

**Time-to-kill target: 250–400ms at mid range.** Lethal. The tension comes from what you're carrying, not from health bars.

---

## Non-negotiable technical decisions

Do not relitigate these silently. If you think one is wrong, say so in your plan and wait.

| Area | Decision |
|---|---|
| Runtime | Bun (server + tooling + test runner) |
| Rendering | React Three Fiber over three.js |
| Authority | **Server-authoritative** — position, health, hits, ammo, **and inventory** |
| Sim tick | Fixed 30Hz server tick, decoupled from render framerate |
| Prediction | Client-side prediction for local player + reconciliation on input ack |
| Remote entities | ~100ms interpolation buffer, snapshot interpolation |
| Hit registration | Hitscan with **server-side lag compensation** (rewind hitboxes to shooter's render time, clamped to 250ms) |
| Transport | WebSocket now, behind a `Transport` interface. Binary via `DataView` — never JSON in the hot path. Must swap to WebRTC unreliable datagrams later without touching game code. |
| Physics | Rapier (`@dimforge/rapier3d-compat`) — same wasm client and server |
| Architecture | ECS (`bitECS`) shared between client and server via a `shared/` package |
| React's role | **View layer only.** Zero React state in the game loop. |
| Services | **Two.** A raid server (stateless, one per match) and a meta service (accounts, stash, loadouts). The raid server never writes to the database directly — it reports a raid result and the meta service applies it. |

### The React rule, precisely

React builds the scene graph **once**. Per-frame updates mutate `Object3D` refs inside a single `useFrame` at a defined priority, reading from ECS component arrays. HUD updates go through transient zustand subscriptions or imperative refs — never `setState` at 60Hz. If you're writing `useState` for something that changes every frame, stop and reconsider.

---

## Art direction

### Palette

Not grayscale. **Cool desaturated base** — bone, ash, gunmetal, a faint cyan cast in shadow and warm cream in highlight. The world reads as a black-and-white photograph developed slightly wrong.

Colour exists in exactly five places:

1. **Muzzle flash** — hot amber-white, 1–2 frames, blooms hard
2. **Blood** — deep arterial red, the only truly saturated thing on screen
3. **Player names & squad indicators** — team cyan / team orange
4. **Player gear accents** — a single chroma stripe per squad
5. **Data cores** — pulsing electric green, faintly visible through geometry

Everything else is monochrome. **This restraint is the entire look.** A sixth colour is a bug.

### Loot rarity does not get a colour

Every game in this genre uses green/blue/purple for rarity. We can't — the budget is spent. Rarity reads through **frame shape, glyph, and brightness**: a common item has a thin bracket, a rare one a heavier double frame and a brighter fill. Value is communicated by *weight*, not hue. Solve this in the item UI before building it.

### The colour-pop pipeline

Do not selectively desaturate by hue. Instead:

1. Render the world to a low-res target (`640×360` internal, configurable)
2. Render colour-pop objects on a dedicated camera **layer** to a second target
3. Desaturate + grade the base pass
4. Composite the colour target over it, additively where emissive
5. Bloom reads only from the colour target's emissive channel
6. NEAREST upscale to screen, then dither + grain + subtle chromatic aberration at the edges

The low internal resolution is not just aesthetic — it is the **performance strategy**, and it's what buys headroom for GTAO, SSR and a heavy particle count.

### Lighting

The "almost raytraced" look comes from:

- **N8AO / GTAO** at high quality — this does most of the work
- **SSR** on wet floors and metal. *Ghost in the Shell* is a wet city; reflections sell it.
- Few lights, all motivated, high contrast. Hard rim lights separating figures from background.
- Volumetric haze and god rays through slats, grating, and vault doors
- Emissive signage as practical light sources
- Baked lightmaps for static geometry. Dynamic only for muzzle flash, tracers, cores.

**Because the world is monochrome, albedo carries almost no information.** Spend the texture budget on **normal and roughness maps**, not colour. Flat albedos are fine and often better.

### Pixel art fidelity

- Textures authored/downsampled to pixel resolution, `NEAREST` filtering, mipmaps disabled or hand-authored
- **No TAA** — it smears pixel art into mush. Accept aliasing; dithering is a feature.
- Pixel-snap the low-res target to avoid shimmer on slow camera pans

---

## Gun feel — the spec

The most important part of the project. Every number below is a `leva`-exposed constant in the feel lab, never a hardcoded value.

**Recoil is two systems.** Camera kick (spring-damper, returns to ~70% of origin — the un-returned 30% is what makes sustained fire feel heavy) and viewmodel kick (faster, snappier, more travel, additive over idle). Independently tunable.

**Spray patterns are deterministic**, seeded per weapon. Skill comes from learning them, not fighting RNG. A small random cone sits on top and grows with sustained fire.

**Camera shake uses a trauma model** — `shake = trauma²`, trauma decays linearly, sources add. Never drive a sine directly; it reads as cheap.

**The muzzle event is six things on one frame:**

1. Flash sprite, 1–2 frames, hard bloom
2. A point light that exists ~40ms and is gone
3. Hot metal shards — instanced, GPU-simulated, inheriting player velocity
4. Shell ejection, physical, bouncing, with its own landing sample
5. Smoke that lingers and accumulates during sustained fire
6. Audio: transient + body + spatial tail

**On hit:** hitmarker (shape encodes headshot vs body), distinct audio ping, blood spray along the impact normal, decal. **On kill:** heavier marker, one or two frames of time dilation. **On being hit:** directional indicator — no full-screen red, the palette can't afford it.

**Impact particles vary by material.** Concrete dusts, metal sparks, flesh sprays, glass shatters. Material type lives on the collider.

**Also:** FOV kick on sprint and ADS, weapon sway decoupled from camera at lower frequency, landing bob, and a first-person viewmodel on a **separate camera with its own near plane** so it never clips walls.

### Audio is half of gun feel

It isn't decoration and it isn't a later milestone. Layered samples (transient click + body + tail), round-robin with ±3% pitch jitter, distance low-pass, and a reverb tail that changes with the space. Interior vault fire and open-courtyard fire must not sound the same.

---

## Particles

GPU-driven or don't bother. Three tiers:

1. **Stateless bursts** (muzzle sparks, impacts) — spawn time + seed + index → position, computed entirely in the vertex shader. Zero per-frame CPU. **This is the default and the workhorse.**
2. **Pooled CPU-simulated** (shells, gibs, anything needing collision) — `InstancedMesh`, hard pool cap, oldest recycled.
3. **GPGPU ping-pong** (smoke, atmospheric drift, blood pools) — only if tier 1 can't express it.

Hard cap on live particles, enforced, visible in the perf HUD.

---

## HUD

Diegetic where possible, minimal always. It sits on a monochrome world, so it can be quiet and still read.

One condensed technical face at two sizes. Ammo and the raid timer are the loudest things on screen, because they're the only numbers that change your decisions. Health is a shape, not a bar. **Spend your boldness on the extraction timer** — the 8-second channel is the most tense moment in the game and the UI should make it feel that way.

The inventory screen is the hard problem: it's the one place the game needs density, and it has no colours to lean on. Solve it with typography and spacing.

---

## Milestones

**Build in order. Each ends in something I can play.**

### M0 — Skeleton
Monorepo (`client/`, `server/`, `shared/`). Bun raid server, WS behind the `Transport` interface. ECS schema and binary protocol defined in `shared/` — **these two files are the coupling point for everything else, so settle them before anything is built on top.** R3F client connecting, two capsules in a grey-box room, server-authoritative with prediction and reconciliation. No art. Prove the netcode.

### M1 — The vertical slice
One weapon, fully felt. Lag-compensated hitscan, the complete muzzle event, hit feedback, death. The **feel lab** dev route with `leva` sliders for every constant. One drone type, server-simulated. **This is where the game either feels good or doesn't — budget more time here than seems reasonable, and don't leave it until I say the gun feels right.**

### M2 — The look
Full post stack: low-res target, GTAO, SSR, colour-pop composite, bloom, dither, grain. Greybox map lit properly. `r3f-perf` HUD wired in. This is where we find out if the budget holds.

### M3 — The raid
Insertion, 12-minute timer, extraction zones with the 8-second channel, the fourth zone opening at T-4:00, AI patrols and vault guards, death dropping your kit. **Everything session-local — no database yet.** Loot exists in-raid only and evaporates at match end.

### M4 — Persistence
Accounts, stash, loadouts, the meta service, raid results applied server-side. This is the first milestone with a database, and it should stay boring.

### M5 — Content depth
Second and third weapons, attachments, a second enemy type, the skill system. **This is the test of whether the architecture was actually modular — if adding a weapon touches more than its own config file and assets, the design failed and we fix it here rather than working around it.**

---

## Performance budget

60fps minimum @ 1440p on a mid-range GPU (target 144) · ≤200 draw calls · ≤4ms CPU frame · ≤8ms GPU frame · raid server tick ≤5ms at 8 players · ≤30KB/s down per client.

Check the perf HUD after any rendering or particle change. If a feature can't fit, say so early rather than building it and hoping.

---

## What I want from you right now

**Do not write game code yet.** Instead:

1. Read the reference images in `reference/` and write `docs/art-direction.md` — extract actual palette hex values, contrast ratios, and compositional rules. Be specific; adjectives are useless here.
2. Write `docs/architecture.md` — module boundaries, the ECS component list, the network protocol byte layout, folder structure, the raid-server/meta-service split, and exactly how a new weapon, enemy, or skill gets added without touching engine code.
3. Flag **every decision above you disagree with**, and every risk you think I'm underestimating. I would rather argue now than rewrite later.
4. List what you need from me that you can't produce — assets, audio samples, references, decisions.

Then stop and wait. We review the plan before M0.