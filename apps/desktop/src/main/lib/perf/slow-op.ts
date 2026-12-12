/**
 * Slow-operation tracing for synchronous / awaited hot paths in the main process.
 * Silent unless the operation took >= `thresholdMs`, then one compact line:
 *   [perf:slow] op=<label> ms=<n> <key=value ...>
 * Intended for the handful of paths that can stall the event loop and delay IPC
 * (terminal echo, tRPC replies). Never pass prompts, paths with user data, or payloads —
 * only ids/counters.
 */
export const SLOW_OP_THRESHOLD_MS = 100;

type Extra = Record<string, string | number | boolean | undefined>;

function format(label: string, ms: number, extra?: Extra): string {
  const tail = extra
    ? Object.entries(extra)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => `${k}=${v}`)
        .join(' ')
    : '';
  return `[perf:slow] op=${label} ms=${Math.round(ms)}${tail ? ` ${tail}` : ''}`;
}

export function timedSync<T>(
  label: string,
  fn: () => T,
  extra?: Extra | (() => Extra),
  thresholdMs: number = SLOW_OP_THRESHOLD_MS
): T {
  const start = performance.now();
  try {
    return fn();
  } finally {
    const ms = performance.now() - start;
    if (ms >= thresholdMs) console.warn(format(label, ms, typeof extra === 'function' ? extra() : extra));
  }
}

export async function timedAsync<T>(
  label: string,
  fn: () => Promise<T>,
  extra?: Extra | (() => Extra),
  thresholdMs: number = SLOW_OP_THRESHOLD_MS
): Promise<T> {
  const start = performance.now();
  try {
    return await fn();
  } finally {
    const ms = performance.now() - start;
    if (ms >= thresholdMs) console.warn(format(label, ms, typeof extra === 'function' ? extra() : extra));
  }
}
