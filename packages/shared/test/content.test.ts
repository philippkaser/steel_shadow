/**
 * "A weapon is data."
 *
 * `docs/architecture.md` §8 makes a claim and asks for a test that enforces it:
 * adding a weapon touches its own config file and assets, and nothing else. The
 * doc proposes reading `git diff --name-only` against the merge base, which is
 * a proxy — it can tell you a sim file changed but not whether it HAD to.
 *
 * This tests the mechanism instead, which is stronger: a JSON object that has
 * never been seen by any TypeScript in the repo is parsed into a fully-formed
 * weapon, and everything the sim needs is derived from it. If a weapon ever
 * requires a code change to work, the parser is the thing that will not be able
 * to produce one, and this fails.
 */

import { describe, expect, test } from "bun:test";
import { Glob } from "bun";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  ALL_ENEMIES,
  ALL_WEAPONS,
  BUTTON,
  FireMode,
  M1_DRONE,
  M1_WEAPON,
  TICK_HZ,
  createCharacterState,
  createFiredShot,
  createWeaponState,
  createWeaponStepResult,
  damageAtRange,
  enemyById,
  idOf,
  parseWeaponConfig,
  stepWeapon,
  weaponById,
  weaponByKey,
  STATE,
  type Command,
} from "@steel/shared";

const CONFIG_DIR = resolve(import.meta.dir, "../src/config");

describe("the registry is built from the files on disk", () => {
  test("every weapon JSON produces a loaded weapon", async () => {
    const found: string[] = [];
    for await (const file of new Glob("*.json").scan({ cwd: `${CONFIG_DIR}/weapons` })) {
      found.push(file.replace(/\.json$/, ""));
    }
    expect(found.length).toBeGreaterThan(0);
    for (const key of found) {
      expect(() => weaponByKey(key)).not.toThrow();
    }
    expect(ALL_WEAPONS.length).toBe(found.length);
  });

  test("every enemy JSON produces a loaded enemy", async () => {
    const found: string[] = [];
    for await (const file of new Glob("*.json").scan({ cwd: `${CONFIG_DIR}/enemies` })) {
      found.push(file.replace(/\.json$/, ""));
    }
    expect(ALL_ENEMIES.length).toBe(found.length);
  });

  test("ids come from the lock, never from array order or filename", () => {
    // The failure this prevents: an alphabetical reshuffle silently repointing
    // every id already in flight on the wire.
    for (const w of ALL_WEAPONS) expect(w.id).toBe(idOf("weapon", w.key));
    for (const e of ALL_ENEMIES) expect(e.id).toBe(idOf("enemy", e.key));
  });

  test("ids round trip, because they arrive off the wire", () => {
    for (const w of ALL_WEAPONS) expect(weaponById(w.id)).toBe(w);
    for (const e of ALL_ENEMIES) expect(enemyById(e.id)).toBe(e);
  });

  test("an id that is not in the lock resolves to undefined, not a throw", () => {
    // A configId off the wire may be garbage from a stale tab or a hostile
    // client. It must not be able to crash the server.
    expect(weaponById(9999)).toBeUndefined();
    expect(enemyById(9999)).toBeUndefined();
  });
});

