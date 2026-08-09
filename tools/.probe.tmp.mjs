import { writeFileSync } from "node:fs";
import { chromium } from "playwright";
const OUT = process.env.OUT ?? "/tmp/claude-0/-home-user-steel-shadow/39bc868a-be43-5324-a577-ccf1c60d98f6/scratchpad/p2";
const browser = await chromium.launch({
  executablePath: "/opt/pw-browsers/chromium-1194/chrome-linux/chrome",
  args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"],
});
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
page.on("pageerror", (e) => console.log("PAGEERROR", e.message));
page.on("console", (m) => { if (m.type() === "error") console.log("CONSOLE", m.text()); });
await page.goto("http://localhost:3000/?debug=1&dev=1&hud=0", { waitUntil: "domcontentloaded", timeout: 60000 });
await page.waitForFunction(() => window.__steelPost !== undefined, { timeout: 60000 });
await page.waitForTimeout(4000);
const cmd = async (line) => {
  await page.keyboard.press("Backquote");
  await page.waitForSelector(".ss-console input", { timeout: 15000 });
  await page.focus(".ss-console input");
  await page.keyboard.type(line, { delay: 30 });
  await page.keyboard.press("Enter");
  await page.waitForTimeout(250);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(250);
};
await page.evaluate(() => { window.__steelPost.look.budget.enabled = true; window.__steelPost.look.budget.everyFrames = 1; });
await cmd("god");
await cmd(`tp ${process.env.STATION ?? "physics"}`);
if (process.env.WEAPON) await cmd(`give ${process.env.WEAPON}`);
await page.mouse.move(640, 360);
await page.mouse.click(640, 360);
await page.waitForTimeout(400);
if (process.env.WEAPON === "vk9") await page.keyboard.press("Digit2");
await page.mouse.move(640 + Number(process.env.YAW ?? 0), 360 + Number(process.env.PITCH ?? 0));
await page.waitForTimeout(600);
await page.mouse.down();
const shots = Number(process.env.SHOTS ?? 6);
const gap = Number(process.env.GAP ?? 180);
let peak = 0;
for (let i = 0; i < shots; i++) {
  await page.waitForTimeout(gap);
  writeFileSync(`${OUT}-${i}.png`, await page.screenshot());
  const st = await page.evaluate(() => ({
    a: window.__steelPost.pipeline.lastAccentShare,
    beam: window.__steel.effects.beams.filter((b) => b.active).length,
    charge: Math.round(window.__steel.local.chargeProgress * 100),
    marks: window.__steel.effects.impacts.filter((x) => x.active && x.hasDecal).length,
  }));
  console.log(i, JSON.stringify(st));
  peak = Math.max(peak, st.a ?? 0);
}
await page.mouse.up();
await page.waitForTimeout(1200);
writeFileSync(`${OUT}-after.png`, await page.screenshot());
console.log(JSON.stringify({
  peakAccentPct: (peak * 100).toFixed(3),
  ...(await page.evaluate(() => ({
    marks: window.__steel.effects.impacts.filter((i) => i.active && i.hasDecal).length,
    burns: window.__steel.effects.impacts.filter((i) => i.active && i.burn).length,
    arcs: window.__steel.effects.arcsSpawned,
  }))),
}));
await browser.close();
