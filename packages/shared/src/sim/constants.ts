/**
 * Simulation constants shared by prediction (client) and authority (server).
 *
 * Anything in here that is a *feel* number becomes a `leva`-exposed value in the
 * M1 feel lab. It lives here rather than inline so there is exactly one
 * definition and the feel lab can rebind it without touching sim code.
 */

/** Fixed server tick rate. Decoupled from render framerate on both sides. */
export const TICK_HZ = 30;
export const TICK_MS = 1000 / TICK_HZ;
export const TICK_DT = 1 / TICK_HZ;

/** Entity budget. Ids fit u16 with room to spare for generation bits later. */
export const MAX_ENTITIES = 4096;

/** Max players in one raid (brief: 8). */
export const MAX_PLAYERS = 8;

/**
 * Remote-entity interpolation delay.
 * architecture.md §11.5 proposes making this adaptive (60–100ms); that change is
 * NOT accepted, so this stays the brief's fixed 100ms.
 */
export const INTERP_BUFFER_MS = 100;
export const INTERP_BUFFER_TICKS = INTERP_BUFFER_MS / TICK_MS;

/**
 * Lag-compensation rewind clamp.
 * architecture.md §11.4 proposes 200ms; NOT accepted, so this is the brief's 250.
 * Unused in M0 (no hitscan yet) — defined here so M1 has one place to read it.
 */
export const LAG_COMP_MAX_MS = 250;

/** Ticks of hitbox history kept for lag comp: 16 ticks = 533ms vs a 250ms clamp. */
export const LAG_COMP_HISTORY_TICKS = 16;

/**
 * Entities the lag-comp history has room for.
 *
 * 16 ticks × 64 entities × 3 volumes × 8 floats = 96 KB, the figure in
 * architecture.md §4. 64 is 8 players plus 20 drones plus headroom; entities
 * beyond it are not rewindable, so this is a hard cap on how many things can be
 * SHOT AT in one raid, not on how many can exist.
 */
export const LAG_COMP_MAX_TRACKED = 64;

/**
 * Damage a player and a drone start with.
 * `Health` is replicated as a u8, so nothing may exceed 255.
 */
export const PLAYER_HEALTH = 100;

/**
 * Ticks a dead player stays down before respawning.
 *
 * M1 respawns because M1 is a shooting range with netcode attached — you need
 * to die repeatedly to tune a gun. M3 deletes this: an extraction shooter does
 * not respawn you, it takes your kit and sends you to the menu.
 */
export const RESPAWN_TICKS = 90;

/** How many commands ride in one C_INPUT packet (newest + N-1 previous). */
export const COMMAND_REDUNDANCY = 3;

/** Per-client snapshot history ring, for resolving a delta baseline by tick. */
export const SNAPSHOT_HISTORY_TICKS = 32;

/** World bounds. Compile-time constant on both sides; changing it is a protocol bump. */
export const WORLD_MIN_XZ = -256;
export const WORLD_MAX_XZ = 256;
export const WORLD_MIN_Y = -64;
export const WORLD_MAX_Y = 192;

/** Max linear speed representable on the wire (see protocol/quantize.ts). */
export const MAX_SPEED = 128;

/**
 * Character movement. Every one of these is a feel number and every one is
 * exposed in the feel lab in M1.
 */
export const MOVE = {
  /** m/s on the ground, walking. */
  maxGroundSpeed: 6.2,
  /** m/s reachable through air control. */
  maxAirSpeed: 6.2,
  groundAccel: 60,
  airAccel: 14,
  /** Fraction of accel authority retained in air. */
  airControl: 0.35,
  friction: 8.0,
  /** Below this speed friction is applied as if at this speed — kills sliding. */
  stopSpeed: 1.2,
  gravity: 22.0,
  jumpSpeed: 6.4,
  crouchSpeedMult: 0.45,
  sprintSpeedMult: 1.45,
  /** Half-extent of the collision hull on X/Z. See sim/collision.ts. */
  hullRadius: 0.36,
  hullHeight: 1.8,
  hullCrouchHeight: 1.2,
  /** Eye height as a fraction of current hull height. */
  eyeHeightFrac: 0.9,
  /** Ticks of grace after leaving ground during which jump still works. */
  coyoteTicks: 4,
  /** Downward probe distance used for the grounded test. */
  groundProbe: 0.06,
  /**
   * Tallest ledge a walking player climbs without jumping, metres.
   *
   * Zero until M3, and nothing noticed: a shooting range is one storey tall and
   * the greybox's 0.8 m "steps" are just under a jump. A dense vertical map
   * cannot be traversed that way — see the step-up note in `sim/collision.ts`.
   *
   * 0.45 m is a generous stair riser and well under the crouch hull's 1.2 m, so
   * it can never be used to climb into a gap the player would not fit in. The
   * raid map's flights use `rise: 0.4`, deliberately inside it: a staircase that
   * needs the last centimetre of the step height is a staircase that stops
   * working the day someone tunes this number down.
   */
  stepHeight: 0.45,
} as const;