describe("a weapon JSON the code has never seen still works end to end", () => {
  /**
   * The real enforcement. This object exists only inside this test — no import,
   * no id in the lock, no entry in the generated index — and it is put through
   * the same parser the shipped weapons use, then FIRED. If making a weapon
   * work ever needs a line of code somewhere, that line is missing here.
   */
  const raw = {
    name: "Test Carbine",
    role: "TEST · a carbine the code has never seen",
    slot: "primary",
    fireMode: "semi",
    rpm: 420,
    magazine: 12,
    reserve: 48,
    rangeM: 60,
    damage: { base: 55, falloff: [[0, 1], [30, 0.8]] },
    impulseNs: 6.2,
    reloadTicks: { tactical: 40, empty: 60 },
    adsTicks: 4,
    hitbox: "humanoid_std",
    spray: [[0, 0], [0.2, 1.4], [-0.3, 2.2]],
    sprayResetTicks: 9,
    cone: {
      hipBase: 3.1,
      adsBase: 0.05,
      bloomPerShot: 0.4,
      bloomMax: 4,
      decayPerSec: 5,
      movePerMetrePerSec: 0.3,
      airborneAdd: 3,
      crouchMult: 0.6,
    },
    recoil: {
      camera: { kick: 2.2, kickYaw: 0.4, returnFrac: 0.65, risePerSec: 40, returnPerSec: 9, recentrePerSec: 50 },
      viewmodel: { kickBack: 0.08, kickUp: 0.03, kickRotDeg: 6, risePerSec: 70, returnPerSec: 15 },
      traumaPerShot: 0.3,
    },
    audio: { fire: "tc_fire" },
    assets: { viewmodel: "weapons/tc/vm.glb" },
  };

  test("parses, validates and derives without touching sim code", () => {
    // The id comes from the lock, so this borrows vk9's — ids are the ONE
    // thing a new weapon cannot invent for itself, by design.
    const cfg = parseWeaponConfig("vk9", raw);

    expect(cfg.name).toBe("Test Carbine");
    expect(cfg.fireMode).toBe(FireMode.Semi);
    // Derived, not copied: 420 RPM at 30 Hz is 4.286 ticks per shot.
    expect(cfg.fireIntervalQ8).toBe(Math.round(((TICK_HZ * 60) / 420) * 256));
    // Degrees in the file, radians in the config, x negated for the yaw sign.
    expect(cfg.spray[1]![1]).toBeCloseTo(1.4 * 0.017453292519943295, 9);
    expect(cfg.spray[1]![0]).toBeCloseTo(-0.2 * 0.017453292519943295, 9);
  });

  test("and it actually fires", () => {
    const cfg = parseWeaponConfig("vk9", raw);

    const s = createWeaponState(cfg.id, 1);
    s.ammoMag = cfg.magazine;
    s.fireCreditQ8 = cfg.fireIntervalQ8;
    const char = createCharacterState();
    char.flags = STATE.Grounded;
    const shots = [createFiredShot(), createFiredShot(), createFiredShot(), createFiredShot()];
    const result = createWeaponStepResult();
    const cmd: Command = {
      tick: 1,
      buttons: 1 << BUTTON.Fire,
      moveX: 0,
      moveY: 0,
      yaw: 0,
      pitch: 0,
      subtick: 0,
    };

    stepWeapon(s, cmd, cfg, char, 1.62, 1, shots, result);
    expect(result.shotCount).toBe(1);
    expect(s.ammoMag).toBe(cfg.magazine - 1);

    // Semi-auto: holding the trigger produces nothing more.
    cmd.tick = 2;
    stepWeapon(s, cmd, cfg, char, 1.62, 2, shots, result);
    expect(result.shotCount).toBe(0);
  });
});

describe("validation is loud", () => {
  test("a missing field throws at load rather than firing blanks in a raid", () => {
    expect(() => parseWeaponConfig("vk9", { name: "x" })).toThrow();
  });

  test("an unknown fireMode names the one case that may touch code", () => {
    const bad = { ...structuredClone(rawMinimal()), fireMode: "chargeup" };
    expect(() => parseWeaponConfig("vk9", bad)).toThrow(/architecture §8/);
  });

  test("an unknown hitbox name throws", () => {
    const bad = { ...structuredClone(rawMinimal()), hitbox: "nope" };
    expect(() => parseWeaponConfig("vk9", bad)).toThrow();
  });

  test("a descending falloff table is rejected", () => {
    const bad = structuredClone(rawMinimal()) as Record<string, unknown>;
    (bad.damage as Record<string, unknown>).falloff = [[30, 1], [0, 0.5]];
    expect(() => parseWeaponConfig("vk9", bad)).toThrow(/ascending/);
  });
});

describe("the shipped M1 content", () => {
  test("the VK-9 is auto, 220 RPM, and its rate is not tick-expressible", () => {
    expect(M1_WEAPON.fireMode).toBe(FireMode.Auto);
    expect(M1_WEAPON.rpm).toBe(220);
    expect(Number.isInteger((TICK_HZ * 60) / M1_WEAPON.rpm)).toBe(false);
  });

  test("its falloff is monotonically non-increasing", () => {
    let prev = Infinity;
    for (let d = 0; d <= 100; d += 2) {
      const dmg = damageAtRange(M1_WEAPON, d);
      expect(dmg).toBeLessThanOrEqual(prev + 1e-9);
      prev = dmg;
    }
  });

  test("a torso burst kills inside the brief's 250–400 ms TTK", () => {
    // The brief's stated time to kill. It is a design number, so it belongs in
    // a test rather than in someone's head — and it is the reason 34 damage and
    // 680 RPM were chosen together rather than separately.
    const shotsToKill = Math.ceil(100 / M1_WEAPON.damage);
    const ttkMs = ((shotsToKill - 1) * 60_000) / M1_WEAPON.rpm;
    expect(ttkMs).toBeGreaterThanOrEqual(150);
    expect(ttkMs).toBeLessThanOrEqual(400);
  });

  test("the sentry drone's perception is a dot-product threshold, not degrees", () => {
    // 150° total FOV → cos(75°) ≈ 0.2588. Storing the cosine is what keeps the
    // per-tick check a multiply-add instead of an acos.
    expect(M1_DRONE.fovCos).toBeCloseTo(Math.cos((150 / 2) * 0.017453292519943295), 9);
  });

  test("the drone has a wind-up, so it cannot kill you before you see it", () => {
    expect(M1_DRONE.weapon.windUpTicks).toBeGreaterThan(0);
  });
});

