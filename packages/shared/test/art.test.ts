/**
 * The palette, asserted.
 *
 * CLAUDE.md: "When a number can be measured, measure it. Adjectives are useless
 * in this project." These tests are docs/art-direction.md's tables, executable.
 * If someone "adjusts" a hex, the contrast table it belongs to fails here and
 * names the ratio that moved.
 */

import { describe, expect, test } from "bun:test";
import {
  ACCENT,
  ACCENT_BUDGET,
  ACCENT_GROUPS,
  ACCENT_HARD_FAIL,
  HUD_GROUND,
  INSEPARABLE_BELOW,
  POP_SATURATION,
  POP_VALUE,
  RAMP,
  RAMP_LUMINANCE,
  RAMP_ORDER,
  RARITY,
  SHADOW_TINT,
  HIGH_TINT,
  SILHOUETTE_BAND,
  UNGROUNDED,
  accentShare,
  budgetVerdict,
  contrastRatio,
  grade,
  gradeMix,
  hexToRgb,
  linearLuma,
  relativeLuminance,
  rgbToHex,
} from "../src/index.ts";

/**
 * Assert a measured value reproduces a documented one to within a relative
 * tolerance.
 *
 * Not `toBeCloseTo`: that is an ABSOLUTE tolerance, which is meaningless across
 * a table spanning 0.0015 to 18.69 — the same epsilon is either vacuous at the
 * top or unsatisfiable at the bottom. 1% is tight enough to catch a substituted
 * hex (the nearest ramp step is 6% away at the tightest) and loose enough to
 * absorb the rounding actually present in the document: art-direction §2 quotes
 * `ash` at 0.2953 where the hex gives 0.29681, and `flare` vs `void` at 18.69
 * where it gives 18.63. Those are the document's own rounding, not drift.
 *
 * 2% rather than 1% because of one entry: `void` is quoted at 0.0015 for a true
 * 0.001475, and two significant figures on a number that small is a 1.7%
 * rounding before anyone has done anything wrong. It is still an extremely
 * tight net — adjacent ramp steps differ by more than 100% in luminance, so a
 * hex substituted for its neighbour misses by fifty times this tolerance.
 * `python3 tools/measure_reference.py` is the source these are checked against.
 */
function expectWithin(got: number, expected: number, relTol = 0.02): void {
  expect(Math.abs(got - expected) / Math.abs(expected)).toBeLessThan(relTol);
}

/** art-direction §2's measured luminance column. */
const DOCUMENTED_LUMINANCE: Record<string, number> = {
  void: 0.0015,
  pitch: 0.0047,
  slate: 0.0112,
  iron: 0.029,
  gunmetal: 0.0664,
  steel: 0.1447,
  ash: 0.2953,
  bone: 0.5799,
  flare: 0.9123,
};

/** art-direction §2's "contrast vs void" column. */
const DOCUMENTED_VS_VOID: Record<string, number> = {
  void: 1.0,
  pitch: 1.06,
  slate: 1.19,
  iron: 1.53,
  gunmetal: 2.26,
  steel: 3.78,
  ash: 6.71,
  bone: 12.24,
  flare: 18.69,
};

/** art-direction §2's adjacent-step table. */
const DOCUMENTED_ADJACENT: [string, string, number][] = [
  ["void", "pitch", 1.06],
  ["pitch", "slate", 1.12],
  ["slate", "iron", 1.29],
  ["iron", "gunmetal", 1.47],
  ["gunmetal", "steel", 1.67],
  ["steel", "ash", 1.77],
  ["ash", "bone", 1.82],
  ["bone", "flare", 1.53],
];

describe("the ramp", () => {
  test("every step reproduces its documented relative luminance", () => {
    for (const token of RAMP_ORDER) {
      expectWithin(RAMP_LUMINANCE[token]!, DOCUMENTED_LUMINANCE[token]!);
    }
  });

  test("every step reproduces its documented contrast against void", () => {
    for (const token of RAMP_ORDER) {
      expectWithin(contrastRatio(RAMP[token], RAMP.void), DOCUMENTED_VS_VOID[token]!);
    }
  });

  test("adjacent steps reproduce the documented ladder", () => {
    for (const [a, b, expected] of DOCUMENTED_ADJACENT) {
      expectWithin(
        contrastRatio(RAMP[a as keyof typeof RAMP], RAMP[b as keyof typeof RAMP]),
        expected,
      );
    }
  });

  test("is monotonically brighter, dark to light", () => {
    for (let i = 1; i < RAMP_ORDER.length; i++) {
      expect(RAMP_LUMINANCE[RAMP_ORDER[i]!]).toBeGreaterThan(RAMP_LUMINANCE[RAMP_ORDER[i - 1]!]!);
    }
  });

  /**
   * The rule CLAUDE.md states in prose, as an assertion.
   *
   * "Never encode gameplay information in the difference between
   * void/pitch/slate — they are <1.3:1 apart and identical after dither."
   * This test is what makes that checkable: if someone lifts the black point so
   * a player can see into a corner, these three separate and the test fails,
   * which is the moment to put a motivated light there instead.
   */
  test("the silhouette band stays inseparable", () => {
    for (let i = 1; i < SILHOUETTE_BAND.length; i++) {
      const ratio = contrastRatio(RAMP[SILHOUETTE_BAND[i]!], RAMP[SILHOUETTE_BAND[i - 1]!]);
      expect(ratio).toBeLessThan(INSEPARABLE_BELOW);
    }
    // And the whole band, end to end, is still not a usable separation channel.
    expect(contrastRatio(RAMP.slate, RAMP.void)).toBeLessThan(INSEPARABLE_BELOW);
  });
});

