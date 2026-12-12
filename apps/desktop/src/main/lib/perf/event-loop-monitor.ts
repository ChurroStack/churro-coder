import { monitorEventLoopDelay } from 'node:perf_hooks';

/**
 * Main-process event-loop health probe.
 *
 * Every keystroke echo travels renderer → main → PTY → main → renderer, so any
 * synchronous work in the main process (SQLite writes, JSON.parse of big
 * transcripts, spawnSync) shows up as terminal lag in the UI. This samples the
 * loop delay histogram and logs ONLY when a window was degraded, so it is silent
 * on a healthy app but gives before/after numbers when chasing "typing feels
 * sluggish" reports. Grep logs for `[perf:eventloop]`.
 */
export const EVENT_LOOP_LOG_INTERVAL_MS = 30_000;
/** Log a window only if its p99 loop delay exceeded this (ms). */
export const EVENT_LOOP_WARN_P99_MS = 50;

export interface EventLoopWindowStats {
  p50Ms: number;
  p99Ms: number;
  maxMs: number;
}

/** Convert a perf_hooks histogram (nanoseconds) to ms stats. Pure; unit-tested. */
export function summarizeEventLoopHistogram(h: { percentile(p: number): number; max: number }): EventLoopWindowStats {
  const ms = (ns: number) => Math.round((ns / 1e6) * 10) / 10;
  return { p50Ms: ms(h.percentile(50)), p99Ms: ms(h.percentile(99)), maxMs: ms(h.max) };
}

export function shouldLogEventLoopWindow(stats: EventLoopWindowStats, warnP99Ms = EVENT_LOOP_WARN_P99_MS): boolean {
  return stats.p99Ms >= warnP99Ms;
}

/** Start the probe; returns a stop function. The timer is unref'd so it never keeps the app alive. */
export function startEventLoopMonitor(intervalMs: number = EVENT_LOOP_LOG_INTERVAL_MS): () => void {
  const histogram = monitorEventLoopDelay({ resolution: 20 });
  histogram.enable();

  const timer = setInterval(() => {
    const stats = summarizeEventLoopHistogram(histogram);
    histogram.reset();
    if (shouldLogEventLoopWindow(stats)) {
      console.warn(
        `[perf:eventloop] degraded window=${intervalMs / 1000}s p50=${stats.p50Ms}ms p99=${stats.p99Ms}ms max=${stats.maxMs}ms`
      );
    }
  }, intervalMs);
  timer.unref();

  return () => {
    clearInterval(timer);
    histogram.disable();
  };
}
