/**
 * Measure a frame the GAME rendered, with the same metric that measured the
 * references.
 *
 * art-direction §5 asks for two things: a live readout of colour-target
 * coverage, and "a CI check that renders the greybox map from a fixed set of
 * camera positions and asserts the budget". The live readout is in the
 * pipeline. This is the other half — it drives a real browser, teleports to
 * fixed dev-room stations, captures the CANVAS ONLY, and reports the tonal
 * statistics §1 and §5 quote for the reference images.
 *
 * The page is loaded with `?hud=0`, so what is captured is the world and
 * nothing else. The HUD is DOM drawn on glass in front of the frame
 * (art-direction §9); leaving it on would measure its ink as part of the
 * world's colour budget. An element screenshot does NOT solve this — an
 * overlay above the canvas is still composited into it — which is why the
 * client has the flag at all.
 *
 *     bun run check:frame     # against a running `bun run dev`
 *
 * The captured PNGs are left in $STEEL_SHOT_DIR (default /tmp/steel-frames)
 * alongside a manifest of what the pipeline itself measured, so a frame that
 * fails the budget can be looked at rather than only reported.
 *
 * Why this is not in `bun run check`: it needs a browser, a GPU (or
 * SwiftShader) and a live server, which is a different class of dependency from
 * the four checks that run on every commit. It is a tool you run when you have
 * changed the look, which is what CLAUDE.md's "Check the perf HUD after any
 * rendering or particle change" is asking for in the first place.
 *
 * The numbers it prints are compared against docs/art-direction.md §1's table
 * for the references, so "is this frame in the right place tonally" has an
 * answer that is not an adjective.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { chromium } from "playwright";
import { mapByName } from "../packages/shared/src/index.ts";

const URL_BASE = process.env.STEEL_URL ?? "http://localhost:3000";
const OUT = process.env.STEEL_SHOT_DIR ?? "/tmp/steel-frames";

/**
 * Fixed camera positions. The dev room's stations are already a fixed set of
 * viewpoints chosen to show different things, and they are reachable by a dev
 * teleport, so the "fixed set of camera positions" §5 asks for is free.
 *
 * Driven through the dev CONSOLE by name rather than by a key binding. That is
 * not incidental: the panel's teleports were bound to bare digits, the digits
 * became weapon slots, and a dev key that also swaps the gun makes the frame
 * this tool is about to measure untrue. Names also survive a station being
 * reordered, which an index does not.
 */
const MAP = process.env.STEEL_FRAME_MAP ?? "dev_room";
const STATIONS = (mapByName(MAP).stations ?? []).map((s) => s.name);
if (STATIONS.length === 0) {
  console.error(`map "${MAP}" declares no stations to measure from`);
  process.exit(1);
}

const browser = await chromium.launch({
  executablePath: process.env.STEEL_CHROMIUM ?? "/opt/pw-browsers/chromium-1194/chrome-linux/chrome",
  args: [
    "--use-gl=angle",
    "--use-angle=swiftshader",
    "--enable-unsafe-swiftshader",
    "--ignore-gpu-blocklist",
  ],
});

const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
page.on("console", (m) => {
  if (m.type() === "error" || m.type() === "warning") errors.push(`[${m.type()}] ${m.text()}`);
});

await page.goto(`${URL_BASE}/?debug=1&dev=1&hud=0`, { waitUntil: "domcontentloaded", timeout: 60000 });
await page.waitForFunction(() => window.__steelPost !== undefined, { timeout: 60000 });
// Let the handshake land and the interpolation buffer fill.
await page.waitForTimeout(4000);

const caps = await page.evaluate(() => {
  const { pipeline } = window.__steelPost;
  return {
    halfFloat: pipeline.capabilities.halfFloatTargets,
    hdrType: pipeline.capabilities.hdrTypeName,
    notes: pipeline.capabilities.notes,
    internal: [pipeline.internalWidth, pipeline.internalHeight],
    exactDivision: pipeline.exactDivision,
  };
});

// The meter is off by default because it stalls the pipeline; this is exactly
// the case it exists for, so turn it on and read every frame.
await page.evaluate(() => {
  window.__steelPost.look.budget.enabled = true;
  window.__steelPost.look.budget.everyFrames = 1;
});

// The PNGs are always written: they are the input the measurement runs on,
// not a debugging extra.
mkdirSync(OUT, { recursive: true });

/**
 * Run one console command.
 *
 * Backquote opens, the line is typed, enter runs it, escape closes. The console
 * swallows every key while open, so nothing here can reach the game by
 * accident — which is the property that makes it safe to drive a measurement
 * with.
 */
async function console_(page, line) {
  await page.keyboard.press("Backquote");
  // WAIT FOR THE FIELD, don't sleep at it. The console focuses its input in a
  // `requestAnimationFrame` after the render that mounts it, and this browser
  // is running on SwiftShader at single-digit frame rates — one frame is over
  // 100 ms, so a fixed 120 ms wait was a coin toss and every character of
  // `tp range` went to the document instead. A keystroke that lands nowhere
  // raises nothing, which is why the stations quietly stopped moving.
  await page.waitForSelector(".ss-console input", { timeout: 15000 });
  await page.focus(".ss-console input");
  await page.keyboard.type(line, { delay: 30 });
  await page.keyboard.press("Enter");
  await page.waitForTimeout(200);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(200);
}

