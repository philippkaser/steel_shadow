/**
 * Thrown devices, and everything they do.
 *
 * ── Where the seam is ────────────────────────────────────────────────────────
 *
 * `docs/architecture.md` §8 promises a new piece of content is a JSON file.
 * §24 cashed that in for weapons and found the promise held for three of five
 * and cost one enum value plus one branch for the other two. This is the same
 * bet made once more, and it is a harder one: four kinds shipped at once, and
 * two of them (`Swarm`, `LaserMine`) do things no weapon does — spawn children,
 * and wait indefinitely for somebody ELSE to decide when they go off.
 *
 * What that cost, honestly: one `ThrowableKind` value each, one branch each in
 * `stepOne`, and one shared `detonate`. The flight, the fuse, the arming
 * window, the replication, the damage and the blast are common. Adding a fifth
 * kind — a flashbang, a beacon, a breach charge — is a config file and a case.
 *
 * ── Nobody predicts a grenade ────────────────────────────────────────────────
 *
 * The whole of this runs on the authority. `sim/collision.ts` makes the
 * argument for crates and it is the same argument: a thrown device stops being
 * a function of the local command stream the tick it leaves the hand, so there
 * is nothing for a client to predict. The honest cost is one round trip between
 * pressing the button and seeing the grenade, and the honest mitigation is that
 * the THROW ANIMATION is local — the arm goes down immediately and the object
 * appears when the server says so.
 *
 * ── Line of sight is not optional ────────────────────────────────────────────
 *
 * Every damage query here is gated on a raycast against present-time geometry.
 * Blast through walls is the most infuriating thing an explosive can do and it
 * is invisible in a damage log; `explosionDamage` takes a DISTANCE rather than
 * two points precisely so this file cannot forget to ask.
 */

import {
  EXPLOSION_KIND,
  Health,
  NetworkId,
  Orientation,
  Position,
  PROP_KIND,
  PropKind,
  Replicated,
  THROWABLE_STATE,
  Throwable,
  ThrowableKind,
  ThrowableTag,
  TICK_DT,
  createProjectileState,
  explosionDamage,
  explosionImpulse,
  hash32,
  raycastWorld,
  stepProjectile,
  steerTowards,
  type CollisionWorld,
  type ExplosionSpec,
  type ProjectileState,
  type ThrowableConfig,
} from "@steel/shared";
import { addComponent, addEntity, removeEntity } from "bitecs";
import type { GameWorld } from "@steel/shared";

/**
 * What a blast needs to know about the things it can hurt.
 *
 * An interface rather than a reference to `Room`, so the whole of this file is
 * testable with a handful of plain objects. `Room` is 1700 lines with a Rapier
 * world inside it; a test that had to construct one would not get written.
 */
export interface BlastTarget {
  eid: number;
  /** Centre of mass, which is what a blast is measured to — not the feet. */
  x: number;
  y: number;
  z: number;
  /**
   * Half the thing's standing height, metres. A blast does not need it; the
   * mine's tripwire does, and the difference is not cosmetic — see
   * `Throwables.mineTripped`.
   */
  halfHeight: number;
  alive: boolean;
}

/** Everything this module needs from the room it lives in. */
export interface ThrowableHost {
  readonly world: GameWorld;
  /** Present-time geometry, for the line-of-sight check and the bounces. */
  readonly collision: CollisionWorld;
  /** Every player, drone and dummy a blast could reach. */
  blastTargets(out: BlastTarget[]): void;
  /** Apply blast damage. The host owns death, scoring and the damage events. */
  damage(eid: number, amount: number, attackerEid: number): void;
  /** Shove a physics prop. No-op where there is no physics world. */
  impulse(eid: number, ix: number, iy: number, iz: number, px: number, py: number, pz: number): void;
  /** Tell every client something went off. `kind` is `EXPLOSION_KIND`. */
  broadcastExplosion(x: number, y: number, z: number, radiusM: number, kind: number): void;
  /** Props, so a blast can set off a barrel. */
  readonly propEids: readonly number[];
}

