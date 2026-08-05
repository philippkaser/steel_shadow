/**
 * Rapier, server-side only.
 *
 * WHY ONLY THE SERVER. `shared/sim/collision.ts` explains that player movement
 * runs on a swept-AABB solver because prediction demands that client and server
 * produce bit-identical results, and a wasm solver stepped on two different
 * machines is a much harder promise to keep. Physics props have no such
 * requirement: nobody predicts a crate. They are simulated once, on the
 * authority, and replicated to clients like any other entity — position and
 * orientation, snapshot-interpolated. That is the cheapest correct answer, and
 * it keeps determinism a property of the code that needs it rather than a
 * property of the whole engine.
 *
 * Players appear in this world as kinematic bodies driven from ECS `Position`,
 * so they shove props around without props ever shoving them back. The
 * asymmetry is deliberate: a prop that could displace a player would be a
 * prop that could desync prediction.
 */

import RAPIER from "@dimforge/rapier3d-compat";
import { MOVE, PROP, type Aabb } from "@steel/shared";

/** Props settle under the same gravity the player does, so the room feels of a piece. */
const GRAVITY = { x: 0, y: -MOVE.gravity, z: 0 };

export interface PropHandle {
  body: RAPIER.RigidBody;
  halfX: number;
  halfY: number;
  halfZ: number;
}

let initialised = false;

export class PhysicsWorld {
  private readonly world: RAPIER.World;
  private readonly playerBodies = new Map<number, RAPIER.RigidBody>();
  readonly props = new Map<number, PropHandle>();

  private constructor() {
    this.world = new RAPIER.World(GRAVITY);
    // One substep at a fixed 30Hz. Rapier's default is 60Hz; leaving it there
    // would silently run physics at half speed against our tick.
    this.world.timestep = 1 / 30;
  }

  /** Rapier is wasm and needs an async init exactly once per process. */
  static async create(): Promise<PhysicsWorld> {
    if (!initialised) {
      await RAPIER.init();
      initialised = true;
    }
    return new PhysicsWorld();
  }

  /** Handles for the static map, so a map change can drop them. */
  private readonly staticBodies: RAPIER.RigidBody[] = [];

  /** Drop a prop from the simulation. Used when the map changes. */
  removeProp(eid: number): void {
    const prop = this.props.get(eid);
    if (prop === undefined) return;
    this.world.removeRigidBody(prop.body);
    this.props.delete(eid);
  }

  /**
   * Replace the static map wholesale.
   *
   * Rapier keeps the old colliders otherwise, and the new room would be
   * simulated inside the shell of the previous one — crates resting on walls
   * that the player can walk straight through.
   */
  replaceStaticGeometry(boxes: readonly Aabb[]): void {
    for (const body of this.staticBodies) this.world.removeRigidBody(body);
    this.staticBodies.length = 0;
    this.addStaticGeometry(boxes);
  }

  /** The static map. Same boxes the movement solver collides against. */
  addStaticGeometry(boxes: readonly Aabb[]): void {
    for (const b of boxes) {
      const hx = (b.maxX - b.minX) / 2;
      const hy = (b.maxY - b.minY) / 2;
      const hz = (b.maxZ - b.minZ) / 2;
      const body = this.world.createRigidBody(
        RAPIER.RigidBodyDesc.fixed().setTranslation(
          (b.minX + b.maxX) / 2,
          (b.minY + b.maxY) / 2,
          (b.minZ + b.maxZ) / 2,
        ),
      );
      this.world.createCollider(RAPIER.ColliderDesc.cuboid(hx, hy, hz), body);
    }
  }

