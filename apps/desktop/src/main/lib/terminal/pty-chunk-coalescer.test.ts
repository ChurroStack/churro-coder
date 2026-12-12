import { describe, expect, it } from 'vitest';
import { createPtyChunkCoalescer } from './pty-chunk-coalescer';

function manualScheduler() {
  const queue: Array<() => void> = [];
  const schedule = (cb: () => void) => {
    queue.push(cb);
    return () => {
      const i = queue.indexOf(cb);
      if (i >= 0) queue.splice(i, 1);
    };
  };
  return { schedule, run: () => queue.splice(0).forEach((cb) => cb()), pending: () => queue.length };
}

describe('createPtyChunkCoalescer [perf/pty-coalesce]', () => {
  it('merges chunks pushed in the same turn into one ordered emission', () => {
    const sched = manualScheduler();
    const out: string[] = [];
    const c = createPtyChunkCoalescer((d) => out.push(d), sched.schedule);

    c.push('he');
    c.push('llo ');
    c.push('world');
    expect(out).toEqual([]); // nothing until the scheduled flush
    expect(sched.pending()).toBe(1); // exactly one flush scheduled for the burst

    sched.run();
    expect(out).toEqual(['hello world']);
  });

  it('flushes a lone chunk on the next turn (no added latency for a single keystroke echo)', () => {
    const sched = manualScheduler();
    const out: string[] = [];
    const c = createPtyChunkCoalescer((d) => out.push(d), sched.schedule);

    c.push('a');
    sched.run();
    c.push('b');
    sched.run();

    expect(out).toEqual(['a', 'b']);
  });

  it('flushNow emits buffered output synchronously and cancels the scheduled flush (exit ordering)', () => {
    const sched = manualScheduler();
    const out: string[] = [];
    const c = createPtyChunkCoalescer((d) => out.push(d), sched.schedule);

    c.push('last words');
    c.flushNow();
    expect(out).toEqual(['last words']);
    expect(sched.pending()).toBe(0);

    sched.run();
    expect(out).toEqual(['last words']); // not emitted twice
  });

  it('cancel drops buffered output and never emits afterwards', () => {
    const sched = manualScheduler();
    const out: string[] = [];
    const c = createPtyChunkCoalescer((d) => out.push(d), sched.schedule);

    c.push('x');
    c.cancel();
    sched.run();

    expect(out).toEqual([]);
  });

  it('ignores empty chunks', () => {
    const sched = manualScheduler();
    const c = createPtyChunkCoalescer(() => {}, sched.schedule);
    c.push('');
    expect(sched.pending()).toBe(0);
  });

  it('works with the default setImmediate scheduler', async () => {
    const out: string[] = [];
    const c = createPtyChunkCoalescer((d) => out.push(d));
    c.push('p');
    c.push('q');
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(out).toEqual(['pq']);
  });
});