describe("the accents", () => {
  /** art-direction §4's measured relative-luminance column. */
  test("reproduce their documented luminance", () => {
    const documented: [string, number][] = [
      [ACCENT.muzzleCore, 0.923],
      [ACCENT.muzzleMid, 0.662],
      [ACCENT.muzzleOuter, 0.231],
      [ACCENT.tracer, 0.759],
      [ACCENT.bloodFresh, 0.081],
      [ACCENT.bloodPool, 0.021],
      [ACCENT.teamCyan, 0.32],
      [ACCENT.teamOrange, 0.237],
      [ACCENT.coreGreen, 0.595],
      [ACCENT.coreGreenXray, 0.089],
    ];
    for (const [hex, expected] of documented) {
      expect(relativeLuminance(hex)).toBeCloseTo(expected, 2);
    }
  });

  test("there are exactly five places colour is allowed to be", () => {
    expect(Object.keys(ACCENT_GROUPS)).toHaveLength(5);
  });

  test("every accent token belongs to exactly one group — a sixth colour is a bug", () => {
    const grouped = Object.values(ACCENT_GROUPS).flat();
    expect(new Set(grouped).size).toBe(grouped.length);
    expect(new Set(grouped)).toEqual(new Set(Object.keys(ACCENT) as (keyof typeof ACCENT)[]));
  });

  /**
   * The warning in art-direction §4, kept true.
   *
   * Blood is 1.13:1 against `gunmetal`. CLAUDE.md: "It is never the only channel
   * for 'you hit someone' — the hitmarker and audio ping carry that." If someone
   * ever brightens blood to "fix" its visibility, this fails and the fix is
   * wrong: the reference's blood is dark and the hit feedback lives elsewhere.
   */
  test("blood is still invisible in value, as documented", () => {
    expect(contrastRatio(ACCENT.bloodFresh, RAMP.gunmetal)).toBeCloseTo(1.13, 1);
    expect(contrastRatio(ACCENT.bloodPool, RAMP.iron)).toBeCloseTo(1.11, 1);
  });

  /**
   * Team colours cannot sit as bare text on a lit surface (§4).
   *
   * 1.07:1 against `ash` is the whole reason nameplates carry a void-side
   * outline. The outline is what has to be checked in the HUD; this asserts the
   * premise that makes it mandatory.
   */
  test("team colours are unreadable against ash without an outline", () => {
    expect(contrastRatio(ACCENT.teamCyan, RAMP.ash)).toBeLessThan(1.15);
    expect(contrastRatio(ACCENT.teamOrange, RAMP.ash)).toBeLessThan(1.3);
    // ...and the outline they must carry does work.
    expect(contrastRatio(ACCENT.teamCyan, RAMP.void)).toBeGreaterThan(5);
  });

  test("the muzzle flash is a three-stop ramp, not one colour", () => {
    const core = relativeLuminance(ACCENT.muzzleCore);
    const mid = relativeLuminance(ACCENT.muzzleMid);
    const outer = relativeLuminance(ACCENT.muzzleOuter);
    expect(core).toBeGreaterThan(mid);
    expect(mid).toBeGreaterThan(outer);
    // Each stop is a real step apart, or it is one colour with noise on it.
    expect(contrastRatio(ACCENT.muzzleCore, ACCENT.muzzleOuter)).toBeGreaterThan(3);
  });

  test("the only ungrounded accents are the data cores", () => {
    expect(UNGROUNDED).toEqual(["coreGreen", "coreGreenXray"]);
  });
});

