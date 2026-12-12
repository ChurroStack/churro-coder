import { describe, expect, it } from 'vitest';
import { walkNewestFirst } from './newest-first-walk';

type Row = { idx: number; decisive?: boolean };

function makeFetch(history: Row[], calls: Array<number | null> = []) {
  return (beforeIdx: number | null, pageSize: number) => {
    calls.push(beforeIdx);
    return history
      .filter((r) => beforeIdx === null || r.idx < beforeIdx)
      .sort((a, b) => b.idx - a.idx)
      .slice(0, pageSize);
  };
}

const naive = (history: Row[]) => {
  for (const r of [...history].sort((a, b) => b.idx - a.idx)) if (r.decisive) return 'hit';
  return 'none';
};
const decide = (r: Row) => (r.decisive ? 'hit' : undefined);

describe('walkNewestFirst [perf/memory]', () => {
  it('returns the fallback for an empty history', () => {
    expect(walkNewestFirst(makeFetch([]), decide, 'none')).toBe('none');
  });

  it('stops after the first page when the newest rows are decisive (one fetch)', () => {
    const history = Array.from({ length: 500 }, (_, i) => ({ idx: i, decisive: i === 498 }));
    const calls: Array<number | null> = [];
    expect(walkNewestFirst(makeFetch(history, calls), decide, 'none', 25)).toBe('hit');
    expect(calls).toEqual([null]);
  });

  it('pages back to find an old decisive row (same answer as scanning everything)', () => {
    const history = Array.from({ length: 120 }, (_, i) => ({ idx: i, decisive: i === 3 }));
    const calls: Array<number | null> = [];
    expect(walkNewestFirst(makeFetch(history, calls), decide, 'none', 25)).toBe('hit');
    expect(calls).toEqual([null, 95, 70, 45, 20]);
  });

  it('returns the fallback when nothing is decisive, across an exact page boundary', () => {
    const history = Array.from({ length: 50 }, (_, i) => ({ idx: i }));
    expect(walkNewestFirst(makeFetch(history), decide, 'none', 25)).toBe('none');
  });

  it('newest decisive row wins over older ones (false before true must not be skipped)', () => {
    const history: Row[] = [{ idx: 1, decisive: true }, { idx: 2 }, { idx: 3, decisive: true }];
    const decideBool = (r: Row) => (r.idx === 3 ? false : r.decisive ? true : undefined);
    expect(walkNewestFirst(makeFetch(history), decideBool, null as boolean | null, 2)).toBe(false);
  });

  it('matches a naive full scan for many random histories and page sizes', () => {
    let seed = 7;
    const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let t = 0; t < 200; t++) {
      const n = Math.floor(rand() * 90);
      const history = Array.from({ length: n }, (_, i) => ({ idx: i * 2, decisive: rand() < 0.05 }));
      const pageSize = 1 + Math.floor(rand() * 30);
      expect(walkNewestFirst(makeFetch(history), decide, 'none', pageSize)).toBe(naive(history));
    }
  });
});
