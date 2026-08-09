/**
 * The combat effect layer.
 *
 * There was no test file here, which is why an impact stayed a single
 * untextured quad through two milestones: nothing asserted that a round
 * arriving produced anything in particular, so "it produces one pale square"
 * was indistinguishable from "it works".
 *
 * The properties below are the ones with a right answer. Whether a spark looks
 * good is not testable and is a slider; whether a spark is thrown INTO the wall
 * it came off is very testable, and was the bug most likely to be lurking in
 * the basis maths.
 */

import { beforeEach, describe, expect, test } from "bun:test";
import { IMPACT_MATERIAL } from "@steel/shared";
import { Effects } from "../src/game/effects.ts";
import { feel, resetFeel } from "../src/feel/config.ts";
import {
  makeArcTexture,
  makeChipTexture,
  makeDischargeTexture,
  makePuffTexture,
  makeScorchTexture,
  makeSparkTexture,
  makeTracerTexture,
} from "../src/render/impactTextures.ts";
import { createDecalPlacement } from "../src/game/decals.ts";

beforeEach(() => {
  resetFeel();
});

function live<T extends { active: boolean }>(pool: T[]): T[] {
  return pool.filter((e) => e.active);
}

describe("an impact is an event, not a decal", () => {
  test("a round on concrete produces a mark, a flash, debris and dust", () => {
    const fx = new Effects();
    fx.impact(1, 2, 3, 0, 1, 0, IMPACT_MATERIAL.Concrete);
    expect(live(fx.impacts).length).toBe(1);
    expect(live(fx.bursts).length).toBe(1);
    expect(live(fx.debris).length).toBeGreaterThan(2);
    expect(live(fx.dust).length).toBe(1);
  });

  /**
   * The one that says the material actually means something.
   *
   * There is no impact palette in art-direction — deliberately, because impacts
   * are luminance — so the ONLY way a surface can read as metal rather than
   * concrete is behaviour. Metal sparks and does not dust; concrete dusts and
   * barely sparks.
   */
  test("metal throws more debris than concrete, and less dust", () => {
    const metal = new Effects();
    const concrete = new Effects();
    metal.impact(0, 0, 0, 0, 1, 0, IMPACT_MATERIAL.Metal);
    concrete.impact(0, 0, 0, 0, 1, 0, IMPACT_MATERIAL.Concrete);
    expect(live(metal.debris).length).toBeGreaterThan(live(concrete.debris).length);
    expect(live(metal.dust)[0]!.size).toBeLessThan(live(concrete.dust)[0]!.size);
  });

  test("flesh sprays blood and makes no dust", () => {
    const fx = new Effects();
    fx.impact(0, 0, 0, 0, 1, 0, IMPACT_MATERIAL.Flesh);
    const spray = live(fx.debris);
    expect(spray.length).toBeGreaterThan(0);
    // Every piece, not most — the accent layer is chosen per mesh from this
    // flag, so one un-flagged piece is one grey speck drawn as blood.
    expect(spray.every((d) => d.blood)).toBe(true);
    // A body does not produce a cloud of concrete.
    expect(live(fx.dust).length).toBe(0);
  });

  test("hard surfaces never spray blood", () => {
    const fx = new Effects();
    fx.impact(0, 0, 0, 0, 1, 0, IMPACT_MATERIAL.Concrete);
    fx.impact(0, 0, 0, 0, 1, 0, IMPACT_MATERIAL.Metal);
    expect(live(fx.debris).some((d) => d.blood)).toBe(false);
  });
});