describe("rarity", () => {
  /**
   * "Loot rarity gets no hue" (CLAUDE.md), asserted with the budget's own metric.
   *
   * Deliberately not a saturation threshold picked for this test: a rarity
   * swatch must not count as an accent pixel under the exact definition the
   * colour budget enforces, because a stash grid full of tiles that each spent
   * a little of the 3% is precisely how the budget gets quietly exceeded. The
   * swatches DO carry the ramp's split-tone — the dark fills are cool and the
   * bright strokes are warm — and that is inherited tint, not hue.
   */
  test("carries no hue — no swatch counts as an accent pixel", () => {
    for (const r of RARITY) {
      for (const hex of [r.fill, r.stroke]) {
        const [red, green, blue] = hexToRgb(hex);
        const px = new Uint8Array([
          Math.round(red * 255),
          Math.round(green * 255),
          Math.round(blue * 255),
        ]);
        expect(accentShare(px, 3)).toBe(0);
      }
    }
  });

  test("follows the ramp's split-tone: dark fills cool, bright strokes warm", () => {
    for (const r of RARITY) {
      const [fr, , fb] = hexToRgb(r.fill);
      expect(fb).toBeGreaterThan(fr); // every fill is below the crossover
    }
    // The brightest strokes have crossed into the warm half, exactly as §3's
    // grade would put them. `common`'s stroke is still cool, which is the
    // crossover being where the grade says it is rather than at either end.
    const [br, , bb] = hexToRgb(RARITY[RARITY.length - 1]!.stroke);
    expect(br).toBeGreaterThan(bb);
  });

  test("fill and stroke both climb monotonically", () => {
    for (let i = 1; i < RARITY.length; i++) {
      expect(relativeLuminance(RARITY[i]!.fill)).toBeGreaterThan(
        relativeLuminance(RARITY[i - 1]!.fill),
      );
      expect(relativeLuminance(RARITY[i]!.stroke)).toBeGreaterThan(
        relativeLuminance(RARITY[i - 1]!.stroke),
      );
    }
  });

  /**
   * §8's central claim: a tile in isolation does not communicate rarity.
   *
   * The tightest adjacent fill separation is 1.13:1, which is invisible without
   * a neighbour. That is deliberate, so the test asserts it stays weak — if it
   * ever gets strong, someone has started encoding rarity in luminance and the
   * frame geometry has quietly stopped being the channel that carries it.
   */
  test("adjacent fills stay deliberately weak", () => {
    let tightest = Infinity;
    for (let i = 1; i < RARITY.length; i++) {
      tightest = Math.min(tightest, contrastRatio(RARITY[i]!.fill, RARITY[i - 1]!.fill));
    }
    expect(tightest).toBeCloseTo(1.13, 1);
    expect(tightest).toBeLessThan(INSEPARABLE_BELOW);
  });

  test("stroke weight and corner treatment are the channels that actually separate", () => {
    expect(new Set(RARITY.map((r) => r.corner)).size).toBe(RARITY.length);
    expect(RARITY[0]!.weight).toBeLessThan(RARITY[RARITY.length - 1]!.weight);
  });
});

describe("the grade", () => {
  test("is monotonic in luminance", () => {
    let last = -1;
    for (let i = 0; i <= 64; i++) {
      const v = i / 64;
      const [r, g, b] = grade(v, v, v);
      const out = linearLuma(r, g, b);
      expect(out).toBeGreaterThanOrEqual(last);
      last = out;
    }
  });

  /**
   * The split-tone's entire claim, measured the same way art-direction §1
   * measured it in the references: R−B.
   *
   * `138165.webp` has R−B = −11 in mids and the press kit's highlights are warm.
   * A grade that did not reverse that sign across the range would not be a
   * split-tone, it would be a tint.
   */
  test("shadows come out cool and highlights come out warm", () => {
    const shadow = grade(0.02, 0.02, 0.02);
    const highlight = grade(0.92, 0.92, 0.92);
    expect(shadow[0] - shadow[2]).toBeLessThan(0);
    expect(highlight[0] - highlight[2]).toBeGreaterThan(0);
  });

  test("discards chroma — two colours of equal luminance grade identically", () => {
    // A saturated red and a grey of the same linear luma. §3: albedo is thrown
    // away here, which is why accents must bypass the grade rather than be
    // painted brighter.
    const luma = linearLuma(0.6, 0.1, 0.1);
    const a = grade(0.6, 0.1, 0.1);
    const b = grade(luma, luma, luma);
    for (let i = 0; i < 3; i++) expect(a[i]!).toBeCloseTo(b[i]!, 6);
  });

  test("stays in range across the whole input domain", () => {
    for (let i = 0; i <= 32; i++) {
      for (const [r, g, b] of [
        [i / 32, 0, 0],
        [0, i / 32, 0],
        [0, 0, i / 32],
        [i / 32, i / 32, i / 32],
      ] as const) {
        for (const c of grade(r, g, b)) {
          expect(c).toBeGreaterThanOrEqual(0);
          expect(c).toBeLessThanOrEqual(1.2);
        }
      }
    }
  });

  test("the crossover is perceptual, not linear", () => {
    // Mid-grey in perceptual terms is ~0.22 linear. If the crossover were
    // linear, the mix at that point would be near zero and the warm tint would
    // only ever land on speculars.
    expect(gradeMix(0.216)).toBeGreaterThan(0.35);
    expect(gradeMix(0)).toBe(0);
    expect(gradeMix(1)).toBe(1);
  });

  test("both tints are the six numbers §3 says they are", () => {
    expect(SHADOW_TINT).toHaveLength(3);
    expect(HIGH_TINT).toHaveLength(3);
    // Cool means blue-heavy, warm means red-heavy. The premise of the whole file.
    expect(SHADOW_TINT[2]).toBeGreaterThan(SHADOW_TINT[0]);
    expect(HIGH_TINT[0]).toBeGreaterThan(HIGH_TINT[2]);
  });
});