/**
 * Point an entity's local +Y along a unit vector, writing `Orientation`.
 *
 * The shortest-arc rotation from +Y to `n`. The antiparallel case is singular
 * and has to be special-cased or the cross product is zero and the quaternion
 * comes out as garbage — which for a mine stuck to a CEILING is exactly the
 * case that happens.
 */
function alignYTo(nx: number, ny: number, nz: number, eid: number): void {
  const dot = ny;
  if (dot < -0.999999) {
    // 180° about any axis perpendicular to +Y.
    Orientation.x[eid] = 0;
    Orientation.y[eid] = 0;
    Orientation.z[eid] = 1;
    Orientation.w[eid] = 0;
    return;
  }
  // cross((0,1,0), n) = (n.z, 0, -n.x)
  const w = 1 + dot;
  const inv = 1 / Math.sqrt(nz * nz + nx * nx + w * w);
  Orientation.x[eid] = nz * inv;
  Orientation.y[eid] = 0;
  Orientation.z[eid] = -nx * inv;
  Orientation.w[eid] = w * inv;
}

/** Per-entity flight state. A side table — see the note on `Throwable`. */
interface Flight {
  eid: number;
  state: ProjectileState;
  cfg: ThrowableConfig;
  /** True for a swarm seeker: it steers, and it never spawns children. */
  seeker: boolean;
  /**
   * Where on the dome this seeker is meant to hang. Server-only: the client
   * sees the seeker's POSITION, which is the same information a tick later and
   * costs nothing extra on the wire.
   */
  stX: number;
  stY: number;
  stZ: number;
  /** Closest this seeker has ever got to its station, squared metres. */
  stBestSq: number;
  /** Ticks since that best improved. The give-up clock. */
  stStalled: number;
}

/**
 * The golden angle, in radians.
 *
 * Successive multiples of it never repeat and never line up, which is what
 * turns "put seven points on a hemisphere" into a spread rather than a ring.
 * A ring reads as a firework; a spread reads as a cordon.
 */
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

const blastScratch: BlastTarget[] = [];

/**
 * Squared distance between the beam segment and a VERTICAL segment.
 *
 * The beam is `(bx,by,bz)` + `(dx,dy,dz)·t` for t in [0, range], with the
 * direction already unit length. The target is `(tx,ty,tz)` upward by
 * `height` — a person's axis, which is always vertical because a person is
 * always upright in this game.
 *
 * The general form (Ericson, *Real-Time Collision Detection* §5.1.9) clamps
 * both parameters and then re-clamps the first, which is the part everyone
 * leaves out and the part that matters at the ends of a segment — a mine 20 cm
 * from the floor has a beam whose near end is exactly where people walk.
 * Specialised to a vertical second segment only in that `v = (0,1,0)`, which
 * makes three dot products into single components and nothing else.
 */
function segmentDistSq(
  bx: number,
  by: number,
  bz: number,
  dx: number,
  dy: number,
  dz: number,
  range: number,
  tx: number,
  ty: number,
  tz: number,
  height: number,
): number {
  const rx = bx - tx;
  const ry = by - ty;
  const rz = bz - tz;
  // a = d·d = 1 (unit direction). b = d·v = dy. c = d·r. e = v·v = 1. f = v·r.
  const b = dy;
  const c = dx * rx + dy * ry + dz * rz;
  const f = ry;
  const denom = 1 - b * b;

  // Parallel (a mine on a perfectly flat wall shining along a person's axis is
  // impossible, but a ceiling mine shines straight DOWN and is exactly this).
  let s = denom > 1e-8 ? (b * f - c) / denom : 0;
  if (s < 0) s = 0;
  else if (s > range) s = range;

  let t = b * s + f;
  if (t < 0) {
    t = 0;
    s = -c;
    if (s < 0) s = 0;
    else if (s > range) s = range;
  } else if (t > height) {
    t = height;
    s = b * height - c;
    if (s < 0) s = 0;
    else if (s > range) s = range;
  }

  const cx = rx + dx * s;
  const cy = ry + dy * s - t;
  const cz = rz + dz * s;
  return cx * cx + cy * cy + cz * cz;
}