describe("the mark an impact leaves", () => {
  test("carries the placement it was given, in owner space", () => {
    const fx = new Effects();
    const decal = createDecalPlacement();
    decal.owner = 12;
    decal.x = 0.28;
    decal.y = -0.1;
    decal.z = 0.04;
    decal.nx = 1;
    decal.ny = 0;
    decal.nz = 0;
    decal.tx = 0;
    decal.tz = 1;
    decal.halfU = 0.03;
    decal.halfV = 0.065;
    fx.impact(9, 9, 9, 1, 0, 0, IMPACT_MATERIAL.Metal, false, decal);
    const im = live(fx.impacts)[0]!;
    expect(im.hasDecal).toBe(true);
    expect(im.owner).toBe(12);
    // The decal frame is the crate's, and the EVENT position is the world's.
    // Conflating the two is how a bullet hole ends up in the middle of a room.
    expect(im.dx).toBeCloseTo(0.28, 9);
    expect(im.halfU).toBeCloseTo(0.03, 9);
    expect(im.halfV).toBeCloseTo(0.065, 9);
    expect(im.x).toBe(9);
  });

  test("is left off entirely when there is nothing to stick it to", () => {
    const fx = new Effects();
    // What a hit on a PLAYER passes. The burst and the spray still fire; there
    // is simply nowhere to put a lasting mark, because the surface walks away.
    fx.impact(1, 2, 3, 0, 1, 0, IMPACT_MATERIAL.Flesh);
    const im = live(fx.impacts)[0]!;
    expect(im.hasDecal).toBe(false);
    expect(live(fx.debris).length).toBeGreaterThan(2);
  });
});

describe("a burn is not a bullet hole", () => {
  test("changes the impact's proportions and nothing else", () => {
    const chip = new Effects();
    chip.impact(0, 0, 0, 0, 1, 0, IMPACT_MATERIAL.Concrete, false);
    const burn = new Effects();
    burn.impact(0, 0, 0, 0, 1, 0, IMPACT_MATERIAL.Concrete, true);

    expect(live(burn.impacts)[0]!.burn).toBe(true);
    expect(live(chip.impacts)[0]!.burn).toBe(false);
    // More material coming off, thrown slower — boiling, not shattering.
    expect(live(burn.debris).length).toBeGreaterThan(live(chip.debris).length);
    const speed = (fx: Effects): number => {
      const d = live(fx.debris)[0]!;
      return Math.hypot(d.vx, d.vy, d.vz);
    };
    expect(speed(burn)).toBeLessThan(speed(chip));
    // Smoke rather than dust: bigger and longer-lived.
    expect(live(burn.dust)[0]!.size).toBeGreaterThan(live(chip.dust)[0]!.size);
    expect(live(burn.dust)[0]!.decayPerSec).toBeLessThan(live(chip.dust)[0]!.decayPerSec);
    // And current finding a way out, which a bullet never produces.
    expect(live(burn.arcs).length).toBeGreaterThan(0);
    expect(live(chip.arcs).length).toBe(0);
  });
});

describe("the discharge throws arcs at a fixed RATE", () => {
  /**
   * The trap this is here for: an emitter driven by a per-frame probability
   * throws half as many particles at 30 fps as at 60, so the effect quietly
   * becomes a function of the machine. Same class of bug as `x -= x * rate*dt`,
   * and the same fix — a clock with the remainder carried.
   */
  function arcsOverASecond(step: number): number {
    const fx = new Effects();
    // Refreshed every step, exactly as an arriving sample would — a beam is a
    // level, and one left to expire is not the thing being measured.
    for (let t = 0; t < 1; t += step) {
      fx.beam(1, 0, 0, 0, 0, 0, -1, 20);
      fx.update(step);
    }
    return fx.arcsSpawned;
  }

  test("does not depend on the frame rate", () => {
    const at30 = arcsOverASecond(1 / 30);
    const at120 = arcsOverASecond(1 / 120);
    expect(at30).toBeGreaterThan(20);
    // Within a tenth of each other. Exact equality would be asserting the
    // sampling rather than the emission rate.
    expect(Math.abs(at120 - at30) / at30).toBeLessThan(0.1);
    // Two ends of the beam, at `beamArcHz` each.
    expect(at30).toBeCloseTo(feel.view.beamArcHz * 2, -1);
  });

  test("stops when the beam does", () => {
    const fx = new Effects();
    fx.beam(1, 0, 0, 0, 0, 0, -1, 20);
    for (let i = 0; i < 6; i++) fx.update(1 / 60);
    expect(live(fx.arcs).length).toBeGreaterThan(0);
    fx.endBeam(1);
    const after = fx.arcsSpawned;
    // Long enough for every live arc to expire, and for a leak to show.
    for (let i = 0; i < 40; i++) fx.update(0.05);
    expect(live(fx.arcs).length).toBe(0);
    expect(fx.arcsSpawned).toBe(after);
  });
});

