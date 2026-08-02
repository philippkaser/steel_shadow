/**
 * The 30 Hz loop.
 *
 * Fixed timestep, absolute deadlines. Deliberately not `setInterval`: interval
 * drift accumulates, and a tick that arrives late must not shorten the next one
 * — the sim's `dt` is a constant, and it stays a constant.
 */

import { TICK_MS } from "@steel/shared";

/** If we fall this far behind, give up on catching up and resync the clock. */
const MAX_CATCHUP_MS = 250;

export function startTickLoop(step: () => void): () => void {
  let nextDeadline = performance.now();
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const run = () => {
    if (stopped) return;
    let now = performance.now();

    if (now - nextDeadline > MAX_CATCHUP_MS) {
      // A long stall (GC, host suspend). Running the backlog would produce a
      // burst of ticks and a visible teleport; drop it and resync instead.
      nextDeadline = now;
    }

    while (now >= nextDeadline) {
      step();
      nextDeadline += TICK_MS;
      now = performance.now();
    }

    const wait = nextDeadline - performance.now();
    timer = setTimeout(run, wait > 0 ? wait : 0);
  };

  run();

  return () => {
    stopped = true;
    if (timer !== null) clearTimeout(timer);
  };
}
