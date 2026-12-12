import { afterEach, describe, expect, it, vi } from 'vitest';
import { timedAsync, timedSync } from './slow-op';

describe('slow-op tracing [perf/measure]', () => {
  afterEach(() => vi.restoreAllMocks());

  it('returns the value and stays silent for a fast op', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(timedSync('fast', () => 42)).toBe(42);
    expect(warn).not.toHaveBeenCalled();
  });

  it('logs one compact line with correlation fields for a slow op, and still returns the value', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = timedSync('thing', () => 'ok', { sub: 'sc-1', rows: 3, skip: undefined }, 0);
    expect(result).toBe('ok');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(/^\[perf:slow\] op=thing ms=\d+ sub=sc-1 rows=3$/);
  });

  it('logs slow async ops and propagates rejections unchanged', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(
      timedAsync(
        'boom',
        async () => {
          throw new Error('nope');
        },
        () => ({ id: 'x' }),
        0
      )
    ).rejects.toThrow('nope');
    expect(warn.mock.calls[0][0]).toMatch(/op=boom .* id=x$/);
  });
});