describe("debris comes OFF the surface", () => {
  /**
   * The property the basis maths exists for.
   *
   * Debris is thrown into the hemisphere around the surface NORMAL. Get the
   * tangent frame wrong — or spray along the incoming ray, which is the lazy
   * version — and half of every burst travels into the wall it came off,
   * where it is invisible. The symptom is an impact that looks weak for no
   * reason anyone can name, which is the hardest kind of bug to find by eye.
   *
   * Checked on six axis normals AND on an oblique one, because a bad basis
   * very often works on exactly the axes.
   */
  test("no piece is thrown into the surface, on any normal", () => {
    const normals: [number, number, number][] = [
      [0, 1, 0],
      [0, -1, 0],
      [1, 0, 0],
      [-1, 0, 0],
      [0, 0, 1],
      [0, 0, -1],
      [0.577, 0.577, 0.577],
      [-0.267, 0.535, -0.802],
    ];
    for (const [nx, ny, nz] of normals) {
      const fx = new Effects();
      // Many impacts, so the sample covers the cone rather than one draw.
      for (let i = 0; i < 20; i++) fx.impact(0, 0, 0, nx, ny, nz, IMPACT_MATERIAL.Metal);
      const pieces = live(fx.debris);
      expect(pieces.length).toBeGreaterThan(20);
      for (const d of pieces) {
        const along = d.vx * nx + d.vy * ny + d.vz * nz;
        expect(along).toBeGreaterThan(0);
      }
    }
  });

  test("the spread is a cone, not a line", () => {
    const fx = new Effects();
    for (let i = 0; i < 20; i++) fx.impact(0, 0, 0, 0, 1, 0, IMPACT_MATERIAL.Metal);
    const pieces = live(fx.debris);
    // Some sideways travel on both axes, or the "cone" is a jet.
    expect(Math.max(...pieces.map((d) => Math.abs(d.vx)))).toBeGreaterThan(0.5);
    expect(Math.max(...pieces.map((d) => Math.abs(d.vz)))).toBeGreaterThan(0.5);
  });

  /**
   * CLAUDE.md: "A derived random value must be keyed on something MONOTONIC."
   *
   * The cone bug that rule comes from was `hash32(seed, shotIndex)` with a
   * `shotIndex` that reset every burst, so every burst drew the same sequence.
   * Keying debris on the piece index alone is the same mistake with a louder
   * symptom: every impact in the game throwing its material in the same
   * directions, which reads as a stamped decal rather than as an event.
   */
  test("two impacts on the same spot do not throw the same debris", () => {
    const fx = new Effects();
    fx.impact(0, 0, 0, 0, 1, 0, IMPACT_MATERIAL.Metal);
    const first = live(fx.debris).map((d) => d.vx);
    for (const d of fx.debris) d.active = false;
    fx.impact(0, 0, 0, 0, 1, 0, IMPACT_MATERIAL.Metal);
    const second = live(fx.debris).map((d) => d.vx);
    expect(second).not.toEqual(first);
  });
});