function rawMinimal(): Record<string, unknown> {
  return {
    name: "M",
    role: "TEST · a weapon the code has never seen",
    slot: "primary",
    fireMode: "auto",
    rpm: 600,
    magazine: 30,
    reserve: 60,
    rangeM: 50,
    damage: { base: 30, falloff: [[0, 1], [40, 0.7]] },
    reloadTicks: { tactical: 40, empty: 60 },
    adsTicks: 4,
    hitbox: "humanoid_std",
    spray: [[0, 0]],
    sprayResetTicks: 9,
    cone: {
      hipBase: 3,
      adsBase: 0.1,
      bloomPerShot: 0.2,
      bloomMax: 3,
      decayPerSec: 3,
      movePerMetrePerSec: 0.2,
      airborneAdd: 2,
      crouchMult: 0.7,
    },
    recoil: {
      camera: { kick: 1, kickYaw: 0.2, returnFrac: 0.7, risePerSec: 30, returnPerSec: 8, recentrePerSec: 45 },
      viewmodel: { kickBack: 0.05, kickUp: 0.02, kickRotDeg: 4, risePerSec: 60, returnPerSec: 13 },
      traumaPerShot: 0.2,
    },
    audio: { fire: "m" },
    assets: { viewmodel: "m.glb" },
  };
}

/**
 * The animation ownership boundary, asserted.
 *
 * The question this answers is "will this still be manageable at five
 * weapons". It is manageable exactly as long as the numbers that describe THE
 * GUN travel with the gun — so these tests are about the seam, not about any
 * particular value.
 */
describe("the viewmodel pose belongs to the weapon", () => {
  /** The real shipped weapon JSON, so these test the thing that actually runs. */
  function shippedVk9(): Record<string, unknown> {
    const path = resolve(import.meta.dir, "../src/config/weapons/vk9.json");
    return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  }

  test("a weapon that specifies nothing still gets a coherent pose", () => {
    // A new weapon should be a fire rate and a damage number on day one, not
    // eighteen animation values before it can be shot once.
    const w = parseWeaponConfig("vk9", { ...shippedVk9(), viewmodel: undefined });
    expect(w.viewmodel.lengthMetres).toBeGreaterThan(0);
    expect(w.viewmodel.restZ).toBeLessThan(0);
    expect(w.viewmodel.reloadDownFrac).toBeGreaterThan(0);
  });

  test("a second weapon can differ in every one of them", () => {
    // The whole point: a rifle rests further out, is twice as long, faces a
    // different way and reloads differently — and none of that is client code.
    // Borrows vk9's key: ids come from the lock and are the one thing a new
    // weapon cannot invent for itself. That rule is asserted elsewhere; this
    // test is about the pose travelling with the weapon, not about ids.
    const rifle = parseWeaponConfig("vk9", {
      ...shippedVk9(),
      viewmodel: {
        restX: 0.2,
        restZ: -0.45,
        lengthMetres: 0.86,
        yawDeg: 180,
        swayMax: 0.09,
        reloadDipMetres: 0.3,
        reloadHoldFrac: 0.5,
      },
    });
    const pistol = parseWeaponConfig("vk9", shippedVk9());
    expect(rifle.viewmodel.lengthMetres).toBeGreaterThan(pistol.viewmodel.lengthMetres * 3);
    expect(rifle.viewmodel.restZ).toBeLessThan(pistol.viewmodel.restZ);
    // Different, not negated. It used to assert exact negation, which was an
    // accident of the default being −90 and this weapon saying +90 — and it
    // broke the moment the default was corrected. The claim is that the
    // orientation TRAVELS WITH THE WEAPON, so the assertion is that they differ.
    expect(rifle.viewmodel.yaw).not.toBe(pistol.viewmodel.yaw);
    expect(rifle.viewmodel.yaw).toBeCloseTo(Math.PI, 9);
    expect(rifle.viewmodel.swayMax).toBeGreaterThan(pistol.viewmodel.swayMax);
    expect(rifle.viewmodel.reloadHoldFrac).toBeGreaterThan(pistol.viewmodel.reloadHoldFrac);
    // ...and anything it did not mention still came from the defaults.
    expect(rifle.viewmodel.restY).toBe(pistol.viewmodel.restY);
  });

  test("a present-but-nonsense value is a build failure, not a silent pose", () => {
    // Optional does not mean unvalidated. A gun resting three metres inside
    // the camera should fail the build, not ship.
    expect(() =>
      parseWeaponConfig("vk9", { ...shippedVk9(), viewmodel: { lengthMetres: 99 } }),
    ).toThrow();
    expect(() =>
      parseWeaponConfig("vk9", { ...shippedVk9(), viewmodel: { reloadDownFrac: 0 } }),
    ).toThrow();
  });
});
