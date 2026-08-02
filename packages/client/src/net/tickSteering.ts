/**
 * Tick-rate steering.
 *
 * The client and the server both run at 30Hz, but from unrelated clocks: the
 * client's ticks are driven by `requestAnimationFrame` (so, by the display's
 * refresh, which is 59.94Hz or 60.0Hz or 143.9Hz and drifts with temperature),
 * and the server's by a timer deadline. Nothing keeps their phase aligned, and
 * nothing keeps their rates exactly equal.
 *
 * Left alone, the server's input queue for a client therefore wanders between
 * empty and backed up. Empty is the expensive end: the server has no command
 * for a tick the client has already predicted, so either it invents one (and
 * runs ahead of the client) or it freezes the player. Both are felt.
 *
 * The fix is a control loop. The server reports how many commands it still has
 * queued (`inputBacklog` in the snapshot header, −1 when it had none), and the
 * client speeds up or slows down its own tick production by a few percent to
 * hold that number at a small positive target. A player cannot perceive a 3%
 * change in tick rate; they can very much perceive being frozen for 200ms.
 *
 * This is the same idea as the "client runs N ticks ahead of the server, and
 * adjusts" scheme in modern shooters, expressed as a rate rather than an
 * offset because a rate needs no clock synchronisation to be correct.
 */

/**
 * Commands we want sitting in the server's queue after it consumes one.
 * Below 1 and ordinary jitter starves it; much above and we are just adding
 * input latency for no benefit.
 */
const TARGET_BACKLOG = 1.5;

/** Proportional gain. Deliberately small — this loop has ~RTT of dead time. */
const GAIN = 0.03;

/** Hard limits on the rate adjustment. 8% is inaudible and plenty of authority. */
const MIN_SCALE = 0.92;
const MAX_SCALE = 1.08;

/** EMA weight for the backlog measurement. Snapshots are noisy; the loop is not. */
const SMOOTHING = 0.12;

export class TickSteering {
  /** Smoothed view of the server's queue depth. */
  private smoothed = TARGET_BACKLOG;

  /** Multiplier applied to the client's tick accumulator. */
  scale = 1;

  /** Feed one snapshot's `inputBacklog`. */
  observe(backlog: number): void {
    // A starved server reports −1. Treat it as the strong signal it is: it
    // means we have already failed, not that we are merely one short.
    this.smoothed += (backlog - this.smoothed) * SMOOTHING;
    const error = TARGET_BACKLOG - this.smoothed;
    const next = 1 + error * GAIN;
    this.scale = next < MIN_SCALE ? MIN_SCALE : next > MAX_SCALE ? MAX_SCALE : next;
  }

  /** Current smoothed backlog, for the net HUD. */
  get backlog(): number {
    return this.smoothed;
  }

  reset(): void {
    this.smoothed = TARGET_BACKLOG;
    this.scale = 1;
  }
}
