import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { forEachJsonlLine, mapLimit } from './jsonl-stream';

describe('jsonl-stream [perf/memory]', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'jsonl-stream-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('streams lines in order, handling \\n, \\r\\n and a missing trailing newline', async () => {
    const f = join(dir, 'a.jsonl');
    await writeFile(f, '{"a":1}\n{"b":2}\r\n{"c":3}');
    const lines: string[] = [];
    const ok = await forEachJsonlLine(f, (l) => lines.push(l));
    expect(ok).toBe(true);
    expect(lines).toEqual(['{"a":1}', '{"b":2}', '{"c":3}']);
  });

  it('handles a single line much larger than the stream chunk size', async () => {
    const f = join(dir, 'big.jsonl');
    const big = JSON.stringify({ blob: 'x'.repeat(5 * 1024 * 1024) });
    await writeFile(f, `${big}\n{"after":true}\n`);
    const lines: string[] = [];
    await forEachJsonlLine(f, (l) => lines.push(l));
    expect(lines).toHaveLength(2);
    expect(lines[0].length).toBe(big.length);
    expect(lines[1]).toBe('{"after":true}');
  });

  it('keeps multi-byte characters intact across chunk boundaries', async () => {
    const f = join(dir, 'utf8.jsonl');
    const line = JSON.stringify({ t: 'héllo→世界😀'.repeat(20000) });
    await writeFile(f, `${line}\n`);
    const lines: string[] = [];
    await forEachJsonlLine(f, (l) => lines.push(l));
    expect(lines).toEqual([line]);
  });

  it('returns false (and calls nothing) for an unreadable file', async () => {
    const seen: string[] = [];
    const ok = await forEachJsonlLine(join(dir, 'missing.jsonl'), (l) => seen.push(l));
    expect(ok).toBe(false);
    expect(seen).toEqual([]);
  });

  it('mapLimit never exceeds the concurrency limit and preserves result order', async () => {
    let active = 0;
    let peak = 0;
    const out = await mapLimit([5, 1, 4, 2, 3, 6, 7], 3, async (n) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, n));
      active--;
      return n * 10;
    });
    expect(out).toEqual([50, 10, 40, 20, 30, 60, 70]);
    expect(peak).toBeLessThanOrEqual(3);
    expect(peak).toBeGreaterThan(1);
  });

  it('mapLimit handles an empty list', async () => {
    expect(await mapLimit([], 4, async (x: number) => x)).toEqual([]);
  });
});