/**
 * Physics props (sandbox crates, later dropped kit and debris).
 * Shared because the player collides against props on BOTH sides — the server
 * from Rapier, the client from the newest snapshot — so the two must agree on
 * how big a crate is.
 */
/**
 * What a physics prop IS.
 *
 * Replicated in the prop's `configId`, which was previously always zero. A crate
 * and an explosive barrel are the same body to Rapier and to the movement
 * solver — same cube, same mass — and differ only in what they do when they run
 * out of health, so this is a kind byte rather than a second entity type.
 */
export const PROP_KIND = {
  Crate: 0,
  ExplosiveBarrel: 1,
} as const;
export type PROP_KIND = (typeof PROP_KIND)[keyof typeof PROP_KIND];

/** Health an explosive barrel has before it goes off. */
export const BARREL_HEALTH = 45;

export const PROP = {
  /** Half-extent of a cube prop, metres. */
  half: 0.28,
  /**
   * Fastest a player can push a crate, m/s.
   *
   * The push targets the speed the player is actually moving at, so a crate you
   * lean on keeps pace with you rather than being launched. Keeping the cap at
   * or above sprint speed matters for more than feel: a crate that cannot keep
   * up is a crate you walk into the space of, and a moving crate is not solid
   * (see `PROP_STATE.Solid`).
   */
  maxPushSpeed: 9.2,
  /** Fraction of the speed difference converted to impulse each tick. */
  pushResponse: 0.6,
  /** Contacts flatter than this are "walked into"; steeper is "stood on". */
  maxPushNormalY: 0.5,
  /**
   * How long a crate stays out of the way after you lean on it, in ticks.
   *
   * Without this the client stays blocked until a snapshot tells it the crate
   * moved — a full round trip of standing still against something that has
   * already been shoved on the server. The client cannot predict where the
   * crate goes, but it CAN predict that contact makes it yield, because that is
   * a function of the command stream both sides run. So it does, and pushing
   * costs one tick instead of one RTT.
   */
  yieldTicks: 8,
  /** Below this impact speed a touch is a graze, not a push. */
  minPushSpeed: 0.35,
  /**
   * Rapier material for a crate. Here rather than in `server-raid/physics.ts`
   * because `PROP.half` already is, and the mass a round has to move is a
   * gameplay number — the two belong together.
   *
   * Density 35 kg/m³ over a 0.56 m cube is 6.1 kg: a crate you can shove, not a
   * shipping container. Friction was 0.9, which is grippier than rubber on dry
   * concrete and meant a shoved crate stopped almost where it started.
   */
  density: 35,
  friction: 0.55,
  restitution: 0.12,
} as const;

/**
 * Replicated `stateFlags` bits for physics props.
 *
 * `Solid` is the load-bearing one, and it is replicated rather than inferred
 * because both sides collide the player against crates and must agree on the
 * geometry exactly, or prediction corrects forever.
 *
 * A crate is solid when it is asleep AND no player is standing inside it:
 *
 *  - Asleep means its transform cannot change, so every client holds it at the
 *    identical position however stale their snapshot is. Agreement by
 *    construction rather than by timing. A crate in motion is deliberately not
 *    solid — its position is the one thing the two sides cannot agree on, and
 *    it is also the crate you are shoving away from yourself, so yielding is
 *    what pushing ought to look like anyway.
 *  - Nobody inside means a crate that settles around a player never becomes a
 *    wall they are embedded in. It goes solid again the moment they step clear.
 */
export const PROP_STATE = {
  Solid: 1 << 0,
} as const;