/**
 * Every live device in the raid, and the tick that advances them.
 *
 * A seeker uses its PARENT's `explosion` spec rather than having one of its
 * own: six seekers with six independent blast configs is six numbers nobody can
 * hold in their head while balancing one grenade. The spec is the seeker's
 * blast, and the grenade itself never explodes at all — it fans out, and that
 * is its whole event.
 */
export class Throwables {
  private readonly flights: Flight[] = [];

  constructor(private readonly host: ThrowableHost) {}

  get count(): number {
    return this.flights.length;
  }

  /** Every live device, for the snapshot loop. */
  eids(out: number[]): void {
    out.length = 0;
    for (let i = 0; i < this.flights.length; i++) out.push(this.flights[i]!.eid);
  }

  /** Drop everything. Used by a map change, which re-inserts every player. */
  clear(): void {
    for (let i = 0; i < this.flights.length; i++) {
      removeEntity(this.host.world, this.flights[i]!.eid);
    }
    this.flights.length = 0;
  }

  /**
   * Throw one. Returns the entity, or 0 if the config was unknown.
   *
   * `fuseTicksLeft` is passed in rather than read from the config so a COOKED
   * grenade arrives with the fuse it was cooked to. That is the whole of
   * cooking on this side — the decision was made in the hand, on the server,
   * before the object existed.
   */
  spawn(
    cfg: ThrowableConfig,
    ownerEid: number,
    x: number,
    y: number,
    z: number,
    dirX: number,
    dirY: number,
    dirZ: number,
    tick: number,
    fuseTicksLeft: number,
  ): number {
    const eid = this.make(cfg, ownerEid, x, y, z, tick, false);
    const f = this.flights[this.flights.length - 1]!;
    // Up-bias so a throw ARCS. Added to the aim rather than blended into it, so
    // looking straight down still drops the thing at your feet rather than
    // lobbing it — which is what a player who is trying to drop a smoke on
    // themselves means.
    const s = cfg.throwSpeed;
    f.state.vx = dirX * s;
    f.state.vy = dirY * s + s * cfg.throwUpBias;
    f.state.vz = dirZ * s;

    const t = Throwable;
    t.fuseTick[eid] = cfg.fuseTicks > 0 ? tick + fuseTicksLeft : 0;
    // A mine arms on a timer measured from LANDING, not from the throw, so its
    // arm tick is set when it sticks. Everything else is armed on arrival.
    t.armTick[eid] = cfg.kind === ThrowableKind.LaserMine ? 0 : tick;
    t.expiryTick[eid] =
      cfg.kind === ThrowableKind.LaserMine ? tick + cfg.mine.lifeTicks : 0;
    return eid;
  }

  private make(
    cfg: ThrowableConfig,
    ownerEid: number,
    x: number,
    y: number,
    z: number,
    tick: number,
    seeker: boolean,
  ): number {
    const w = this.host.world;
    const eid = addEntity(w);
    addComponent(w, Position, eid);
    addComponent(w, Orientation, eid);
    addComponent(w, NetworkId, eid);
    addComponent(w, Replicated, eid);
    addComponent(w, Throwable, eid);
    addComponent(w, ThrowableTag, eid);
    Position.x[eid] = x;
    Position.y[eid] = y;
    Position.z[eid] = z;
    Orientation.x[eid] = 0;
    Orientation.y[eid] = 0;
    Orientation.z[eid] = 0;
    Orientation.w[eid] = 1;
    NetworkId.id[eid] = eid;
    Replicated.mask[eid] = 0xff;
    Replicated.priority[eid] = 0;
    Throwable.configId[eid] = cfg.id;
    Throwable.kind[eid] = cfg.kind;
    Throwable.ownerEid[eid] = ownerEid;
    Throwable.flags[eid] = 0;
    Throwable.targetEid[eid] = 0;
    Throwable.fuseTick[eid] = 0;
    Throwable.armTick[eid] = tick;
    Throwable.expiryTick[eid] = 0;

    const state = createProjectileState();
    state.x = x;
    state.y = y;
    state.z = z;
    this.flights.push({
      eid,
      state,
      cfg,
      seeker,
      stX: x,
      stY: y,
      stZ: z,
      stBestSq: Infinity,
      stStalled: 0,
    });
    return eid;
  }

