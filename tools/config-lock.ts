#!/usr/bin/env bun
/**
 * Stable numeric config ids.
 *
 * Config ids go on the wire (`weaponId` in SHOT_FIRED, `configId` in the spawn
 * descriptor), so they cannot be derived from a filename or an array index — a
 * rename or an alphabetical reshuffle would silently repoint every id in
 * flight. `ids.lock.json` is the source of truth and it is APPEND-ONLY:
 *
 *   - new config files get the next free id appended    (--write)
 *   - changing or removing an existing id fails         (--verify, CI)
 *   - retired content keeps its id and sets retired:true; ids are never reused
 *
 * Verification compares against the committed version in git, which is the only
 * way to catch an id that was edited rather than added.
 */

import { $ } from "bun";
import { Glob } from "bun";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const LOCK_PATH = resolve(ROOT, "packages/shared/src/config/ids.lock.json");
const LOCK_REL = "packages/shared/src/config/ids.lock.json";
const INDEX_PATH = resolve(ROOT, "packages/shared/src/config/index.generated.ts");

/** Which directory backs each id namespace. `map` has no config dir yet. */
const SOURCES: Record<string, string | null> = {
  map: null,
  weapon: "packages/shared/src/config/weapons",
  enemy: "packages/shared/src/config/enemies",
  throwable: "packages/shared/src/config/throwables",
  skill: "packages/shared/src/config/skills",
  material: "packages/shared/src/config/materials",
};

interface Entry {
  id: number;
  retired?: boolean;
}
interface Namespace {
  next: number;
  entries: Record<string, Entry>;
}
interface Lock {
  version: number;
  policy: string;
  namespaces: Record<string, Namespace>;
}

const errors: string[] = [];

async function readLock(): Promise<Lock> {
  return (await Bun.file(LOCK_PATH).json()) as Lock;
}

async function readCommittedLock(): Promise<Lock | null> {
  try {
    const text = await $`git show HEAD:${LOCK_REL}`.quiet().text();
    return JSON.parse(text) as Lock;
  } catch {
    // Not committed yet — first run, nothing to compare against.
    return null;
  }
}

async function namesInDir(dir: string): Promise<string[]> {
  const abs = resolve(ROOT, dir);
  const out: string[] = [];
  try {
    const glob = new Glob("*.json");
    for await (const file of glob.scan({ cwd: abs })) {
      out.push(file.replace(/\.json$/, ""));
    }
  } catch {
    return [];
  }
  return out.sort();
}

function checkInternalConsistency(lock: Lock): void {
  for (const [ns, space] of Object.entries(lock.namespaces)) {
    const seen = new Map<number, string>();
    for (const [name, entry] of Object.entries(space.entries)) {
      if (!Number.isInteger(entry.id) || entry.id < 1) {
        errors.push(`${ns}."${name}" has a non-positive-integer id (${entry.id})`);
      }
      const clash = seen.get(entry.id);
      if (clash !== undefined) {
        errors.push(`${ns}: id ${entry.id} used by both "${clash}" and "${name}" — ids are unique`);
      }
      seen.set(entry.id, name);
      if (entry.id >= space.next) {
        errors.push(`${ns}."${name}" has id ${entry.id} but next is ${space.next}`);
      }
    }
  }
}

function checkAppendOnly(committed: Lock, current: Lock): void {
  for (const [ns, oldSpace] of Object.entries(committed.namespaces)) {
    const newSpace = current.namespaces[ns];
    if (newSpace === undefined) {
      errors.push(`namespace "${ns}" was removed — the lock is append-only`);
      continue;
    }
    if (newSpace.next < oldSpace.next) {
      errors.push(`${ns}.next moved backwards (${oldSpace.next} → ${newSpace.next}) — ids would be reused`);
    }
    for (const [name, oldEntry] of Object.entries(oldSpace.entries)) {
      const newEntry = newSpace.entries[name];
      if (newEntry === undefined) {
        errors.push(
          `${ns}."${name}" (id ${oldEntry.id}) was removed. Retire it with "retired": true instead — ` +
            `its id must never be reused.`,
        );
        continue;
      }
      if (newEntry.id !== oldEntry.id) {
        errors.push(
          `${ns}."${name}" changed id ${oldEntry.id} → ${newEntry.id}. Ids go on the wire; changing one ` +
            `silently repoints every packet that carries it.`,
        );
      }
    }
  }
}

