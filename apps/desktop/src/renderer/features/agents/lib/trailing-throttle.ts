/**
 * Leading + trailing throttle.
 *
 * - The first call after a quiet period runs immediately (so a lone ingest event
 *   still updates the transcript with no added latency).
 * - Calls inside the window collapse into ONE trailing run at the end of the
 *   window, so a burst of N events costs 2 runs instead of N.
 *
 * Used to coalesce `cliSession.onMessages` events: every JSONL append used to
 * trigger a full 200-row `getLatest` refetch + JSON.parse of every row.
 */
export interface TrailingThrottle {
  call(): void;
  /** Drop any pending trailing run (unmount / subscription change). */
  cancel(): void;
}

export function createTrailingThrottle(
  fn: () => void,
  windowMs: number,
  now: () => number = Date.now,
  timers: {
    set: (cb: () => void, ms: number) => unknown;
    clear: (handle: unknown) => void;
  } = { set: (cb, ms) => setTimeout(cb, ms), clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) }
): TrailingThrottle {
  let lastRun = Number.NEGATIVE_INFINITY;
  let pending: unknown = null;

  const run = () => {
    pending = null;
    lastRun = now();
    fn();
  };

  return {
    call() {
      if (pending !== null) return; // a trailing run is already scheduled
      const elapsed = now() - lastRun;
      if (elapsed >= windowMs) {
        run();
      } else {
        pending = timers.set(run, windowMs - elapsed);
      }
    },
    cancel() {
      if (pending !== null) {
        timers.clear(pending);
        pending = null;
      }
    }
  };
}
