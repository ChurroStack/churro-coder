/**
 * Leading-edge throttle for the payload-free pane `activity` signal.
 *
 * The first call in a window returns true (emit now); further calls inside the
 * window return false. Leading-edge is deliberate: a consumer wants to learn that
 * data arrived as soon as it does, and its own thresholds (60s PTY-silence) are
 * orders of magnitude larger than the window, so dropping the in-window calls
 * loses nothing it can observe.
 */
export const PANE_ACTIVITY_THROTTLE_MS = 1000;

export function createPaneActivityThrottle(
  windowMs: number = PANE_ACTIVITY_THROTTLE_MS,
  now: () => number = Date.now
): () => boolean {
  let last = Number.NEGATIVE_INFINITY;
  return () => {
    const t = now();
    if (t - last >= windowMs) {
      last = t;
      return true;
    }
    return false;
  };
}
