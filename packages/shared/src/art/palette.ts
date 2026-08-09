/**
 * The measured palette, as data.
 *
 * Every value in this file was computed from `reference/` with Pillow + NumPy
 * and is documented in `docs/art-direction.md`. CLAUDE.md: "Palette values in
 * docs/art-direction.md were **measured** from reference/ ... Do not substitute
 * your own hex values or 'adjust' them without re-measuring — the method is in
 * §10 of that doc." That method is now `tools/measure_reference.py`, and
 * `python3 tools/measure_reference.py --verify` re-derives §5's table from the
 * images. A hex in this file that the script cannot reproduce is a bug in this
 * file.
 *
 * Why this lives in `shared/` and not in `client/src/render/`: the colour budget
 * is checked in two places — the live readout in the game and the tests — and
 * CLAUDE.md's rule about a thing implemented twice diverging applies to a
 * measurement exactly as much as to a gameplay rule. `shared/` is the only
 * package both callers can reach without breaking a module boundary. Nothing in
 * here imports an engine; it is numbers.
 *
 * These are **authored** values for UI and for the accent layer. The world's
 * greys are not authored — §3's grade produces the ramp from luminance at
 * render time, and any per-asset tint is thrown away by it. See `grade.ts`.
 */

/**
 * The base ramp: a neutral luminance ladder with a split-tone applied, cool at
 * the bottom and warm at the top (art-direction §2).
 *
 * The ordering is meaningful — `RAMP_ORDER` walks it dark to light — and the
 * relative luminances are in `RAMP_LUMINANCE` so a caller that needs to pick
 * "the step nearest L" does not have to re-derive them.
 */
export const RAMP = {
  void: "#040506",
  pitch: "#0D0F11",
  slate: "#191C1E",
  iron: "#2C3033",
  gunmetal: "#454A4C",
  steel: "#666B6D",
  ash: "#929592",
  bone: "#C9C9BF",
  flare: "#F8F5E5",
} as const;

export type RampToken = keyof typeof RAMP;

/** Dark to light. */
export const RAMP_ORDER: readonly RampToken[] = [
  "void",
  "pitch",
  "slate",
  "iron",
  "gunmetal",
  "steel",
  "ash",
  "bone",
  "flare",
];

/**
 * The bottom of the ramp that is NOT separable, and must never carry meaning.
 *
 * art-direction §2: `void`→`pitch` is 1.06:1, `pitch`→`slate` is 1.12:1. After
 * dither and grain they are the same colour. CLAUDE.md states the rule —
 * "Never encode gameplay information in the difference between
 * void/pitch/slate" — and `palette.test.ts` asserts these three stay within the
 * threshold so that the rule keeps being true rather than merely being written
 * down. Treat everything below `iron` as silhouette.
 */
export const SILHOUETTE_BAND: readonly RampToken[] = ["void", "pitch", "slate"];

/** Below this contrast, two steps are the same colour once dithered. */
export const INSEPARABLE_BELOW = 1.3;

/** Lowest ramp step that can carry readable geometry (art-direction §2). */
export const READABLE_FLOOR: RampToken = "iron";

/**
 * The five accents. A sixth colour is a bug.
 *
 * CLAUDE.md: "Colour exists in exactly five places: muzzle flash, blood, player
 * names/squad indicators, gear accents, data cores." The five groups below are
 * those five places, and `ACCENT_GROUPS` is what the test counts.
 *
 * The muzzle flash is a THREE-STOP RAMP, not one colour. art-direction §4: "A
 * single-colour flash is the most common way this look fails." The press kit's
 * fire reads as hot rather than orange entirely because of the near-white core.
 */
export const ACCENT = {
  // 1 — muzzle flash (and the tracer it throws)
  muzzleCore: "#FFF6DC",
  muzzleMid: "#FFCE5B",
  muzzleOuter: "#B3781E",
  tracer: "#FFDF8C",

  // 2 — blood. Read the warning in art-direction §4 before using it for
  // anything load-bearing: `bloodFresh` is 1.13:1 against a mid-grey wall.
  bloodFresh: "#9E1C0B",
  bloodPool: "#4C1510",

  // 3 — player names and squad indicators. 1.07:1 against `ash`, so these
  // ALWAYS carry a void-side outline or a dark plate; never bare on a surface.
  teamCyan: "#48A6B4",
  teamOrange: "#C4703C",

  // 4 — gear accents. Deliberately drawn from the team hues rather than a new
  // pair: a fifth and sixth hue is exactly what the budget forbids.

  // 5 — data cores. PROPOSED, and the one accent with no grounding in any
  // supplied image — see `UNGROUNDED` below.
  coreGreen: "#5BE39A",
  coreGreenXray: "#1E5F42",
} as const;