async function checkCoverage(lock: Lock, write: boolean): Promise<boolean> {
  let mutated = false;
  for (const [ns, dir] of Object.entries(SOURCES)) {
    if (dir === null) continue;
    const space = lock.namespaces[ns];
    if (space === undefined) {
      errors.push(`namespace "${ns}" missing from the lock`);
      continue;
    }
    for (const name of await namesInDir(dir)) {
      if (space.entries[name] !== undefined) continue;
      if (write) {
        space.entries[name] = { id: space.next };
        space.next++;
        mutated = true;
        console.log(`+ ${ns}."${name}" → id ${space.entries[name]!.id}`);
      } else {
        errors.push(`${dir}/${name}.json has no locked id. Run \`bun run ids:sync\`.`);
      }
    }
  }
  return mutated;
}

/**
 * Regenerate `config/index.generated.ts`.
 *
 * architecture.md §8 promises that adding a weapon touches its own config file
 * and nothing else. There is no build step and a browser cannot scan a
 * directory, so SOMETHING has to turn a set of JSON files into imports — and if
 * that something is a human editing TypeScript, the promise is not true. This
 * is it: the same tool that assigns the id writes the import, so the workflow
 * is "drop the file in, run `bun run ids:sync`", and `--verify` fails CI if the
 * index is stale.
 */
async function buildIndex(): Promise<string> {
  /**
   * Which namespaces produce a `RAW_*` map, and what to call it.
   *
   * A table rather than three hand-written blocks: this file gained a fourth
   * content type the day throwables landed, and the version that spelled each
   * one out would have needed the same edit in three places to add it.
   */
  const groups: { ns: string; dir: string; constant: string }[] = [
    { ns: "weapon", dir: SOURCES.weapon!, constant: "RAW_WEAPONS" },
    { ns: "enemy", dir: SOURCES.enemy!, constant: "RAW_ENEMIES" },
    { ns: "throwable", dir: SOURCES.throwable!, constant: "RAW_THROWABLES" },
  ];
  const lines: string[] = [
    "/**",
    " * GENERATED by `bun run ids:sync` (tools/config-lock.ts). Do not edit by hand.",
    " *",
    " * This file exists because there is no build step and a browser cannot scan a",
    " * directory. It is the one line of code a new content file needs, and it is",
    " * written by the same tool that assigns the id — so the workflow architecture",
    " * §8 promises (\"drop the file in and it exists\") holds without anyone editing",
    " * TypeScript to add a weapon. `--verify` fails CI if it is stale.",
    " */",
    "",
  ];
  const names = new Map<string, string[]>();
  for (const g of groups) {
    const found = await namesInDir(g.dir);
    names.set(g.ns, found);
    const rel = g.dir.slice(g.dir.lastIndexOf("/") + 1);
    for (const name of found) {
      lines.push(`import ${name} from "./${rel}/${name}.json" with { type: "json" };`);
    }
  }
  for (const g of groups) {
    lines.push("");
    lines.push(`export const ${g.constant}: Readonly<Record<string, unknown>> = {`);
    for (const name of names.get(g.ns)!) lines.push(`  ${name},`);
    lines.push("};");
  }
  lines.push("");
  return lines.join("\n");
}

const write = process.argv.includes("--write");
const lock = await readLock();

checkInternalConsistency(lock);
const committed = await readCommittedLock();
if (committed !== null) checkAppendOnly(committed, lock);
const mutated = await checkCoverage(lock, write);

const wantIndex = await buildIndex();
const haveIndex = await Bun.file(INDEX_PATH)
  .text()
  .catch(() => "");
if (haveIndex !== wantIndex) {
  if (write) {
    await Bun.write(INDEX_PATH, wantIndex);
    console.log("+ config/index.generated.ts regenerated");
  } else {
    errors.push(
      "config/index.generated.ts is stale — a content file was added or removed without " +
        "regenerating it. Run `bun run ids:sync`.",
    );
  }
}

if (errors.length > 0) {
  console.error(`\n✗ ids.lock.json: ${errors.length} problem(s)\n`);
  for (const e of errors) console.error(`  - ${e}`);
  console.error("");
  process.exit(1);
}

if (write && mutated) {
  await Bun.write(LOCK_PATH, `${JSON.stringify(lock, null, 2)}\n`);
  console.log("✓ ids.lock.json updated");
} else {
  const counts = Object.entries(lock.namespaces)
    .map(([ns, s]) => `${ns}:${Object.keys(s.entries).length}`)
    .join(" ");
  console.log(`✓ ids.lock.json consistent and append-only (${counts})`);
}
