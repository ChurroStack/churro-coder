import { describe, expect, it, vi } from 'vitest';
import { createTrailingThrottle } from './trailing-throttle';

function fakeClock() {
  let t = 1_000_000;
  const timers: Array<{ at: number; cb: () => void; id: number }> = [];
  let nextId = 1;
  return {
    now: () => t,
    timers: {
      set: (cb: () => void, ms: number) => {
        const id = nextId++;
        timers.push({ at: t + ms, cb, id });
        return id;
      },
      clear: (h: unknown) => {
        const i = timers.findIndex((x) => x.id === h);
        if (i >= 0) timers.splice(i, 1);
      }
    },
    advance(ms: number) {
      t += ms;
      for (const due of timers.filter((x) => x.at <= t).sort((a, b) => a.at - b.at)) {
        timers.splice(timers.indexOf(due), 1);
        due.cb();
      }
    },
    pending: () => timers.length
  };
}

describe('createTrailingThrottle [perf/cli-pane-refetch]', () => {
  it('runs the first call immediately', () => {
    const clock = fakeClock();
    const fn = vi.fn();
    createTrailingThrottle(fn, 400, clock.now, clock.timers).call();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('collapses a burst into one immediate run plus one trailing run', () => {
    const clock = fakeClock();
    const fn = vi.fn();
    const t = createTrailingThrottle(fn, 400, clock.now, clock.timers);

    t.call(); // immediate
    for (let i = 0; i < 50; i++) {
      clock.advance(5);
      t.call();
    }
    expect(fn).toHaveBeenCalledTimes(1);
    expect(clock.pending()).toBe(1);

    clock.advance(400);
    expect(fn).toHaveBeenCalledTimes(2);
    expect(clock.pending()).toBe(0);
  });

  it('runs immediately again after a quiet period', () => {
    const clock = fakeClock();
    const fn = vi.fn();
    const t = createTrailingThrottle(fn, 400, clock.now, clock.timers);
    t.call();
    clock.advance(1000);
    t.call();
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('cancel drops the pending trailing run', () => {
    const clock = fakeClock();
    const fn = vi.fn();
    const t = createTrailingThrottle(fn, 400, clock.now, clock.timers);
    t.call();
    clock.advance(10);
    t.call();
    t.cancel();
    clock.advance(1000);
    expect(fn).toHaveBeenCalledTimes(1);
  });
});
