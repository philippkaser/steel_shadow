/**
 * The architectural rules, as tests.
 *
 * CLAUDE.md says several of these "should be CI checks — until those exist,
 * they are on you". Running them from the test suite means they are no longer
 * on anyone.
 */

import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");

async function runTool(...args: string[]): Promise<{ code: number; output: string }> {
  const proc = Bun.spawn({
    cmd: ["bun", "run", resolve(ROOT, args[0]!), ...args.slice(1)],
    cwd: ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const code = await proc.exited;
  return { code, output: stdout + stderr };
}

describe("architecture checks", () => {
  test("module boundaries hold", async () => {
    const { code, output } = await runTool("tools/check-boundaries.ts");
    expect(output).not.toContain("violation");
    expect(code).toBe(0);
  }, 30000);

  test("config ids are consistent and append-only", async () => {
    const { code, output } = await runTool("tools/config-lock.ts", "--verify");
    expect(output).toContain("append-only");
    expect(code).toBe(0);
  }, 30000);

  test("snapshot bandwidth is inside the budget", async () => {
    const { code, output } = await runTool("tools/protocol-size.ts");
    expect(output).not.toContain("FAILED");
    expect(code).toBe(0);
  }, 30000);
});
