/**
 * Where a mark on a surface actually goes.
 *
 * ── Why a decal needs more than a point and a normal ─────────────────────────
 *
 * A decal used to be a quad centred on the impact point, oriented by
 * `setFromUnitVectors(unitZ, normal)`, in world space, forever. That is three
 * separate bugs wearing one line of code, and all three are visible in a
 * ten-second play session:
 *
 *  1. **It hangs in the air.** A round that hits a crate leaves its mark at the
 *     world position the crate happened to be at. Shove the crate and the mark
 *     stays where it was — a bullet hole floating in the middle of the room,
 *     which is the single most obvious way a game says "these are stickers".
 *  2. **It peeks over corners.** A quad is 13 cm across, so a round landing
 *     within 6.5 cm of an edge puts the rest of the decal in mid-air past the
 *     edge, or hovering over the perpendicular face. Every crate corner and
 *     every doorway reveals it.
 *  3. **It has no defined U axis.** `setFromUnitVectors` picks an arbitrary
 *     roll about the normal, so there is no basis to express (2) in even if you
 *     wanted to.
 *
 * So a decal is placed in the space of the thing it landed ON — the world for
 * static geometry, the crate's own local frame for a crate — with an explicit
 * tangent basis and half-extents that have been CLIPPED to the face. The render
 * layer transforms it back every frame, which is what makes a mark on a crate
 * ride the crate for free, including through the crate's rotation.
 *
 * ── Why boxes only ───────────────────────────────────────────────────────────
 *
 * Everything a round can leave a lasting mark on in this game is a box: the
 * greybox map is axis-aligned boxes (`shared/sim/collision.ts` says so and the
 * movement solver depends on it) and a physics prop is a cube. Clipping a decal
 * to a box face is four `min`s; clipping one to arbitrary geometry is a decal
 * projector with a clipped mesh, which is a rendering feature nobody has asked
 * for. Bodies get no decal at all — see `fitDecalToWorld`'s caller.
 *
 * Nothing here imports three, and nothing here is in the sim. It is arithmetic
 * over the `CollisionWorld` the client already owns, so `decals.test.ts` runs
 * it with no DOM and no GPU.
 */

import type { Aabb, CollisionWorld } from "@steel/shared";

/**
 * A placed decal.
 *
 * `x/y/z`, `nx/ny/nz` and `tx/ty/tz` are all in OWNER SPACE — world space when
 * `owner` is 0, and the prop's own local frame otherwise. The render layer is
 * the only thing that knows which is which, and it knows from `owner` alone.
 */
export interface DecalPlacement {
  /** Entity id of the body this is stuck to, or 0 for static geometry. */
  owner: number;
  x: number;
  y: number;
  z: number;
  /** Surface normal, unit. */
  nx: number;
  ny: number;
  nz: number;
  /** The decal's U axis, unit and perpendicular to the normal. */
  tx: number;
  ty: number;
  tz: number;
  /** Half-extents along U and V after clipping, metres. */
  halfU: number;
  halfV: number;
}

export function createDecalPlacement(): DecalPlacement {
  return {
    owner: 0,
    x: 0,
    y: 0,
    z: 0,
    nx: 0,
    ny: 1,
    nz: 0,
    tx: 1,
    ty: 0,
    tz: 0,
    halfU: 0,
    halfV: 0,
  };
}

/**
 * How far behind the surface to look for the box that owns it, metres.
 *
 * The impact point is ON the face, and floating-point plus the protocol's
 * position quantisation put it a fraction either side of it. Probing a
 * centimetre in is comfortably inside any box in the game and comfortably
 * short of passing through the far side of the thinnest one (a 56 cm crate).
 */
const PROBE = 0.01;

/** How far off the expected face plane a candidate box may be, metres. */
const FACE_TOLERANCE = 0.03;

const candidates: Aabb[] = [];

/**
 * The dominant axis of a normal: 0 = x, 1 = y, 2 = z.
 *
 * Box faces only ever have axis normals, so this is exact for everything this
 * file is for. It is a `max` rather than an equality test because the normal
 * has been through octahedral quantisation on the wire and comes back a few
 * thousandths off an axis.
 */
function dominantAxis(nx: number, ny: number, nz: number): number {
  const ax = nx < 0 ? -nx : nx;
  const ay = ny < 0 ? -ny : ny;
  const az = nz < 0 ? -nz : nz;
  if (ax >= ay && ax >= az) return 0;
  return ay >= az ? 1 : 2;
}

/**
 * The two axes a face's U and V run along, given its dominant axis.
 *
 * Deliberately the world axes rather than an arbitrary perpendicular: a decal
 * on a box face is clipped to a RECTANGLE in these axes, so U and V have to be
 * the rectangle's own axes or the clip is not expressible. It also means every
 * chip on a wall is axis-aligned, which for a box-built map is what a decal
 * projector would produce anyway.
 */
