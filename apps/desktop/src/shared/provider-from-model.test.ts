import { describe, test, expect } from 'vitest';
import { getProviderForModelId } from './provider-from-model';

describe('getProviderForModelId', () => {
  test('null → claude-code default', () => {
    expect(getProviderForModelId(null)).toBe('claude-code');
  });

  test('undefined → claude-code default', () => {
    expect(getProviderForModelId(undefined)).toBe('claude-code');
  });

  test('empty string → claude-code default', () => {
    expect(getProviderForModelId('')).toBe('claude-code');
  });

  test.each(['opus', 'opus[1m]', 'sonnet', 'sonnet[1m]', 'haiku'])("Claude model '%s' → claude-code", (id) => {
    expect(getProviderForModelId(id)).toBe('claude-code');
  });

  test.each(['claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6'])(
    "Pinned Claude model '%s' → claude-code (explicit, not just the heuristic fallback)",
    (id) => {
      expect(getProviderForModelId(id)).toBe('claude-code');
    }
  );

  test.each([
    'gpt-6.3-astra',
    'gpt-6.2-sol',
    'gpt-6.2-astra',
    'gpt-6.1-terra',
    'gpt-6.1-sol',
    'gpt-6-astra',
    'gpt-6-sol',
    'gpt-6-luna',
    'gpt-5.6-sol',
    'gpt-5.6-terra',
    'gpt-5.6-luna',
    'gpt-5.5',
    'gpt-5.4',
    'gpt-5.4-mini',
    // Legacy — kept in CODEX_MODEL_IDS so stored prefs still resolve
    'gpt-5.3-codex',
    'gpt-5.3-codex-spark',
    'gpt-5.2-codex',
    'gpt-5.1-codex-max',
    'gpt-5.1-codex-mini'
  ])("Codex model '%s' → codex", (id) => {
    expect(getProviderForModelId(id)).toBe('codex');
  });

  test('unknown id starting with gpt- → codex (heuristic)', () => {
    expect(getProviderForModelId('gpt-99-future')).toBe('codex');
  });

  test("unknown id containing 'codex' → codex (heuristic)", () => {
    expect(getProviderForModelId('some-codex-model')).toBe('codex');
  });

  test('unknown id without codex/gpt prefix → claude-code (heuristic)', () => {
    expect(getProviderForModelId('completely-unknown-model')).toBe('claude-code');
  });

  test("Codex UI id 'gpt-5.4/high' (with thinking suffix) → codex", () => {
    // The suffix is stripped by the heuristic: starts with gpt-
    expect(getProviderForModelId('gpt-5.4/high')).toBe('codex');
  });
});