  /** Advance every device. Called once per tick, after players have moved. */
  step(tick: number): void {
    for (let i = this.flights.length - 1; i >= 0; i--) {
      const f = this.flights[i]!;
      if (this.stepOne(f, tick)) continue;
      // Retired: either it went off or it ran out of time.
      removeEntity(this.host.world, f.eid);
      this.flights.splice(i, 1);
    }
  }

  /** One device. Returns false when it should be removed. */
  private stepOne(f: Flight, tick: number): boolean {
    const { eid, cfg, state } = f;
    const seeker = f.seeker;

    if (seeker) this.steerSeeker(f, tick);
    stepProjectile(state, cfg.body, this.host.collision, TICK_DT);
    Position.x[eid] = state.x;
    Position.y[eid] = state.y;
    Position.z[eid] = state.z;

    let flags = Throwable.flags[eid]!;
    if (state.resting && (flags & THROWABLE_STATE.Stuck) === 0) {
      flags |= THROWABLE_STATE.Stuck;
      // Orient the body so its local +Y is the surface normal it landed on.
      //
      // `Orientation` is already replicated for anything that tumbles, so this
      // costs nothing on the wire — and it is how the CLIENT learns which way a
      // mine's beam points without a second field. A mine on a wall shines
      // across the room and one on the floor shines up it, and the difference
      // is the normal it stuck to.
      alignYTo(state.nx, state.ny, state.nz, eid);
      // A mine's arming clock starts the moment it lands, which is the window
      // an alert player has to shoot it before it becomes a tripwire.
      if (cfg.kind === ThrowableKind.LaserMine && Throwable.armTick[eid] === 0) {
        Throwable.armTick[eid] = tick + cfg.mine.armTicks;
      }
    }
    if (tick >= Throwable.armTick[eid]! && Throwable.armTick[eid]! !== 0) {
      flags |= THROWABLE_STATE.Armed;
    }
    Throwable.flags[eid] = flags;

    const expiry = Throwable.expiryTick[eid]!;
    if (expiry !== 0 && tick >= expiry) {
      // A mine that times out goes off; a seeker that times out just dies. The
      // difference is the point of each: a mine is a commitment you leave
      // behind, a seeker is a threat that runs out of fuel.
      if (cfg.kind === ThrowableKind.LaserMine) this.detonate(f, tick);
      return false;
    }

    // The one branch per kind that §8 budgeted for.
    switch (cfg.kind as ThrowableKind) {
      case ThrowableKind.LaserMine:
        if ((flags & THROWABLE_STATE.Armed) !== 0 && this.mineTripped(f)) {
          this.detonate(f, tick);
          return false;
        }
        return true;

      case ThrowableKind.Swarm:
        if (seeker) return this.stepSeeker(f, tick);
        break;

      default:
        break;
    }

    const fuse = Throwable.fuseTick[eid]!;
    if (fuse !== 0 && tick >= fuse) {
      this.detonate(f, tick);
      // A frag IS its explosion and goes with it. A CANISTER outlives its own
      // event: the cloud lasts sixteen seconds and a cloud with no source in it
      // is a cloud nobody can locate, shoot at, or judge the age of. It burns
      // for as long as the cloud it is feeding, and then it is rubbish on the
      // floor and it goes.
      if (cfg.kind === ThrowableKind.Smoke) {
        Throwable.fuseTick[eid] = 0;
        Throwable.flags[eid] = flags | THROWABLE_STATE.Spent;
        Throwable.expiryTick[eid] = tick + cfg.smoke.lifeTicks;
        return true;
      }
      return false;
    }
    return true;
  }