/** Bit positions in the command `buttons` bitfield. Wire-visible — append only. */
export const BUTTON = {
  Fire: 0,
  Ads: 1,
  Reload: 2,
  Jump: 3,
  Crouch: 4,
  Sprint: 5,
  Interact: 6,
  Use: 7,
  LeanL: 8,
  LeanR: 9,
  Melee: 10,
  /**
   * Weapon selection. Three bits for two slots, deliberately.
   *
   * `Swap` is "the other one" and is what a player's thumb actually does under
   * pressure; `Slot1`/`Slot2` are absolute and are what a player uses when they
   * know which gun they want. Sending all three rather than resolving them on
   * the client keeps the rule in `sim/loadout.ts`, where both sides run it —
   * resolving "the other one" client-side would mean the two disagree about
   * what "the other one" was on any tick where a correction is in flight.
   */
  Swap: 11,
  Slot1: 12,
  Slot2: 13,
  /**
   * Throwables: one to throw the selected one, one to select the next.
   *
   * Two buttons rather than four absolute selects, because a throwable is not a
   * weapon slot — you carry a handful of each and the choice is made before the
   * fight, not during it. `ThrowCycle` is an EDGE on the server for the same
   * reason `Slot1`/`Slot2` are: a level sampled once per tick would cycle the
   * whole inventory in a third of a second while the key was held.
   */
  Throw: 14,
  ThrowCycle: 15,
} as const;

/**
 * A throwable's replicated `stateFlags`. Wire-visible — append only.
 *
 * What a client cannot derive for itself. `Armed` is the difference between a
 * mine that is a lump on the floor and one that is a tripwire, and it is a
 * server decision on a fuse the client never sees; `Stuck` is what stops the
 * renderer tumbling a device that has settled.
 */
export const THROWABLE_STATE = {
  /** Landed and no longer moving. The renderer stops spinning it. */
  Stuck: 1 << 0,
  /** Live: a mine's beam is up, a seeker is hunting. */
  Armed: 1 << 1,
  /**
   * Its event has already happened and the body is outliving it.
   *
   * Only the smoke canister. A grenade that vanishes at the instant its cloud
   * appears is a cloud with no source, and the canister lying there venting is
   * both the honest picture and a thing the enemy can shoot at, walk to, or
   * read the age of. Nothing else uses this: a frag IS its explosion.
   */
  Spent: 1 << 2,
  /**
   * A seeker that has somebody.
   *
   * `Throwable.targetEid` is server-only and does not need to be on the wire —
   * WHO it is chasing is nobody else's business and the position already shows
   * it. Whether it is chasing at all is a different question, and it is the one
   * the person being chased has to be able to answer: a seeker that hangs on
   * the dome and one that has decided about you look identical at 15 cm across.
   * One bit in a byte that is already replicated.
   */
  Hunting: 1 << 3,
} as const;

/**
 * A drone's replicated `stateFlags`. Wire-visible — append only.
 *
 * ── Why an enemy's state is worth bytes when nothing else's is ──────────────
 *
 * M1's drones replicated `stateFlags = 0` and the comment said "a drone has no
 * crouch", which was true and missed the point. Everything that makes a drone
 * READABLE — that it has seen you, that it is about to shoot, that the round
 * you just landed has spoiled its aim — was server-side and invisible, so from
 * the outside a drone was a machine that either was not shooting you or was.
 * §19 built the wind-up, the aim tolerance and the stagger precisely so that an
 * enemy would be readable, and then told the client none of it.
 *
 * These four bits are the cheapest possible fix: the byte is already in the
 * per-entity record and was always zero, so this costs nothing on the wire at
 * all. What the client does with them is a lamp, a rotor speed and an attitude
 * — see `render/useGameFrame.ts`.
 *
 * It is deliberately NOT an ESP feed. It says what a machine two metres away is
 * visibly doing, and area-of-interest culling is what stops you learning it
 * through a wall — the same rule that already governs position.
 */
export const DRONE_STATE = {
  /** Has a target it can see. Hunting rather than patrolling. */
  Alert: 1 << 0,
  /**
   * Committed to shooting and counting down to it.
   *
   * The telegraph. `EnemyConfig.weapon.windUpTicks` has existed since M1 as
   * "the half second that stops a drone rounding a corner and killing you
   * before you have seen it", and until now the player had no way to know it
   * was happening — which made it a delay rather than a tell.
   */
  WindingUp: 1 << 1,
  /** Actually firing. */
  Firing: 1 << 2,
  /** Knocked about enough that its trigger is blocked. Shooting first pays. */
  Staggered: 1 << 3,
} as const;

