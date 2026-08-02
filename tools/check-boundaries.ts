#!/usr/bin/env bun
/**
 * Module-boundary check.
 *
 * These are the rules that get violated by accident, at 2am, by someone who
 * just needs one import. CLAUDE.md says they are "on you" until CI exists.
 * This is CI existing.
 *
 * Rules (docs/architecture.md §1):
 *  1. shared imports nothing from the other packages, and no engine/runtime deps
 *  2. client never imports from server-raid or server-meta
 *  3. server-raid never imports a database driver
 *  4. server-* never import from client
 *  5. ONLY client/src/render and client/src/ui may import three, @react-three/*,
 *     react or react-dom — this is what mechanically enforces "React is a view
 *     layer". The game loop physically cannot call setState if it cannot import
 *     React.
 */

import { Glob } from "bun";
import { relative, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");

interface Violation {
  file: string;
  line: number;
  spec: string;
  rule: string;
}

const DB_DRIVERS = [
  "bun:sqlite",
  "pg",
  "postgres",
  "mysql",
  "mysql2",
  "sqlite3",
  "better-sqlite3",
  "drizzle-orm",
  "prisma",
  "@prisma/client",
  "knex",
  "mongodb",
  "redis",
  "ioredis",
];

const VIEW_ONLY = ["three", "react", "react-dom", "@react-three/fiber", "@react-three/drei", "leva"];

/** Bare module specifier of an import, or null for a non-import line. */
const IMPORT_RE =
  /^\s*(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|^\s*import\s*['"]([^'"]+)['"]|(?:^|[^\w.])import\s*\(\s*['"]([^'"]+)['"]\s*\)/;

function packageOf(spec: string): string {
  if (spec.startsWith("@")) return spec.split("/").slice(0, 2).join("/");
  return spec.split("/")[0]!;
}

async function filesUnder(dir: string): Promise<string[]> {
  const glob = new Glob("**/*.{ts,tsx}");
  const out: string[] = [];
  for await (const file of glob.scan({ cwd: dir, absolute: true })) {
    if (file.includes("node_modules")) continue;
    out.push(file);
  }
  return out;
}

function importsIn(source: string): { spec: string; line: number }[] {
  const out: { spec: string; line: number }[] = [];
  const lines = source.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = IMPORT_RE.exec(lines[i]!);
    if (m === null) continue;
    const spec = m[1] ?? m[2] ?? m[3];
    if (spec === undefined) continue;
    out.push({ spec, line: i + 1 });
  }
  return out;
}

const violations: Violation[] = [];

function check(file: string, spec: string, line: number, rule: string, bad: boolean): void {
  if (bad) violations.push({ file: relative(ROOT, file), line, spec, rule });
}

async function run(): Promise<void> {
  // --- shared -------------------------------------------------------------
  for (const file of await filesUnder(resolve(ROOT, "packages/shared/src"))) {
    const src = await Bun.file(file).text();
    for (const { spec, line } of importsIn(src)) {
      if (spec.startsWith(".")) continue;
      const pkg = packageOf(spec);
      check(
        file,
        spec,
        line,
        "1: shared imports nothing from client/server-raid/server-meta",
        pkg === "@steel/client" || pkg === "@steel/server-raid" || pkg === "@steel/server-meta",
      );
      check(
        file,
        spec,
        line,
        "1: shared has no engine, runtime, or DOM dependency — if shared needs it, the abstraction is wrong",
        VIEW_ONLY.includes(pkg) || DB_DRIVERS.includes(pkg) || spec.startsWith("bun:") || spec.startsWith("node:"),
      );
    }
  }

  // --- client -------------------------------------------------------------
  for (const file of await filesUnder(resolve(ROOT, "packages/client/src"))) {
    const src = await Bun.file(file).text();
    const rel = relative(resolve(ROOT, "packages/client/src"), file).replaceAll("\\", "/");
    const isViewLayer = rel.startsWith("render/") || rel.startsWith("ui/");
    for (const { spec, line } of importsIn(src)) {
      if (spec.startsWith(".")) continue;
      const pkg = packageOf(spec);
      check(
        file,
        spec,
        line,
        "2: client never imports from a server package",
        pkg === "@steel/server-raid" || pkg === "@steel/server-meta",
      );
      check(
        file,
        spec,
        line,
        `5: only client/src/render and client/src/ui may import ${pkg} — React is a view layer`,
        !isViewLayer && VIEW_ONLY.includes(pkg),
      );
    }
  }

  // --- servers ------------------------------------------------------------
  for (const pkgName of ["server-raid", "server-meta"]) {
    const dir = resolve(ROOT, `packages/${pkgName}/src`);
    let files: string[] = [];
    try {
      files = await filesUnder(dir);
    } catch {
      continue; // server-meta does not exist until M4
    }
    for (const file of files) {
      const src = await Bun.file(file).text();
      for (const { spec, line } of importsIn(src)) {
        if (spec.startsWith(".")) continue;
        const pkg = packageOf(spec);
        check(file, spec, line, "4: server packages never import from client", pkg === "@steel/client");
        if (pkgName === "server-raid") {
          check(
            file,
            spec,
            line,
            "3: server-raid never imports a database driver — it reports a result, the meta service applies it",
            DB_DRIVERS.includes(pkg),
          );
        }
      }
    }
  }

  if (violations.length > 0) {
    console.error(`\n✗ ${violations.length} module-boundary violation(s):\n`);
    for (const v of violations) {
      console.error(`  ${v.file}:${v.line}`);
      console.error(`    imports "${v.spec}"`);
      console.error(`    rule ${v.rule}\n`);
    }
    process.exit(1);
  }

  console.log("✓ module boundaries clean");
}

await run();