describe("debris motion", () => {
  test("it falls, and drag slows it", () => {
    const fx = new Effects();
    fx.impact(0, 0, 0, 1, 0, 0, IMPACT_MATERIAL.Metal); // sideways, so gravity is visible
    const d = live(fx.debris)[0]!;
    const speed0 = Math.hypot(d.vx, d.vy, d.vz);
    const y0 = d.vy;
    for (let t = 0; t < 0.1; t += 1 / 60) fx.update(1 / 60);
    expect(d.vy).toBeLessThan(y0);
    expect(Math.hypot(d.vx, d.vy, d.vz)).toBeLessThan(speed0);
  });

  /**
   * Drag is `exp(-rate*dt)`, so the same wall-clock second must remove the same
   * speed at any framerate. The per-frame multiplier this replaces — a bare
   * `0.94` or a `1 - rate*dt` — makes debris travel further the faster your
   * machine is, which is §22.4 all over again in a different system.
   */
  test("a second of flight is the same at 30fps and 240fps", () => {
    function after(dt: number): number {
      const fx = new Effects();
      fx.impact(0, 0, 0, 1, 0, 0, IMPACT_MATERIAL.Metal);
      const d = fx.debris.find((p) => p.active)!;
      d.vx = 6;
      d.vy = 0;
      d.vz = 0;
      d.decayPerSec = 0.2; // outlive the measurement
      for (let t = 0; t < 0.4; t += dt) fx.update(dt);
      return d.x;
    }
    const slow = after(1 / 30);
    const fast = after(1 / 240);
    expect(Math.abs(slow - fast)).toBeLessThan(Math.abs(fast) * 0.05);
  });

  test("everything expires, and nothing leaks between impacts", () => {
    const fx = new Effects();
    fx.impact(0, 0, 0, 0, 1, 0, IMPACT_MATERIAL.Concrete);
    for (let t = 0; t < 10; t += 1 / 60) fx.update(1 / 60);
    expect(live(fx.debris).length).toBe(0);
    expect(live(fx.dust).length).toBe(0);
    expect(live(fx.bursts).length).toBe(0);
    expect(live(fx.impacts).length).toBe(0);
  });

  test("reset clears the new pools too", () => {
    const fx = new Effects();
    for (let i = 0; i < 5; i++) fx.impact(0, 0, 0, 0, 1, 0, IMPACT_MATERIAL.Metal);
    fx.reset();
    expect(live(fx.debris).length).toBe(0);
    expect(live(fx.dust).length).toBe(0);
    expect(live(fx.bursts).length).toBe(0);
  });

  /**
   * The decal has to outlive the event by a lot, or a wall never accumulates
   * evidence that anyone was shooting at it. It was 0.55 s, which is shorter
   * than the dust that made it.
   */
  test("the mark outlives the event that made it", () => {
    expect(feel.view.impactSeconds).toBeGreaterThan(feel.view.impactDustSeconds * 4);
    expect(feel.view.impactDustSeconds).toBeGreaterThan(feel.view.impactBurstSeconds * 4);
  });
});