/** Bit positions in the replicated `stateFlags` byte. Wire-visible — append only. */
export const STATE = {
  Grounded: 1 << 0,
  Crouched: 1 << 1,
  Ads: 1 << 2,
  Reloading: 1 << 3,
  Extracting: 1 << 4,
  Downed: 1 << 5,
  Sprinting: 1 << 6,
  /**
   * Using a health pack. The byte's last bit.
   *
   * PREDICTED, not server-owned: it is a pure function of the command stream
   * plus a pack count the local block already carries, so the client runs the
   * same channel the server does and the animation starts on the frame the key
   * went down rather than a round trip later. The HEALTH it produces is
   * server-owned, like all health — the client predicts the rule, not the result.
   */
  Healing: 1 << 7,
} as const;

/**
 * State bits the SERVER owns outright, as opposed to the ones the client
 * predicts from its own command stream.
 *
 * Grounded, Crouched, Ads, Sprinting and Reloading are all functions of the
 * commands the client already has, so it predicts them and the server agrees.
 * Downed and Extracting are not: nothing in the command stream says "you have
 * been shot". The client has to be told, and it has to be told on EVERY ack
 * rather than only when a position correction happens to carry the flags across
 * — otherwise a player killed while standing still never finds out, keeps
 * predicting as if alive, and the HUD never says so.
 */
export const SERVER_OWNED_STATE = STATE.Downed | STATE.Extracting;

/**
 * Dev-only per-player state.
 *
 * Deliberately NOT part of the replicated `stateFlags` byte, for two reasons.
 * That byte is full — seven of its eight bits are spoken for — and widening it
 * would cost a byte per entity per tick for something no other client needs to
 * know. And nobody else SHOULD know: whether you are noclipping is your
 * business, so it rides in the local block, which only the owning client
 * receives.
 *
 * These reach the sim through `CharacterState.devFlags`, which the shared
 * movement step honours — so the client predicts noclip and freeze rather than
 * being corrected into them. Death taught that lesson (architecture §17.2).
 */
export const DEV_STATE = {
  /** Fly, and pass through everything. */
  Noclip: 1 << 0,
  /** Take no damage. */
  God: 1 << 1,
  /** Do not move at all, on either side. The sim's pause button. */
  Frozen: 1 << 2,
} as const;

/** Replicated entity archetypes. Wire-visible — append only. */
export const ARCHETYPE = {
  Player: 1,
  Drone: 2,
  Loot: 3,
  Container: 4,
  ExtractZone: 5,
  /** Dynamic physics debris: crates, dropped kit, anything that tumbles. */
  Prop: 6,
  /** A dev-room shooting dummy. Server-simulated, damageable, respawning. */
  Target: 7,
  /** Walk-over ammunition resupply. */
  AmmoPickup: 8,
  /** A health pack to carry, not to consume where it lies. */
  HealthPickup: 9,
  /**
   * A thrown device in flight or at rest — grenade, mine, smoke canister.
   *
   * ONE archetype for all four kinds, with `configId` naming which. The client
   * needs to know what to draw and the four look different, but they replicate
   * identically (a position, an orientation, a state byte) and a wire archetype
   * per kind would be four values that never differ in what they carry.
   */
  Throwable: 10,
  /** One swarm seeker. Small, fast, and there are a lot of them. */
  Seeker: 11,
} as const;

/**
 * Pickups and the health pack.
 *
 * ── Why ammo is instant and health is not ───────────────────────────────────
 *
 * Walking over ammunition is a movement decision that has already been made by
 * the time you reach it, so making it a channel would only add a wait. A health
 * pack is the opposite: it is the decision "I am going to be useless for a
 * second" and the cost IS the second. Take that away and low health stops being
 * a state worth avoiding, which is most of what makes a firefight have a shape.
 *
 * So a pack is picked up instantly and CARRIED, and spending it is the channel.
 */
export const PICKUP = {
  /**
   * How close you have to be, metres, measured to the pickup's centre from the
   * player's centre. Generous on purpose: a pickup you have to stand exactly on
   * is a pickup you miss while being shot at.
   */
  radiusMetres: 1.15,
  /** Ticks before a taken pickup comes back. 20 s at 30 Hz. */
  respawnTicks: 600,
  /** Rounds a single ammo pickup adds to the reserve. */
  ammoRounds: 60,
  /** Packs a single health pickup adds. */
  packsPerPickup: 1,
  /** Most packs a player may carry. */
  maxPacks: 3,
  /** Ticks the heal channel takes. 1 s at 30 Hz — "should take a sec". */
  healTicks: 30,
  /** Health restored when the channel COMPLETES. Nothing is granted early. */
  healAmount: 45,
} as const;
