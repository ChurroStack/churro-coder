/**
 * Coalesce PTY output chunks that arrive within the same event-loop turn into a
 * single emission.
 *
 * A busy TUI (claude/codex redrawing a spinner + transcript) makes node-pty fire
 * `onData` many times per turn; each emission is serialized (superjson) and sent
 * over IPC, and each competes with keystroke echo for the main event loop. The
 * first chunk is flushed on the very next `setImmediate` (sub-millisecond), so an
 * idle terminal's single-key echo is NOT delayed — unlike a fixed 8–16 ms timer
 * batch, which would add that latency to every keystroke. Chunks that land in the
 * same turn simply ride along.
 *
 * Ordering is preserved (strict concatenation). `flushNow()` must be called
 * before emitting a terminal event (exit) so no output is reordered behind it.
 */
export interface PtyChunkCoalescer {
  push(data: string): void;
  /** Emit anything buffered right now and cancel the scheduled flush. */
  flushNow(): void;
  /** Drop buffered data and cancel the scheduled flush (subscription torn down). */
  cancel(): void;
}

export function createPtyChunkCoalescer(
  emit: (data: string) => void,
  schedule: (cb: () => void) => () => void = (cb) => {
    const handle = setImmediate(cb);
    return () => clearImmediate(handle);
  }
): PtyChunkCoalescer {
  let buffer = '';
  let cancelScheduled: (() => void) | null = null;

  const flush = () => {
    cancelScheduled = null;
    if (!buffer) return;
    const out = buffer;
    buffer = '';
    emit(out);
  };

  return {
    push(data) {
      if (!data) return;
      buffer += data;
      if (!cancelScheduled) cancelScheduled = schedule(flush);
    },
    flushNow() {
      cancelScheduled?.();
      flush();
    },
    cancel() {
      cancelScheduled?.();
      cancelScheduled = null;
      buffer = '';
    }
  };
}