export type AccentToken = keyof typeof ACCENT;

/**
 * The five places colour is allowed to be, as the test reads them.
 *
 * "Gear accents" has no tokens of its own on purpose: it reuses the team hues,
 * because a distinct pair for gear would be a sixth and seventh colour.
 */
export const ACCENT_GROUPS: Readonly<Record<string, readonly AccentToken[]>> = {
  muzzle: ["muzzleCore", "muzzleMid", "muzzleOuter", "tracer"],
  blood: ["bloodFresh", "bloodPool"],
  team: ["teamCyan", "teamOrange"],
  gear: [],
  cores: ["coreGreen", "coreGreenXray"],
};

/**
 * Accents invented rather than measured.
 *
 * art-direction §4 marks these PROPOSED: "no reference supplied". They are one
 * of the three things blocking M2 sign-off, and they are listed here so the
 * fact is reachable from code rather than only from a document — anything that
 * ships a core glow should be able to say it is running on an invented colour.
 */
export const UNGROUNDED: readonly AccentToken[] = ["coreGreen", "coreGreenXray"];

/**
 * Rarity without colour (art-direction §8).
 *
 * Three simultaneous channels — fill luminance, stroke weight, corner treatment
 * — because five distinguishable luminance steps in the slate→gunmetal band do
 * not exist. CLAUDE.md: "Loot rarity gets no hue." The adjacent-step separation
 * here is deliberately weak (1.13:1 on fill at the tightest); the frame geometry
 * does the work. This is settled now, before the item UI exists in M4, because
 * §8 says it has to be.
 */
export const RARITY = [
  { name: "common", fill: "#23282D", stroke: "#6E7276", weight: 1, corner: "brackets" },
  { name: "standard", fill: "#2B3136", stroke: "#8A8E90", weight: 1, corner: "frame" },
  { name: "rare", fill: "#333A40", stroke: "#A8AAA6", weight: 2, corner: "double" },
  { name: "prototype", fill: "#3D454B", stroke: "#CFCEC4", weight: 2, corner: "double+ticks" },
  { name: "blackbox", fill: "#474F56", stroke: "#E8E8D0", weight: 3, corner: "double+ticks+notch" },
] as const;

/**
 * The HUD's ground is pure black, NOT `void` (art-direction §9).
 *
 * 89.3% of `ui.jpg` is literally #000000. The distinction matters: the HUD is
 * not in the world, it is on glass in front of it, and the moment it uses a
 * world colour it starts to read as part of the scene.
 */
export const HUD_GROUND = "#000000";

/** Measured ink coverage of `ui.jpg`. Above ~6% the HUD is louder than the reference. */
export const HUD_INK_COVERAGE_TARGET = 0.046;
export const HUD_INK_COVERAGE_MAX = 0.06;

// ── conversions ───────────────────────────────────────────────────────────
// Kept here rather than in the renderer because the tests and the budget meter
// both need them and neither may import three.

/** `#RRGGBB` to three 0..1 sRGB components. */
export function hexToRgb(hex: string): [number, number, number] {
  const n = Number.parseInt(hex.slice(1), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

/** Three 0..1 sRGB components to `#RRGGBB`. */
export function rgbToHex(r: number, g: number, b: number): string {
  const to = (v: number) =>
    Math.max(0, Math.min(255, Math.round(v * 255)))
      .toString(16)
      .padStart(2, "0");
  return `#${to(r)}${to(g)}${to(b)}`.toUpperCase();
}

/** The sRGB transfer function, inverted. */
export function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/** WCAG relative luminance: linearise, then Rec.709 weights. */
export function relativeLuminance(hexOrRgb: string | [number, number, number]): number {
  const [r, g, b] = typeof hexOrRgb === "string" ? hexToRgb(hexOrRgb) : hexOrRgb;
  return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
}

/** WCAG contrast ratio, `(L₁+0.05)/(L₂+0.05)`. Order-independent. */
export function contrastRatio(
  a: string | [number, number, number],
  b: string | [number, number, number],
): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** Relative luminance of each ramp step, dark to light. */
export const RAMP_LUMINANCE: Readonly<Record<RampToken, number>> = Object.freeze(
  Object.fromEntries(RAMP_ORDER.map((t) => [t, relativeLuminance(RAMP[t])])) as Record<
    RampToken,
    number
  >,
);