// Onto the map being measured, if it is not the one the server started on.
// Hardcoding the dev room was fine while it was the only map with stations;
// M3 added one whose whole point is that it looks different, and a look check
// that can only see the room the tooling lives in is a look check for the
// tooling. Same rule as `S_WELCOME.mapId`: nothing hardcodes which map it is on.
await console_(page, `map ${MAP}`);
await page.waitForTimeout(2500);
// God mode, because a raid map SHOOTS BACK. The dev room does not, so this was
// never needed until M3 — and the failure was quiet in the worst way: the
// tester died somewhere around the sixth station, every later capture was of a
// corpse's camera, and the only symptom was the firing capture reporting that
// it had fired no rounds. What is being measured here is the LOOK, and being
// killed by a vault guard is noise in that measurement.
await console_(page, "god");

const rows = [];
for (const station of STATIONS) {
  await console_(page, `tp ${station}`);
  await page.waitForTimeout(1200);

  const canvas = await page.$("canvas");
  writeFileSync(`${OUT}/${station}.png`, await canvas.screenshot());

  // The share the PIPELINE measured, from its own readback of the composite.
  const measured = await page.evaluate(() => window.__steelPost.pipeline.lastAccentShare);

  // The canvas pixels are measured from the PNG, NOT with drawImage in the
  // page. The WebGL context is created without `preserveDrawingBuffer`, so by
  // the time script runs the drawing buffer has been presented and cleared —
  // `drawImage` returns a fully black image and every statistic computed from
  // it is a confident zero. Playwright's own capture reads the composited
  // surface and does see the frame.
  rows.push({ station, measured, file: `${station}.png` });
}

// One frame WITH the gun firing. Everything above measures a still room, and a
// still room has no accents in it at all — a colour budget that is only ever
// checked against frames with no colour in them is not checking anything. This
// is the frame the 3% is actually about.
// God and the range station BEFORE pointer lock: the console releases the
// pointer when it opens, so doing it the other way round would drop the lock
// the firing frame needs.
await console_(page, "god"); // or the drones win before a shot lands
await console_(page, "tp range");
await page.mouse.click(640, 360); // pointer lock — firing needs it
await page.waitForTimeout(400);
await page.waitForTimeout(1200);

const ammoBefore = await page.evaluate(() => window.__steel.local.ammoMag);
await page.mouse.down();

// Capture a BURST and keep the worst frame, not one sample of it.
//
// The budget in art-direction §5 is per-frame — "Fail the frame above 5%" — so
// the number that matters is the peak, not the average. And the muzzle flash
// lives 45 ms and shrinks quadratically over that, so a single screenshot taken
// at an arbitrary instant during sustained fire usually catches it at a few
// pixels or not at all. The first version of this took one frame and reported
// 0.00%, which was true of that frame and told you nothing about the gun.
const burst = [];
for (let i = 0; i < 10; i++) {
  await page.waitForTimeout(90);
  const canvas = await page.$("canvas");
  burst.push({
    png: await canvas.screenshot(),
    measured: await page.evaluate(() => window.__steelPost.pipeline.lastAccentShare),
  });
}
const ammoAfter = await page.evaluate(() => window.__steel.local.ammoMag);
await page.mouse.up();

{
  /**
   * EVERY frame of the burst is measured, not a chosen one.
   *
   * The first version kept the frame with the highest accent share. That works
   * only while the shares differ — and they do not: the muzzle flash's core is
   * pushed to near-white by design (art-direction §4), so it is bright without
   * being SATURATED and every frame of a burst ties at 0.00%. The "peak" was
   * therefore always frame zero, and the reported numbers moved with whether a
   * flash happened to be live on that one frame rather than with the tuning.
   *
   * art-direction §5's budget is per-frame anyway — "Fail the frame above 5%" —
   * so measuring all of them is both stronger and simpler than picking one.
   */
  const fired = ammoBefore - ammoAfter;
  if (fired <= 0) {
    errors.push(`firing capture fired no rounds (mag ${ammoBefore} -> ${ammoAfter})`);
  }
  for (let i = 0; i < burst.length; i++) {
    const file = `firing-${String(i).padStart(2, "0")}.png`;
    writeFileSync(`${OUT}/${file}`, burst[i].png);
    rows.push({ station: `firing ${i}`, measured: burst[i].measured, file, roundsFired: fired });
  }
}

await browser.close();

writeFileSync(
  `${OUT}/manifest.json`,
  JSON.stringify({ capabilities: caps, rows, errors }, null, 2),
);

// The pixels are measured by tools/measure_reference.py --frames, which is the
// SAME implementation that measured the reference images and is pinned to the
// TypeScript one by packages/shared/test/budget-reference.test.ts. Three
// callers, one definition of what an accent pixel is.
const { spawnSync } = await import("node:child_process");
const measured = spawnSync("python3", ["tools/measure_reference.py", "--frames", OUT], {
  stdio: "inherit",
});
process.exit(measured.status ?? 1);
