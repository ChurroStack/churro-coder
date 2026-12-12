import { describe, expect, test } from 'vitest';
import { priceFor } from './pricing';

describe('pricing — newly added rows', () => {
  test('claude-opus-5 resolves', () => {
    expect(priceFor('claude-opus-5')).toEqual({
      displayName: 'Opus 5',
      provider: 'claude',
      rates: { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 }
    });
  });

  test('claude-opus-5[1m] (1M-context suffix) still resolves via longest-prefix match', () => {
    const entry = priceFor('claude-opus-5[1m]');
    expect(entry).not.toBeNull();
    expect(entry!.displayName).toBe('Opus 5');
  });

  test('claude-mythos-5 resolves', () => {
    expect(priceFor('claude-mythos-5')).toEqual({
      displayName: 'Mythos 5',
      provider: 'claude',
      rates: { input: 10, output: 50, cacheWrite: 12.5, cacheRead: 1 }
    });
  });

  test('gpt-5.6-terra resolves with the corrected $2/$12 rates', () => {
    expect(priceFor('gpt-5.6-terra')).toEqual({
      displayName: 'GPT-5.6 Terra',
      provider: 'codex',
      rates: { input: 2, output: 12, cacheRead: 0.2 }
    });
  });

  test('gpt-5.6-terra/high (compound effort id) still resolves via prefix match', () => {
    const entry = priceFor('gpt-5.6-terra/high');
    expect(entry).not.toBeNull();
    expect(entry!.displayName).toBe('GPT-5.6 Terra');
  });

  test('gpt-5.6-sol and gpt-5.6-luna both resolve', () => {
    expect(priceFor('gpt-5.6-sol')?.rates).toEqual({ input: 5, output: 30, cacheRead: 0.5 });
    expect(priceFor('gpt-5.6-luna')?.rates).toEqual({ input: 0.2, output: 1.2, cacheRead: 0.02 });
  });
});

describe('pricing — Dec 2026 refresh', () => {
  test.each([
    ['claude-opus-5-5', 'Opus 5.5', { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 }],
    ['claude-sonnet-5-5', 'Sonnet 5.5', { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 }],
    ['claude-sonnet-5', 'Sonnet 5', { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.2 }],
    ['claude-haiku-5-5', 'Haiku 5.5', { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 }],
    ['claude-fable-5-2', 'Fable 5.2', { input: 8, output: 40, cacheWrite: 10, cacheRead: 0.2 }],
    ['claude-fable-5-1', 'Fable 5.1', { input: 10, output: 50, cacheWrite: 12.5, cacheRead: 0.25 }],
    ['claude-mythos-5-2', 'Mythos 5.2', { input: 8, output: 40, cacheWrite: 10, cacheRead: 0.2 }]
  ])('%s resolves to its own row (not a shorter-prefix sibling)', (id, displayName, rates) => {
    const entry = priceFor(id);
    expect(entry?.displayName).toBe(displayName);
    expect(entry?.provider).toBe('claude');
    expect(entry?.rates).toEqual(rates);
  });

  test('claude-opus-5-5 does not fall through to claude-opus-5 pricing', () => {
    expect(priceFor('claude-opus-5-5')?.rates.input).toBe(4);
    expect(priceFor('claude-opus-5')?.rates.input).toBe(5);
  });

  test.each([
    ['gpt-6.3-astra', 'GPT-6.3 Astra', { input: 8, output: 40, cacheRead: 0.4 }],
    ['gpt-6.2-astra', 'GPT-6.2 Astra', { input: 8, output: 40, cacheRead: 0.4 }],
    ['gpt-6.2-sol', 'GPT-6.2 Sol', { input: 2, output: 10, cacheRead: 0.1 }],
    ['gpt-6.1-sol', 'GPT-6.1 Sol', { input: 2, output: 10, cacheRead: 0.1 }],
    ['gpt-6.1-terra', 'GPT-6.1 Terra', { input: 1, output: 5, cacheRead: 0.05 }],
    ['gpt-6-sol', 'GPT-6 Sol', { input: 2, output: 10, cacheRead: 0.2 }],
    ['gpt-6-astra', 'GPT-6 Astra', { input: 10, output: 50, cacheRead: 1 }],
    ['gpt-6-luna', 'GPT-6 Luna', { input: 0.1, output: 0.5, cacheRead: 0.01 }]
  ])('%s resolves to its own Codex row', (id, displayName, rates) => {
    const entry = priceFor(id);
    expect(entry?.displayName).toBe(displayName);
    expect(entry?.provider).toBe('codex');
    expect(entry?.rates).toEqual(rates);
  });

  test('gpt-6.2-sol/high (compound effort id) resolves via prefix match', () => {
    expect(priceFor('gpt-6.2-sol/high')?.displayName).toBe('GPT-6.2 Sol');
  });
});

describe('pricing — pre-existing rows are unaffected (no shadowing from new entries)', () => {
  test('claude-opus-4-8 still resolves to its own row, not claude-opus-5', () => {
    const entry = priceFor('claude-opus-4-8');
    expect(entry?.displayName).toBe('Opus 4.8');
  });

  test('gpt-5.4 still resolves to its own row, not gpt-5.6-*', () => {
    const entry = priceFor('gpt-5.4');
    expect(entry?.displayName).toBe('GPT-5.4');
  });

  test('claude-fable-5 is untouched', () => {
    expect(priceFor('claude-fable-5')?.rates).toEqual({ input: 10, output: 50, cacheWrite: 12.5, cacheRead: 1 });
  });
});
