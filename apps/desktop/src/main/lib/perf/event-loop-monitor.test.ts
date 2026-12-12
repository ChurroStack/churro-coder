import { describe, expect, it } from 'vitest';
import { shouldLogEventLoopWindow, summarizeEventLoopHistogram } from './event-loop-monitor';

describe('event-loop monitor [perf/measure]', () => {
  it('converts a nanosecond histogram to rounded millisecond stats', () => {
    const stats = summarizeEventLoopHistogram({
      percentile: (p) => (p === 50 ? 21_300_000 : 88_840_000),
      max: 130_000_000
    });
    expect(stats).toEqual({ p50Ms: 21.3, p99Ms: 88.8, maxMs: 130 });
  });

  it('stays silent for a healthy window and logs a degraded one', () => {
    expect(shouldLogEventLoopWindow({ p50Ms: 20, p99Ms: 22, maxMs: 40 })).toBe(false);
    expect(shouldLogEventLoopWindow({ p50Ms: 20, p99Ms: 50, maxMs: 300 })).toBe(true);
    expect(shouldLogEventLoopWindow({ p50Ms: 5, p99Ms: 60, maxMs: 70 }, 100)).toBe(false);
  });
});