describe("the colour budget", () => {
  test("thresholds are §5's", () => {
    expect(ACCENT_BUDGET).toBe(0.03);
    expect(ACCENT_HARD_FAIL).toBe(0.05);
    expect(POP_SATURATION).toBe(0.45);
    expect(POP_VALUE).toBe(0.45);
  });

  test("counts a fully saturated frame as entirely accent", () => {
    const px = new Uint8Array(64 * 4);
    for (let i = 0; i < 64; i++) px[i * 4] = 255; // pure red, S=1 V=1
    expect(accentShare(px)).toBe(1);
  });

  test("counts a monochrome frame as no accent at any brightness", () => {
    const px = new Uint8Array(256 * 4);
    for (let i = 0; i < 256; i++) {
      px[i * 4] = i;
      px[i * 4 + 1] = i;
      px[i * 4 + 2] = i;
    }
    expect(accentShare(px)).toBe(0);
  });

  /**
   * The reason the metric is S AND V rather than S alone.
   *
   * Blood pooled in the dark is fully saturated and must NOT count, or the look
   * fails a frame for having blood on the floor — which art-direction §4
   * measures at luminance 0.021 and expects to be invisible anyway.
   */
  test("a dark saturated pixel is a shadow with a hue, not colour pop", () => {
    const [r, g, b] = hexToRgb(ACCENT.bloodPool);
    const px = new Uint8Array([r * 255, g * 255, b * 255, 255]);
    expect(accentShare(px)).toBe(0);
  });

  test("half a frame of muzzle flash is half a frame of accent", () => {
    const px = new Uint8Array(100 * 4);
    const [r, g, b] = hexToRgb(ACCENT.muzzleMid);
    for (let i = 0; i < 50; i++) {
      px[i * 4] = Math.round(r * 255);
      px[i * 4 + 1] = Math.round(g * 255);
      px[i * 4 + 2] = Math.round(b * 255);
    }
    expect(accentShare(px)).toBeCloseTo(0.5, 6);
  });

  test("stride 3 and stride 4 agree on the same pixels", () => {
    const rgb = new Uint8Array(30);
    const rgba = new Uint8Array(40);
    for (let i = 0; i < 10; i++) {
      const v = i < 4 ? 255 : 40;
      rgb[i * 3] = v;
      rgba[i * 4] = v;
      rgba[i * 4 + 3] = 255;
    }
    expect(accentShare(rgb, 3)).toBe(accentShare(rgba, 4));
  });

  test("rejects a stride it cannot interpret rather than guessing", () => {
    expect(() => accentShare(new Uint8Array(12), 2 as unknown as 3)).toThrow();
  });

  test("verdicts split at the two documented thresholds", () => {
    expect(budgetVerdict(0.0261)).toBe("within"); // the trailer
    expect(budgetVerdict(0.0205)).toBe("within"); // the press kit
    expect(budgetVerdict(0.04)).toBe("over");
    expect(budgetVerdict(0.0762)).toBe("fail"); // the counterexample
  });
});

describe("conversions", () => {
  test("hex round-trips", () => {
    for (const hex of Object.values(RAMP)) {
      const [r, g, b] = hexToRgb(hex);
      expect(rgbToHex(r, g, b)).toBe(hex.toUpperCase());
    }
  });

  test("the HUD ground is pure black, not void", () => {
    expect(HUD_GROUND).toBe("#000000");
    expect(HUD_GROUND).not.toBe(RAMP.void);
    expect(relativeLuminance(HUD_GROUND)).toBe(0);
  });
});
