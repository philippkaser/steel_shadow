/**
 * Config id lookup.
 *
 * Config ids go on the wire (`weaponId` in SHOT_FIRED, `configId` in the spawn
 * descriptor), so they can never be derived from a filename or an array index —
 * a rename or an alphabetical reshuffle would silently repoint every id. They
 * come from `ids.lock.json`, which is append-only and enforced by
 * `tools/config-lock.ts` in CI.
 */

import lock from "./ids.lock.json" with { type: "json" };

export type IdNamespace = "map" | "weapon" | "enemy" | "throwable" | "skill" | "material";

interface LockEntry {
  id: number;
  retired?: boolean;
}

interface LockNamespace {
  next: number;
  entries: Record<string, LockEntry>;
}

const namespaces = lock.namespaces as unknown as Record<IdNamespace, LockNamespace>;

/** Numeric id for a config name. Throws — an unknown id is never a soft failure. */
export function idOf(ns: IdNamespace, name: string): number {
  const entry = namespaces[ns]?.entries[name];
  if (entry === undefined) throw new Error(`no ${ns} id locked for "${name}"`);
  return entry.id;
}

/** Config name for a numeric id, or undefined if the id is not in the lock. */
export function nameOf(ns: IdNamespace, id: number): string | undefined {
  const entries = namespaces[ns]?.entries;
  if (entries === undefined) return undefined;
  for (const key in entries) {
    if (entries[key]!.id === id) return key;
  }
  return undefined;
}

export function isRetired(ns: IdNamespace, name: string): boolean {
  return namespaces[ns]?.entries[name]?.retired === true;
}

export const idLock = lock;