  // --- swarm ---------------------------------------------------------------

  /**
   * Fan the seekers out of the parent and give each one a place on the dome.
   *
   * Deterministic directions from `hash32` rather than `Math.random`: this runs
   * in the sim and CLAUDE.md bans the latter there, and it also means a
   * recorded swarm replays identically, which is the only way to argue about
   * whether seven is the right number.
   *
   * The stations are a golden-angle spiral over a HEMISPHERE — `t` walks the
   * height from just above the ground to near the top, and the horizontal
   * radius is `sqrt(1 - t²)`, which is what makes the points evenly spread
   * over the shell rather than bunched at the pole. The launch velocity points
   * at the station, so the fan and the dome are the same motion rather than a
   * scatter followed by a regroup.
   */
  private fanOut(f: Flight, tick: number): void {
    const { cfg } = f;
    const n = cfg.swarm.count;
    const r = cfg.swarm.domeRadiusM;
    for (let k = 0; k < n; k++) {
      const child = this.make(
        cfg,
        Throwable.ownerEid[f.eid]!,
        f.state.x,
        f.state.y + 0.1,
        f.state.z,
        tick,
        true,
      );
      const cf = this.flights[this.flights.length - 1]!;
      // `(k + 0.5)/n` rather than `k/n`, so no seeker is ever at the pole or on
      // the floor — both of which are degenerate azimuths.
      const t = (k + 0.5) / n;
      const up = 0.12 + t * 0.82;
      const flat = Math.sqrt(Math.max(0, 1 - up * up));
      // One turn of jitter per swarm, so two grenades thrown at the same wall
      // do not produce the identical dome.
      const spin = (hash32(f.eid, 0, 0x51f3) / 4294967296) * Math.PI * 2;
      const theta = spin + k * GOLDEN_ANGLE;
      cf.stX = f.state.x + Math.cos(theta) * flat * r;
      cf.stY = f.state.y + up * r;
      cf.stZ = f.state.z + Math.sin(theta) * flat * r;

      const dx = cf.stX - cf.state.x;
      const dy = cf.stY - cf.state.y;
      const dz = cf.stZ - cf.state.z;
      const d = Math.max(1e-4, Math.hypot(dx, dy, dz));
      const s = cfg.swarm.fanSpeed;
      cf.state.vx = (dx / d) * s;
      cf.state.vy = (dy / d) * s;
      cf.state.vz = (dz / d) * s;
      Throwable.expiryTick[child] = tick + cfg.swarm.lifeTicks;
      Throwable.armTick[child] = tick + cfg.swarm.armTicks;
    }
  }

  /**
   * Hold station on the dome.
   *
   * Called every tick a seeker has nobody to chase. Two things make this more
   * than a `steerTowards` call:
   *
   * - Gravity is cancelled, exactly as it is while chasing. A seeker is a
   *   powered munition and the dome is the shape it is holding; one that sagged
   *   between acquisitions would be a dome for half a second and a pile after.
   * - It GIVES UP. A station inside a wall is unreachable, and CLAUDE.md is
   *   explicit that the answer is to bound the attempt on progress rather than
   *   on arrival: if the closest approach has not improved in
   *   `stationPatienceTicks`, the seeker adopts wherever it is. That turns a
   *   dome thrown at a corner into a half-dome pressed against it, which is
   *   still a cordon, instead of four seekers grinding into masonry.
   */
  private holdStation(f: Flight): void {
    const { cfg, state } = f;
    const dx = f.stX - state.x;
    const dy = f.stY - state.y;
    const dz = f.stZ - state.z;
    const sq = dx * dx + dy * dy + dz * dz;

    if (sq < f.stBestSq - 0.01) {
      f.stBestSq = sq;
      f.stStalled = 0;
    } else if (++f.stStalled >= cfg.swarm.stationPatienceTicks) {
      f.stX = state.x;
      f.stY = state.y;
      f.stZ = state.z;
      f.stBestSq = 0;
      f.stStalled = 0;
      return;
    }

    // Slows as it arrives, so the seeker settles instead of orbiting its own
    // station. The approach speed is the distance in metres times a fixed rate,
    // capped — the standard proportional stop, and the reason there is no
    // separate "arrived" state to be in.
    const d = Math.sqrt(sq);
    const speed = Math.min(cfg.swarm.stationSpeed, d * 3);
    state.resting = false;
    steerTowards(state, f.stX, f.stY, f.stZ, speed, cfg.swarm.stationTurnPerSec, TICK_DT);
    state.vy += cfg.body.gravity * TICK_DT;
  }