  addProp(eid: number, x: number, y: number, z: number, half: number): void {
    const body = this.world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(x, y, z)
        // Let props fall asleep. A settled crate costs no simulation and, more
        // importantly, no bandwidth: its transform stops changing, so the delta
        // mask comes out empty and it sends nothing at all.
        .setCanSleep(true)
        .setLinearDamping(0.15)
        .setAngularDamping(0.4),
    );
    this.world.createCollider(
      RAPIER.ColliderDesc.cuboid(half, half, half)
        .setDensity(PROP.density)
        .setFriction(PROP.friction)
        .setRestitution(PROP.restitution),
      body,
    );
    this.props.set(eid, { body, halfX: half, halfY: half, halfZ: half });
  }

  /**
   * Players are kinematic here: the movement solver decides where they are, and
   * this world is only told about it so props can be pushed.
   */
  addPlayer(eid: number, x: number, y: number, z: number): void {
    const body = this.world.createRigidBody(
      RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(x, y + MOVE.hullHeight / 2, z),
    );
    this.world.createCollider(
      RAPIER.ColliderDesc.cuboid(MOVE.hullRadius, MOVE.hullHeight / 2, MOVE.hullRadius),
      body,
    );
    this.playerBodies.set(eid, body);
  }

  removePlayer(eid: number): void {
    const body = this.playerBodies.get(eid);
    if (body === undefined) return;
    this.world.removeRigidBody(body);
    this.playerBodies.delete(eid);
  }

  setPlayerPosition(eid: number, x: number, y: number, z: number, crouched: boolean): void {
    const body = this.playerBodies.get(eid);
    if (body === undefined) return;
    const height = crouched ? MOVE.hullCrouchHeight : MOVE.hullHeight;
    body.setNextKinematicTranslation({ x, y: y + height / 2, z });
  }

  /** Shove a prop through its centre of mass — pure translation, no spin. */
  applyImpulse(eid: number, ix: number, iy: number, iz: number): void {
    const prop = this.props.get(eid);
    if (prop === undefined) return;
    prop.body.wakeUp();
    prop.body.applyImpulse({ x: ix, y: iy, z: iz }, true);
  }

  /**
   * Apply an impulse at a world-space point.
   *
   * Off-centre hits produce torque, which is the difference between a crate
   * sliding and a crate spinning — and the whole reason a round landing on a
   * corner should look different from one landing on the middle of a face.
   *
   * Units are newton-seconds, and they are honest ones: a crate is 6.1 kg at
   * the configured density, so a 3.6 N·s round moves it at 0.6 m/s.
   */
  applyImpulseAtPoint(
    eid: number,
    ix: number,
    iy: number,
    iz: number,
    px: number,
    py: number,
    pz: number,
  ): void {
    const prop = this.props.get(eid);
    if (prop === undefined) return;
    prop.body.wakeUp();
    prop.body.applyImpulseAtPoint({ x: ix, y: iy, z: iz }, { x: px, y: py, z: pz }, true);
  }

  /**
   * Push a prop towards a target speed along a direction, rather than adding a
   * fixed impulse. This is what "leaning on a crate" is: it accelerates until
   * it is moving with you and then stops gaining speed, instead of being
   * launched harder the faster you happen to be walking.
   */
  pushTowardsSpeed(
    eid: number,
    dx: number,
    dy: number,
    dz: number,
    targetSpeed: number,
    response: number,
    px: number,
    py: number,
    pz: number,
  ): void {
    const prop = this.props.get(eid);
    if (prop === undefined) return;
    const v = prop.body.linvel();
    const along = v.x * dx + v.y * dy + v.z * dz;
    const deficit = targetSpeed - along;
    if (deficit <= 0) return;
    const j = prop.body.mass() * deficit * response;
    prop.body.wakeUp();
    prop.body.applyImpulseAtPoint(
      { x: dx * j, y: dy * j, z: dz * j },
      { x: px, y: py, z: pz },
      true,
    );
  }

  step(): void {
    this.world.step();
  }

  /** True while the body is asleep — its transform has stopped changing. */
  isSleeping(eid: number): boolean {
    return this.props.get(eid)?.body.isSleeping() ?? true;
  }

  free(): void {
    this.world.free();
  }
}