function tangentAxis(axis: number): number {
  // x → z, y → x, z → x. Any consistent choice works; this one keeps the
  // tangent horizontal on walls, so a chip's grain runs the way the wall does.
  return axis === 0 ? 2 : 0;
}

function bitangentAxis(axis: number): number {
  return axis === 1 ? 2 : 1;
}

function axisComponent(axis: number, x: number, y: number, z: number): number {
  return axis === 0 ? x : axis === 1 ? y : z;
}

function boxMin(box: Aabb, axis: number): number {
  return axis === 0 ? box.minX : axis === 1 ? box.minY : box.minZ;
}

function boxMax(box: Aabb, axis: number): number {
  return axis === 0 ? box.maxX : axis === 1 ? box.maxY : box.maxZ;
}

/**
 * Clip one axis of a decal to a span.
 *
 * Two cases and they are different, which is why this is not a clamp:
 *
 *  - The span is wider than the decal: slide the decal inward until it fits.
 *    A round landing 2 cm from a corner leaves a full-size mark 6.5 cm from it,
 *    which is what a real chip does — the crater does not stop at the edge, the
 *    material around the edge is simply not there to be marked.
 *  - The span is narrower than the decal: centre it and shrink. A 13 cm chip on
 *    a 6 cm rail is a 6 cm chip.
 *
 * Returns the clipped half-extent; `out[0]` receives the centre.
 */
function clipSpan(centre: number, half: number, lo: number, hi: number, out: [number]): number {
  const span = hi - lo;
  if (span <= 0) {
    out[0] = (lo + hi) * 0.5;
    return 0;
  }
  if (span < half * 2) {
    out[0] = (lo + hi) * 0.5;
    return span * 0.5;
  }
  out[0] = centre < lo + half ? lo + half : centre > hi - half ? hi - half : centre;
  return half;
}

const centreOut: [number] = [0];

/**
 * Place a decal against whatever static box the impact landed on.
 *
 * Returns false when nothing was found — an impact on a PLAYER, a round that
 * ran out of range in open air, or a prop that has since been culled. False
 * means "draw no decal", and that is the right answer for a body: a chip stuck
 * to a person is a chip that will be standing somewhere else in a second, and
 * art-direction §4 already says the blood spray is what carries a hit.
 *
 * `owner` comes back as the `Aabb.id` of the box that was hit, which for a
 * physics prop is its entity id. The caller upgrades that case to
 * `fitDecalToCube`, because a `DynamicBoxWorld` box is the prop's axis-aligned
 * BOUND and a tilted crate's bound is not its face.
 */
export function fitDecalToWorld(
  world: CollisionWorld,
  px: number,
  py: number,
  pz: number,
  nx: number,
  ny: number,
  nz: number,
  half: number,
  out: DecalPlacement,
): boolean {
  const qx = px - nx * PROBE;
  const qy = py - ny * PROBE;
  const qz = pz - nz * PROBE;
  candidates.length = 0;
  world.query(
    qx - PROBE,
    qy - PROBE,
    qz - PROBE,
    qx + PROBE,
    qy + PROBE,
    qz + PROBE,
    candidates,
  );
  if (candidates.length === 0) return false;

  const axis = dominantAxis(nx, ny, nz);
  const positive = axisComponent(axis, nx, ny, nz) > 0;
  const along = axisComponent(axis, px, py, pz);

  // Pick the box whose FACE the point is actually on, not merely the first box
  // that contains it. A crate resting against a wall is inside both, and
  // `CompositeWorld` queries the static half first — so "first containing box"
  // would attribute every mark on that crate to the wall behind it, and the
  // mark would then refuse to move when the crate did.
  let best: Aabb | null = null;
  let bestError = FACE_TOLERANCE;
  for (let i = 0; i < candidates.length; i++) {
    const box = candidates[i]!;
    const face = positive ? boxMax(box, axis) : boxMin(box, axis);
    const error = along - face < 0 ? face - along : along - face;
    if (error < bestError) {
      bestError = error;
      best = box;
    }
  }
  candidates.length = 0;
  if (best === null) return false;

  const uAxis = tangentAxis(axis);
  const vAxis = bitangentAxis(axis);
  const halfU = clipSpan(
    axisComponent(uAxis, px, py, pz),
    half,
    boxMin(best, uAxis),
    boxMax(best, uAxis),
    centreOut,
  );
  const u = centreOut[0];
  const halfV = clipSpan(
    axisComponent(vAxis, px, py, pz),
    half,
    boxMin(best, vAxis),
    boxMax(best, vAxis),
    centreOut,
  );
  const v = centreOut[0];

  out.owner = best.id ?? 0;
  out.x = axis === 0 ? along : uAxis === 0 ? u : v;
  out.y = axis === 1 ? along : uAxis === 1 ? u : v;
  out.z = axis === 2 ? along : uAxis === 2 ? u : v;
  out.nx = axis === 0 ? (positive ? 1 : -1) : 0;
  out.ny = axis === 1 ? (positive ? 1 : -1) : 0;
  out.nz = axis === 2 ? (positive ? 1 : -1) : 0;
  out.tx = uAxis === 0 ? 1 : 0;
  out.ty = uAxis === 1 ? 1 : 0;
  out.tz = uAxis === 2 ? 1 : 0;
  out.halfU = halfU;
  out.halfV = halfV;
  return halfU > 0 && halfV > 0;
}

