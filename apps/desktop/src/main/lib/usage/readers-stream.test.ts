import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readClaudeUsage } from './claude-reader';

describe('readClaudeUsage (streamed) [perf/memory]', () => {
  let root: string;
  const prevEnv = process.env.CLAUDE_CONFIG_DIR;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'claude-usage-'));
    process.env.CLAUDE_CONFIG_DIR = root;
  });
  afterEach(async () => {
    if (prevEnv === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevEnv;
    await rm(root, { recursive: true, force: true });
  });

  const assistant = (ts: string, id: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      type: 'assistant',
      timestamp: ts,
      requestId: `req-${id}`,
      message: { id, model: 'claude-opus-5-5', usage: { input_tokens: 10, output_tokens: 5 } },
      ...extra
    });

  it('extracts assistant usage entries, carries cwd forward, and skips junk lines', async () => {
    const dir = join(root, 'projects', 'proj-a');
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'sess-1.jsonl'),
      [
        'not json',
        JSON.stringify({ type: 'user', cwd: '/work/a', timestamp: '2026-12-01T10:00:00Z' }),
        assistant('2026-12-01T10:00:05Z', 'm1'),
        assistant('2026-12-01T10:01:00Z', 'm2'),
        JSON.stringify({ type: 'assistant', timestamp: '2026-12-01T10:02:00Z' }) // no usage → skipped
      ].join('\n') + '\n'
    );

    const entries = await readClaudeUsage();

    expect(entries).toHaveLength(2);
    expect(entries.map((e) => e.dedupKey).sort()).toEqual(['m1:req-m1', 'm2:req-m2']);
    expect(entries.every((e) => e.sessionId === 'sess-1' && e.cwd === '/work/a')).toBe(true);
    expect(entries[0]).toMatchObject({ model: 'claude-opus-5-5', inputTokens: 10, outputTokens: 5, source: 'claude' });
  });

  it('applies the sinceMs window to entries', async () => {
    const dir = join(root, 'projects', 'proj-b');
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'sess-2.jsonl'),
      [assistant('2026-01-01T00:00:00Z', 'old'), assistant('2026-12-10T00:00:00Z', 'new')].join('\n')
    );

    const entries = await readClaudeUsage(Date.parse('2026-06-01T00:00:00Z'));
    expect(entries.map((e) => e.dedupKey)).toEqual(['new:req-new']);
  });

  it('survives a pre-listed file that no longer exists', async () => {
    const entries = await readClaudeUsage(null, [join(root, 'projects', 'gone.jsonl')]);
    expect(entries).toEqual([]);
  });
});