  /** A seeker looks for somebody, then chases them. */
  private steerSeeker(f: Flight, tick: number): void {
    const { eid, cfg } = f;
    if (tick < Throwable.armTick[eid]!) return;

    blastScratch.length = 0;
    this.host.blastTargets(blastScratch);
    let bestEid = 0;
    let bestSq = cfg.swarm.acquireRadiusM * cfg.swarm.acquireRadiusM;
    for (let i = 0; i < blastScratch.length; i++) {
      const t = blastScratch[i]!;
      if (!t.alive || t.eid === Throwable.ownerEid[eid]!) continue;
      const dx = t.x - f.state.x;
      const dy = t.y - f.state.y;
      const dz = t.z - f.state.z;
      const sq = dx * dx + dy * dy + dz * dz;
      if (sq < bestSq) {
        bestSq = sq;
        bestEid = t.eid;
      }
    }
    Throwable.targetEid[eid] = bestEid;
    // The one bit of the hunt that goes on the wire. See `THROWABLE_STATE`.
    if (bestEid === 0) {
      Throwable.flags[eid] = Throwable.flags[eid]! & ~THROWABLE_STATE.Hunting;
      this.holdStation(f);
      return;
    }
    Throwable.flags[eid] = Throwable.flags[eid]! | THROWABLE_STATE.Hunting;

    for (let i = 0; i < blastScratch.length; i++) {
      const t = blastScratch[i]!;
      if (t.eid !== bestEid) continue;
      // Hunting cancels gravity's hold on it — a seeker that fell while it
      // chased would be a seeker that only works downhill. It still steers at a
      // finite rate, which is what makes it dodgeable.
      f.state.resting = false;
      steerTowards(
        f.state,
        t.x,
        t.y,
        t.z,
        cfg.swarm.chaseSpeed,
        cfg.swarm.turnPerSec,
        TICK_DT,
      );
      f.state.vy += cfg.body.gravity * TICK_DT;
      break;
    }
  }

  /** Returns false when the seeker has gone off. */
  private stepSeeker(f: Flight, tick: number): boolean {
    const { eid, cfg } = f;
    if (tick < Throwable.armTick[eid]!) return true;
    const target = Throwable.targetEid[eid]!;
    if (target === 0) return true;

    blastScratch.length = 0;
    this.host.blastTargets(blastScratch);
    const r = cfg.swarm.detonateRadiusM;
    for (let i = 0; i < blastScratch.length; i++) {
      const t = blastScratch[i]!;
      if (t.eid !== target || !t.alive) continue;
      const dx = t.x - f.state.x;
      const dy = t.y - f.state.y;
      const dz = t.z - f.state.z;
      if (dx * dx + dy * dy + dz * dz <= r * r) {
        this.detonate(f, tick);
        return false;
      }
    }
    return true;
  }

  // --- laser mine ----------------------------------------------------------