describe("the generated textures", () => {
  function alphaAt(data: Uint8Array, width: number, x: number, y: number): number {
    return data[(y * width + x) * 4 + 3]!;
  }

  /**
   * Every one of these is drawn additively or alpha-blended over the world, and
   * anything that does not reach zero alpha at its own boundary is drawing its
   * own geometry — a visible square around every spark. It is the single most
   * common way a particle texture is wrong and it is invisible in a still.
   */
  test("nothing has a hard edge", () => {
    const cases = [
      ["chip", makeChipTexture()],
      ["scorch", makeScorchTexture()],
      ["puff", makePuffTexture()],
      ["spark", makeSparkTexture()],
      ["beam", makeTracerTexture()],
      ["arc", makeArcTexture()],
      // The discharge column reaches zero at BOTH ends now. It did not at the
      // muzzle, and that hard rectangle 60 cm from the shooter's eye is most of
      // what "you can see it is only a plate" was describing.
      ["discharge", makeDischargeTexture()],
    ] as const;
    const hard: string[] = [];
    for (const [name, texture] of cases) {
      const { width, height } = texture.image as { width: number; height: number };
      const data = texture.image.data as Uint8Array;
      let worst = 0;
      for (let x = 0; x < width; x++) {
        worst = Math.max(worst, alphaAt(data, width, x, 0), alphaAt(data, width, x, height - 1));
      }
      // The beam is deliberately opaque at its HEAD (u=1) — it is a round, not
      // a puff — so only its tail edge and its long edges are checked above.
      for (let y = 0; y < height; y++) {
        worst = Math.max(worst, alphaAt(data, width, 0, y));
        if (name !== "beam" && name !== "spark") {
          worst = Math.max(worst, alphaAt(data, width, width - 1, y));
        }
      }
      if (worst > 4) hard.push(`${name} ${worst}`);
    }
    expect(hard).toEqual([]);
  });

  test("the tracer is brightest at its head and dark at its tail", () => {
    const texture = makeTracerTexture();
    const { width, height } = texture.image as { width: number; height: number };
    const data = texture.image.data as Uint8Array;
    const mid = height >> 1;
    const tail = alphaAt(data, width, 1, mid);
    const head = alphaAt(data, width, width - 1, mid);
    expect(head).toBeGreaterThan(200);
    expect(tail).toBeLessThan(10);
    // And it is hotter at the head: the leading pixels run toward the muzzle
    // core white, not the tracer amber.
    const headBlue = data[(mid * width + width - 1) * 4 + 2]!;
    const tailBlue = data[(mid * width + width / 2) * 4 + 2]!;
    expect(headBlue).toBeGreaterThan(tailBlue);
  });

  /**
   * The chip is a bright fractured RIM around a dark hole. Drawn the other way
   * up — bright centre, dark edge — it reads as a splodge of paint, which is
   * what the flat quad it replaces was doing by having no structure at all.
   */
  /**
   * And the burn is the OPPOSITE shape, which is the whole point of it being a
   * second texture rather than the same one tinted. A chip is a bright rim
   * around a dark hole because a bullet removes material and the fresh edge
   * catches light; a scorch is a black core that eats light with a thin ember
   * edge. If this ever came out bright in the middle, a beam would be leaving
   * bullet holes again with extra steps.
   */
  test("the scorch is a dark core with a hot rim", () => {
    const texture = makeScorchTexture();
    const { width, height } = texture.image as { width: number; height: number };
    const data = texture.image.data as Uint8Array;
    const cx = width >> 1;
    const cy = height >> 1;
    const centreValue = data[(cy * width + cx) * 4]!;
    const centreAlpha = alphaAt(data, width, cx, cy);
    // Opaque and black in the middle: that is char.
    expect(centreValue).toBeLessThan(20);
    expect(centreAlpha).toBeGreaterThan(140);
    // And a hot ring out near the boundary of the burn.
    let rimValue = 0;
    for (let a = 0; a < 32; a++) {
      const t = (a / 32) * Math.PI * 2;
      const x = Math.round(cx + Math.cos(t) * width * 0.37);
      const y = Math.round(cy + Math.sin(t) * height * 0.37);
      rimValue = Math.max(rimValue, data[(y * width + x) * 4]!);
    }
    expect(rimValue).toBeGreaterThan(120);
  });

  test("the chip is a bright rim around a dark centre", () => {
    const texture = makeChipTexture();
    const { width, height } = texture.image as { width: number; height: number };
    const data = texture.image.data as Uint8Array;
    const cx = width >> 1;
    const cy = height >> 1;
    const centreValue = data[(cy * width + cx) * 4]!;
    // Brightest point on a ring at ~60% of the radius.
    let rimValue = 0;
    for (let a = 0; a < 16; a++) {
      const t = (a / 16) * Math.PI * 2;
      const x = Math.round(cx + Math.cos(t) * width * 0.3);
      const y = Math.round(cy + Math.sin(t) * height * 0.3);
      rimValue = Math.max(rimValue, data[(y * width + x) * 4]!);
    }
    expect(rimValue).toBeGreaterThan(centreValue * 2 + 20);
  });
});
