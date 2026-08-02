#!/usr/bin/env bun
/**
 * Snapshot bandwidth budget.
 *
 * architecture.md §5.3 projects ~13.8 KB/s per client against a 30 KB/s budget:
 * roughly 2× headroom, not 10×. That means drone counts and map sightlines are
 * network-budget decisions, not only design decisions — so the budget belongs
 * in CI, where a component added to the replication mask fails the build rather
 * than the playtest.
 *
 * The worst case modelled here is the brief's raid: 8 players, 20 drones, every
 * one of them moving, no AoI culling saving us anything.
 */

import {
  CHANGE,
  LOCAL_BLOCK_BYTES,
  SNAPSHOT_HEADER_BYTES,
  TICK_HZ,
  entityRecordBytes,
} from "@steel/shared";

/** Per-client downstream budget from the brief. */
const BUDGET_KB_PER_SEC = 30;
/** The projection in architecture.md §5.3. Drifting far from it means the
 *  document is now wrong, which is worth knowing even when we are under budget. */
const PROJECTED_KB_PER_SEC = 13.8;
const PROJECTION_TOLERANCE = 0.15;

/** WS framing + TCP/IP overhead per packet, at 30 packets/sec. */
const PER_PACKET_OVERHEAD_BYTES = 44;

interface Scenario {
  name: string;
  remotePlayers: number;
  drones: number;
  /** Drones beyond 30m update at 10Hz on a stagger — §5.3's rate limiting. */
  droneRateHz: number;
  /** Physics props simultaneously awake. A sleeping prop costs nothing. */
  activeProps?: number;
}

const scenarios: Scenario[] = [
  { name: "brief worst case (8p, 20 drones, all near)", remotePlayers: 7, drones: 20, droneRateHz: 30 },
  { name: "with drone rate limiting (far drones @10Hz)", remotePlayers: 7, drones: 20, droneRateHz: 10 },
  { name: "stress: 40 drones, no rate limit", remotePlayers: 7, drones: 40, droneRateHz: 30 },
  {
    name: "sandbox: 24 props all awake at once",
    remotePlayers: 7,
    drones: 20,
    droneRateHz: 30,
    activeProps: 24,
  },
];

/**
 * A moving entity sends position, rotation and state flags — NOT velocity.
 * Remotes are snapshot-interpolated between received positions, so their
 * velocity is 6 bytes per entity per tick that nothing reads. See the note in
 * server-raid/src/net/snapshot.ts.
 */
const MOVING_MASK = CHANGE.Position | CHANGE.Rotation | CHANGE.StateFlags;
const MOVING_BYTES = entityRecordBytes(MOVING_MASK);

/**
 * A physics prop in motion: position plus a packed quaternion, no rotation
 * pair, no state flags, no health. A prop at rest is asleep on the server, so
 * its quantised transform is byte-identical tick to tick, the delta mask comes
 * out empty, and it appears in no snapshot at all — which is why the scenario
 * below is "all awake at once" rather than "24 props exist".
 */
const PROP_MASK = CHANGE.Position | CHANGE.Orientation;
const PROP_BYTES = entityRecordBytes(PROP_MASK);

let failed = false;

console.log(
  `\nsnapshot budget — ${TICK_HZ}Hz, moving entity ${MOVING_BYTES}B, awake prop ${PROP_BYTES}B ` +
    `(header ${SNAPSHOT_HEADER_BYTES}B + local ${LOCAL_BLOCK_BYTES}B)\n`,
);

for (const s of scenarios) {
  const droneShare = s.droneRateHz / TICK_HZ;
  const perTick =
    SNAPSHOT_HEADER_BYTES +
    LOCAL_BLOCK_BYTES +
    2 + // removedCount + entityCount
    s.remotePlayers * MOVING_BYTES +
    s.drones * MOVING_BYTES * droneShare +
    (s.activeProps ?? 0) * PROP_BYTES;

  const kbPerSec = ((perTick + PER_PACKET_OVERHEAD_BYTES) * TICK_HZ) / 1024;
  const headroom = BUDGET_KB_PER_SEC / kbPerSec;
  const ok = kbPerSec <= BUDGET_KB_PER_SEC;
  if (!ok) failed = true;

  console.log(`  ${ok ? "✓" : "✗"} ${s.name}`);
  console.log(
    `      ${perTick.toFixed(0)} B/tick → ${kbPerSec.toFixed(1)} KB/s ` +
      `(budget ${BUDGET_KB_PER_SEC}, headroom ${headroom.toFixed(2)}×)`,
  );
}

// Check the headline scenario against the documented projection.
const headline = scenarios[0]!;
const headlinePerTick =
  SNAPSHOT_HEADER_BYTES +
  LOCAL_BLOCK_BYTES +
  2 +
  headline.remotePlayers * MOVING_BYTES +
  headline.drones * MOVING_BYTES;
const headlineKb = ((headlinePerTick + PER_PACKET_OVERHEAD_BYTES) * TICK_HZ) / 1024;
const drift = Math.abs(headlineKb - PROJECTED_KB_PER_SEC) / PROJECTED_KB_PER_SEC;

console.log("");
if (drift > PROJECTION_TOLERANCE) {
  console.error(
    `✗ headline case is ${headlineKb.toFixed(1)} KB/s but architecture.md §5.3 projects ` +
      `${PROJECTED_KB_PER_SEC} KB/s (${(drift * 100).toFixed(0)}% off). ` +
      `Either the replication set changed or the doc needs updating — both are worth a look.`,
  );
  failed = true;
} else {
  console.log(
    `✓ headline case ${headlineKb.toFixed(1)} KB/s matches the §5.3 projection of ${PROJECTED_KB_PER_SEC} KB/s`,
  );
}

if (failed) {
  console.error("\nsnapshot budget FAILED\n");
  process.exit(1);
}
console.log("");