/**
 * Place a decal on a cube of half-extent `cubeHalf` at an arbitrary transform,
 * expressed in the cube's OWN space.
 *
 * This is the case that stops bullet holes hovering in mid-air. Everything is
 * pushed through the inverse rotation once, at spawn, and comes back out
 * through the forward rotation every frame — so a crate that is shoved,
 * tumbles and settles carries its marks with it exactly, including the
 * rotation, and nothing has to be re-fitted or re-projected.
 */
export function fitDecalToCube(
  px: number,
  py: number,
  pz: number,
  nx: number,
  ny: number,
  nz: number,
  cx: number,
  cy: number,
  cz: number,
  qx: number,
  qy: number,
  qz: number,
  qw: number,
  cubeHalf: number,
  half: number,
  owner: number,
  out: DecalPlacement,
): boolean {
  // Into the cube's frame: translate, then rotate by the conjugate.
  const rx = px - cx;
  const ry = py - cy;
  const rz = pz - cz;
  rotateByConjugate(rx, ry, rz, qx, qy, qz, qw, rotated);
  const lx = rotated.x;
  const ly = rotated.y;
  const lz = rotated.z;
  rotateByConjugate(nx, ny, nz, qx, qy, qz, qw, rotated);
  const nlx = rotated.x;
  const nly = rotated.y;
  const nlz = rotated.z;

  const axis = dominantAxis(nlx, nly, nlz);
  const positive = axisComponent(axis, nlx, nly, nlz) > 0;
  const uAxis = tangentAxis(axis);
  const vAxis = bitangentAxis(axis);

  const halfU = clipSpan(
    axisComponent(uAxis, lx, ly, lz),
    half,
    -cubeHalf,
    cubeHalf,
    centreOut,
  );
  const u = centreOut[0];
  const halfV = clipSpan(
    axisComponent(vAxis, lx, ly, lz),
    half,
    -cubeHalf,
    cubeHalf,
    centreOut,
  );
  const v = centreOut[0];
  const along = positive ? cubeHalf : -cubeHalf;

  out.owner = owner;
  out.x = axis === 0 ? along : uAxis === 0 ? u : v;
  out.y = axis === 1 ? along : uAxis === 1 ? u : v;
  out.z = axis === 2 ? along : uAxis === 2 ? u : v;
  out.nx = axis === 0 ? (positive ? 1 : -1) : 0;
  out.ny = axis === 1 ? (positive ? 1 : -1) : 0;
  out.nz = axis === 2 ? (positive ? 1 : -1) : 0;
  out.tx = uAxis === 0 ? 1 : 0;
  out.ty = uAxis === 1 ? 1 : 0;
  out.tz = uAxis === 2 ? 1 : 0;
  out.halfU = halfU;
  out.halfV = halfV;
  return halfU > 0 && halfV > 0;
}

// ---------------------------------------------------------------------------
// Quaternion helper. There is no vector type in this file and it does not want
// one — three is forbidden here (only `render/` and `ui/` may import it) and a
// one-use abstraction is not worth a file.
// ---------------------------------------------------------------------------

export interface Vec3Out {
  x: number;
  y: number;
  z: number;
}

const rotated: Vec3Out = { x: 0, y: 0, z: 0 };

/**
 * `out = q⁻¹ · v · q` — the vector expressed in the frame `q` rotates INTO.
 *
 * The conjugate rotation is the forward one with the vector part negated, so
 * this is the standard `v + w·t + q×t` with `t = 2·(−q)×v`.
 */
export function rotateByConjugate(
  vx: number,
  vy: number,
  vz: number,
  qx: number,
  qy: number,
  qz: number,
  qw: number,
  out: Vec3Out,
): Vec3Out {
  const tx = 2 * (-qy * vz + qz * vy);
  const ty = 2 * (-qz * vx + qx * vz);
  const tz = 2 * (-qx * vy + qy * vx);
  out.x = vx + qw * tx + (-qy * tz + qz * ty);
  out.y = vy + qw * ty + (-qz * tx + qx * tz);
  out.z = vz + qw * tz + (-qx * ty + qy * tx);
  return out;
}