  /**
   * Has anybody crossed the beam?
   *
   * A capsule test against the beam segment, not a raycast at each player: a
   * ray would only trip if somebody's CENTRE happened to lie on the line, which
   * at 30 Hz means walking through it between ticks and never setting it off.
   * `beamRadiusM` is how thick the tripwire is, and it is a config number
   * because it is the difference between a mine that is fair and one that is
   * a coin toss.
   *
   * ── Why the player is a SEGMENT and not a point ─────────────────────────
   *
   * It used to be a point at centre of mass, and that is the bug behind "laser
   * mines don't work on walls". A player is 1.8 m tall and a tripwire is 0.35 m
   * thick, so a point model only ever tests one height of them — and which
   * height that is decides whether the mine works at all:
   *
   *   · On a FLOOR the beam runs straight up, so the body's whole height lies
   *     ALONG the beam. `along` absorbs it, the perpendicular distance is the
   *     horizontal miss distance, and walking over it trips it every time. The
   *     point model is accidentally right, which is why this shipped.
   *   · On a WALL the beam runs horizontally at whatever height it stuck at,
   *     so the body's height is entirely PERPENDICULAR to it. A mine 1.5 m up a
   *     wall measured 0.6 m from a standing player's chest and never fired.
   *     The mine armed, the wire drew, the player walked through it, nothing
   *     happened — a trap that visibly does nothing is worse than no trap.
   *
   * So the test is segment-to-segment: the beam against the target's vertical
   * axis. It costs a dozen lines once and it is right at every mounting angle,
   * including the ceiling and the ramps, which a taller radius would not be.
   */
  private mineTripped(f: Flight): boolean {
    const { eid, cfg } = f;
    const ox = f.state.x;
    const oy = f.state.y;
    const oz = f.state.z;
    const dx = f.state.nx;
    const dy = f.state.ny;
    const dz = f.state.nz;
    // The beam runs out along the surface normal — a mine on a wall covers the
    // room, one on the floor covers the space above it. Clipped to whatever it
    // meets, so a mine in a doorway does not shine through the far wall.
    const wall = raycastWorld(this.host.collision, ox, oy, oz, dx, dy, dz, cfg.mine.beamRangeM);
    const range = wall >= 0 ? wall : cfg.mine.beamRangeM;

    blastScratch.length = 0;
    this.host.blastTargets(blastScratch);
    const r = cfg.mine.beamRadiusM;
    for (let i = 0; i < blastScratch.length; i++) {
      const t = blastScratch[i]!;
      if (!t.alive) continue;
      // Its own owner trips it too. A mine that recognised its thrower would be
      // a mine you could stand behind, which is not a trap, it is cover.
      // The target's vertical axis, foot to crown.
      const bottom = t.y - t.halfHeight;
      const height = t.halfHeight * 2;
      if (segmentDistSq(ox, oy, oz, dx, dy, dz, range, t.x, bottom, t.z, height) <= r * r) {
        return true;
      }
    }
    void eid;
    return false;
  }

  // --- going off -----------------------------------------------------------

  /**
   * The one place anything explodes.
   *
   * A swarm grenade does NOT explode: it fans out and that is its whole event.
   * Written as an early return rather than as a separate path, because
   * "detonating" is what the fuse running out means for every kind and the
   * difference is only in what happens next.
   */
  private detonate(f: Flight, tick: number): void {
    const { cfg } = f;
    const x = f.state.x;
    const y = f.state.y;
    const z = f.state.z;

    if (cfg.kind === ThrowableKind.Swarm && !f.seeker) {
      this.fanOut(f, tick);
      this.host.broadcastExplosion(x, y, z, cfg.swarm.acquireRadiusM * 0.3, EXPLOSION_KIND.Arc);
      return;
    }
    if (cfg.kind === ThrowableKind.Smoke) {
      // A canister does no damage worth the name. The CLOUD is the event, and
      // the cloud is a client-side effect keyed on this one message — there is
      // nothing for the sim to hold, because smoke in this game blocks sight
      // rather than movement and sight is drawn, not simulated.
      this.host.broadcastExplosion(x, y, z, cfg.smoke.radiusM, EXPLOSION_KIND.Smoke);
      return;
    }

    this.applyBlast(cfg.explosion, x, y, z, Throwable.ownerEid[f.eid]!);
    this.host.broadcastExplosion(
      x,
      y,
      z,
      cfg.explosion.radiusM,
      f.seeker || cfg.kind === ThrowableKind.LaserMine ? EXPLOSION_KIND.Arc : EXPLOSION_KIND.Blast,
    );
  }

