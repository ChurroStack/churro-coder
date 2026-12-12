import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';

/**
 * Bounded-memory helpers for scanning the user's Claude/Codex JSONL transcripts.
 *
 * The usage/time rollups used to `readFile(file, 'utf8')` + `raw.split('\n')` for EVERY transcript
 * at once (`Promise.all` over ~1k files, the biggest 68 MB). Each file then existed three times
 * over (Buffer, decoded string, line slices) and ran every ~3 minutes, so main's RSS spiked by
 * hundreds of MB and the synchronous parsing stalled the event loop. Streaming line-by-line keeps
 * only one line plus the extracted entries alive per file; the concurrency cap bounds how many
 * files are in flight.
 */

/** Concurrent transcript scans. Low on purpose: this is background work, never latency-critical. */
export const JSONL_SCAN_CONCURRENCY = 4;

/**
 * Stream `file` line by line (utf8, `\n` or `\r\n`), invoking `onLine` for each.
 * Resolves true when the whole file was read, false when it could not be opened/read (missing,
 * permission, mid-read error) — the caller treats that like the old `readFile` failure (skip file).
 */
export async function forEachJsonlLine(file: string, onLine: (line: string) => void): Promise<boolean> {
  const stream = createReadStream(file, { encoding: 'utf8' });
  let failed = false;
  stream.on('error', () => {
    failed = true;
  });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) onLine(line);
  } catch {
    failed = true;
  } finally {
    rl.close();
    stream.destroy();
  }
  return !failed;
}

/** `Promise.all(items.map(fn))` with at most `limit` running at once; results keep input order. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return results;
}
