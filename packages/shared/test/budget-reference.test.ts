/**
 * The colour-budget metric, checked against the actual reference images.
 *
 * `budget.ts` explains why this file has to exist: the metric is implemented
 * twice — here in TypeScript for the runtime meter, and in Python in
 * `tools/measure_reference.py` for the document — because Bun cannot decode a
 * JPEG and docs/art-direction.md has to be checkable against its own sources.
 * CLAUDE.md is unambiguous that anything implemented twice will diverge, so the
 * two are pinned together here rather than trusted.
 *
 * The fixture is written by:
 *
 *     python3 tools/measure_reference.py --fixtures
 *
 * It carries a 96px-long-edge thumbnail of each reference image as raw RGB,
 * plus the share Python measured for those exact pixels. If this test fails,
 * one of the two implementations has moved and the fixture says which frames.
 *
 * The synthetic cases in `art.test.ts` prove the metric does what it says on
 * constructed input. This one proves it does it on photographs, which is the
 * only input that has ever surprised anyone.
 */

import { describe, expect, test } from "bun:test";
import { accentShare, budgetVerdict } from "../src/index.ts";
import fixture from "./fixtures/reference-frames.json" with { type: "json" };

interface Frame {
  width: number;
  height: number;
  /** base64 raw RGB, 3 bytes per pixel. */
  rgb: string;
  /** What tools/measure_reference.py measured for the thumbnail. */
  accentShare: number;
  /** What it measured for the full-resolution image — art-direction §5's table. */
  accentShareFullRes: number;
}

const FRAMES = fixture as unknown as Record<string, Frame>;

function pixels(frame: Frame): Uint8Array {
  return Uint8Array.from(atob(frame.rgb), (c) => c.charCodeAt(0));
}

describe("the metric agrees with the Python implementation", () => {
  for (const [name, frame] of Object.entries(FRAMES)) {
    test(name, () => {
      const px = pixels(frame);
      expect(px.length).toBe(frame.width * frame.height * 3);
      // Six decimal places: these are the same pixels and the same arithmetic,
      // so anything looser would be hiding a real difference in the definition.
      expect(accentShare(px, 3)).toBeCloseTo(frame.accentShare, 6);
    });
  }
});

describe("art-direction §5's verdicts survive the reduction", () => {
  /**
   * Thumbnailing blurs saturated pixels against their neighbours, so a
   * thumbnail always measures a little lower than the full image — the press
   * kit drops from 2.15% to 1.33%. What must NOT change is which side of the
   * budget each frame lands on, because that is the claim §5 actually makes.
   */
  const documented: [string, "within" | "over" | "fail"][] = [
    ["138165.webp", "within"],
    ["marathon-season-2-cinematic-trailer.webp", "within"],
    ["2026_Marathon_S2_Launch_Press_Kit_COMPRESSED_002.jpg", "within"],
    ["ghost in the shell bot.jpg", "within"],
    ["ui.jpg", "within"],
    ["Marathon.webp.fps.shooter.jpg", "fail"],
  ];

  for (const [name, verdict] of documented) {
    test(`${name} is "${verdict}"`, () => {
      const frame = FRAMES[name];
      expect(frame).toBeDefined();
      expect(budgetVerdict(accentShare(pixels(frame!), 3))).toBe(verdict);
      expect(budgetVerdict(frame!.accentShareFullRes)).toBe(verdict);
    });
  }

  /**
   * The counterexample has to stay a counterexample.
   *
   * art-direction §1 keeps `Marathon.webp.fps.shooter.jpg` in the folder
   * specifically as "the game we are explicitly not making", and §5 measures it
   * at 7.62% against a 5% hard fail. If the budget were ever loosened past this
   * image, the budget would no longer mean anything.
   */
  test("the counterexample stays outside the hard fail", () => {
    expect(FRAMES["Marathon.webp.fps.shooter.jpg"]!.accentShareFullRes).toBeGreaterThan(0.05);
  });

  /**
   * `ghost in the shell bot.jpg` measures saturation 0.000 across every pixel.
   * It is the purest statement of the look in the folder, and it is the floor
   * the game is aiming at rather than the budget.
   */
  test("the tonal reference is literally monochrome", () => {
    expect(accentShare(pixels(FRAMES["ghost in the shell bot.jpg"]!), 3)).toBe(0);
  });
});