  /**
   * Damage, momentum and chain reactions, for any blast from any source.
   *
   * Public because a barrel is not a throwable and still explodes exactly like
   * one. That is the whole reason `ExplosionSpec` is a shared type rather than
   * a field on `ThrowableConfig`.
   */
  applyBlast(
    spec: ExplosionSpec,
    x: number,
    y: number,
    z: number,
    attackerEid: number,
  ): void {
    blastScratch.length = 0;
    this.host.blastTargets(blastScratch);
    for (let i = 0; i < blastScratch.length; i++) {
      const t = blastScratch[i]!;
      if (!t.alive) continue;
      const dx = t.x - x;
      const dy = t.y - y;
      const dz = t.z - z;
      const d = Math.hypot(dx, dy, dz);
      if (d >= spec.radiusM) continue;
      const dmg = explosionDamage(spec, d);
      if (dmg < 1) continue;
      if (!this.hasLineOfSight(x, y, z, t.x, t.y, t.z, d)) continue;
      this.host.damage(t.eid, Math.round(dmg), attackerEid);
    }

    // Props. Shoved, and — if they are the kind that goes off — set off. The
    // chain reaction is not a feature here; it is what happens when a blast
    // damages a barrel and a barrel at zero health is a blast.
    for (let i = 0; i < this.host.propEids.length; i++) {
      const eid = this.host.propEids[i]!;
      const px = Position.x[eid]!;
      const py = Position.y[eid]!;
      const pz = Position.z[eid]!;
      const dx = px - x;
      const dy = py - y;
      const dz = pz - z;
      const d = Math.hypot(dx, dy, dz);
      if (d >= spec.radiusM) continue;
      const j = explosionImpulse(spec, d);
      if (j > 0) {
        const inv = d > 1e-4 ? 1 / d : 0;
        // Lifted, so a blast at floor level throws crates UP rather than
        // sliding them along it. A shove with no vertical component reads as a
        // gust; an explosion should scatter.
        this.host.impulse(
          eid,
          dx * inv * j,
          dy * inv * j + j * 0.45,
          dz * inv * j,
          px,
          py,
          pz,
        );
      }
      if (PropKind.kind[eid] === PROP_KIND.ExplosiveBarrel && Health.current[eid]! > 0) {
        const dmg = Math.round(explosionDamage(spec, d));
        if (dmg > 0) this.host.damage(eid, dmg, attackerEid);
      }
    }
  }

  /**
   * Can the blast reach?
   *
   * Present-time geometry, no rewind: an explosion happens where and when it
   * happens, and there is no shooter whose latency it should be measured
   * against. The check is deliberately generous at the ENDS — it casts from the
   * blast centre and accepts anything within a hand's width of the target,
   * because a grenade at the foot of a crate should still hurt the man on the
   * other side of it if the top is open, and a hard segment test would say no.
   */
  private hasLineOfSight(
    x: number,
    y: number,
    z: number,
    tx: number,
    ty: number,
    tz: number,
    distance: number,
  ): boolean {
    if (distance < 0.35) return true;
    const inv = 1 / distance;
    const t = raycastWorld(
      this.host.collision,
      x,
      y,
      z,
      (tx - x) * inv,
      (ty - y) * inv,
      (tz - z) * inv,
      distance,
    );
    return t < 0 || t >= distance - 0.35;
  }
}
