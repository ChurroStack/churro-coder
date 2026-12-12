/**
 * Bundled model pricing snapshot (USD per 1M tokens).
 * Snapshotted from https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json
 * on 2026-05-09. Update this file when new models ship.
 *
 * Matching is prefix-based so that dated variants like "claude-opus-4-6-20250929"
 * resolve to the base model entry.
 *
 * Refreshed 2026-12-12: added the Claude 5.5 generation (`claude-opus-5-5`,
 * `claude-sonnet-5-5`, `claude-haiku-5-5`), `claude-fable-5-2` / `-5-1`,
 * `claude-mythos-5-2` / `-5-1` (Anthropic's published model table; cache-write /
 * cache-read for Haiku 5.5 are derived from the 1.25x / 0.1x convention, the
 * table lists only input/output), corrected `claude-sonnet-5` to its current
 * $2/$10, and added the GPT-6.x Codex family (OpenAI API pricing page,
 * standard tier, <=272K input tokens — the higher >272K long-context rates are
 * NOT modeled) plus corrected gpt-5.6-terra / gpt-5.6-luna. Nothing removed.
 */

export type ModelRates = {
  /** USD per 1M input tokens. */
  input: number;
  /** USD per 1M output tokens. */
  output: number;
  /** USD per 1M tokens written to the 5-minute ephemeral cache (Anthropic). */
  cacheWrite?: number;
  /** USD per 1M tokens read from cache (both providers). */
  cacheRead?: number;
};

type PricingEntry = {
  /** Display name shown in the UI. */
  displayName: string;
  /** Provider bucket for grouping + the source toggle. */
  provider: 'claude' | 'codex';
  rates: ModelRates;
};

/**
 * Ordered list of (prefix, entry) pairs. Longest-prefix-wins during lookup —
 * the ordering here is the tie-breaker when two prefixes overlap (e.g.,
 * "claude-opus-4-6" should win over "claude-opus-4").
 */
const PRICING_TABLE: ReadonlyArray<readonly [string, PricingEntry]> = [
  // Claude — most specific first
  [
    'claude-fable-5-2',
    { displayName: 'Fable 5.2', provider: 'claude', rates: { input: 8, output: 40, cacheWrite: 10, cacheRead: 0.2 } }
  ],
  [
    'claude-fable-5-1',
    {
      displayName: 'Fable 5.1',
      provider: 'claude',
      rates: { input: 10, output: 50, cacheWrite: 12.5, cacheRead: 0.25 }
    }
  ],
  [
    // Mythos 5.2 (verified orgs) — same rate card as Fable 5.2.
    'claude-mythos-5-2',
    { displayName: 'Mythos 5.2', provider: 'claude', rates: { input: 8, output: 40, cacheWrite: 10, cacheRead: 0.2 } }
  ],
  [
    'claude-mythos-5-1',
    {
      displayName: 'Mythos 5.1',
      provider: 'claude',
      rates: { input: 10, output: 50, cacheWrite: 12.5, cacheRead: 0.25 }
    }
  ],
  [
    // Fable 5 final API rates: $10/$50 per MTok in/out; 5-min cache write
    // $12.50/MTok, cache read $1/MTok (1M context window, no long-context surcharge).
    'claude-fable-5',
    { displayName: 'Fable 5', provider: 'claude', rates: { input: 10, output: 50, cacheWrite: 12.5, cacheRead: 1 } }
  ],
  [
    // Mythos 5 (limited access) — same rate card as Fable 5.
    'claude-mythos-5',
    { displayName: 'Mythos 5', provider: 'claude', rates: { input: 10, output: 50, cacheWrite: 12.5, cacheRead: 1 } }
  ],
  [
    'claude-opus-5-5',
    { displayName: 'Opus 5.5', provider: 'claude', rates: { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 } }
  ],
  [
    'claude-opus-5',
    { displayName: 'Opus 5', provider: 'claude', rates: { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 } }
  ],
  [
    'claude-opus-4-8',
    { displayName: 'Opus 4.8', provider: 'claude', rates: { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 } }
  ],
  [
    'claude-opus-4-7',
    { displayName: 'Opus 4.7', provider: 'claude', rates: { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 } }
  ],
  [
    'claude-opus-4-6',
    { displayName: 'Opus 4.6', provider: 'claude', rates: { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 } }
  ],
  [
    'claude-opus-4-5',
    { displayName: 'Opus 4.5', provider: 'claude', rates: { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 } }
  ],
  [
    'claude-opus-4-1',
    { displayName: 'Opus 4.1', provider: 'claude', rates: { input: 15, output: 75, cacheWrite: 18.75, cacheRead: 1.5 } }
  ],
  [
    'claude-opus-4',
    { displayName: 'Opus 4', provider: 'claude', rates: { input: 15, output: 75, cacheWrite: 18.75, cacheRead: 1.5 } }
  ],
  [
    'claude-sonnet-5-5',
    { displayName: 'Sonnet 5.5', provider: 'claude', rates: { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 } }
  ],
  [
    'claude-sonnet-5',
    { displayName: 'Sonnet 5', provider: 'claude', rates: { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.2 } }
  ],
  [
    'claude-sonnet-4-6',
    { displayName: 'Sonnet 4.6', provider: 'claude', rates: { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 } }
  ],
  [
    'claude-sonnet-4-5',
    { displayName: 'Sonnet 4.5', provider: 'claude', rates: { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 } }
  ],
  [
    'claude-sonnet-4',
    { displayName: 'Sonnet 4', provider: 'claude', rates: { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 } }
  ],
  [
    // Prices are for prompts <=100K tokens ($0.50/$2.50 above); the long-prompt tier is not modeled.
    'claude-haiku-5-5',
    {
      displayName: 'Haiku 5.5',
      provider: 'claude',
      rates: { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 }
    }
  ],
  [
    'claude-haiku-4-5',
    { displayName: 'Haiku 4.5', provider: 'claude', rates: { input: 1, output: 5, cacheWrite: 1.25, cacheRead: 0.1 } }
  ],
  [
    'claude-haiku-4',
    { displayName: 'Haiku 4', provider: 'claude', rates: { input: 1, output: 5, cacheWrite: 1.25, cacheRead: 0.1 } }
  ],
  [
    'claude-3-7-sonnet',
    { displayName: 'Sonnet 3.7', provider: 'claude', rates: { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 } }
  ],
  [
    'claude-3-5-sonnet',
    { displayName: 'Sonnet 3.5', provider: 'claude', rates: { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 } }
  ],
  [
    'claude-3-5-haiku',
    { displayName: 'Haiku 3.5', provider: 'claude', rates: { input: 0.8, output: 4, cacheWrite: 1, cacheRead: 0.08 } }
  ],
  [
    'claude-3-opus',
    { displayName: 'Opus 3', provider: 'claude', rates: { input: 15, output: 75, cacheWrite: 18.75, cacheRead: 1.5 } }
  ],
  [
    'claude-3-haiku',
    {
      displayName: 'Haiku 3',
      provider: 'claude',
      rates: { input: 0.25, output: 1.25, cacheWrite: 0.3, cacheRead: 0.03 }
    }
  ],

  // Codex / OpenAI — Codex CLI reports `cached_input_tokens` (no cache-write distinction)
  [
    'gpt-6.3-astra',
    { displayName: 'GPT-6.3 Astra', provider: 'codex', rates: { input: 8, output: 40, cacheRead: 0.4 } }
  ],
  [
    'gpt-6.2-astra',
    { displayName: 'GPT-6.2 Astra', provider: 'codex', rates: { input: 8, output: 40, cacheRead: 0.4 } }
  ],
  ['gpt-6.2-sol', { displayName: 'GPT-6.2 Sol', provider: 'codex', rates: { input: 2, output: 10, cacheRead: 0.1 } }],
  ['gpt-6.1-sol', { displayName: 'GPT-6.1 Sol', provider: 'codex', rates: { input: 2, output: 10, cacheRead: 0.1 } }],
  [
    'gpt-6.1-terra',
    { displayName: 'GPT-6.1 Terra', provider: 'codex', rates: { input: 1, output: 5, cacheRead: 0.05 } }
  ],
  ['gpt-6-sol', { displayName: 'GPT-6 Sol', provider: 'codex', rates: { input: 2, output: 10, cacheRead: 0.2 } }],
  ['gpt-6-astra', { displayName: 'GPT-6 Astra', provider: 'codex', rates: { input: 10, output: 50, cacheRead: 1 } }],
  ['gpt-6-luna', { displayName: 'GPT-6 Luna', provider: 'codex', rates: { input: 0.1, output: 0.5, cacheRead: 0.01 } }],
  ['gpt-5.6-sol', { displayName: 'GPT-5.6 Sol', provider: 'codex', rates: { input: 5, output: 30, cacheRead: 0.5 } }],
  [
    'gpt-5.6-terra',
    { displayName: 'GPT-5.6 Terra', provider: 'codex', rates: { input: 2, output: 12, cacheRead: 0.2 } }
  ],
  [
    'gpt-5.6-luna',
    { displayName: 'GPT-5.6 Luna', provider: 'codex', rates: { input: 0.2, output: 1.2, cacheRead: 0.02 } }
  ],
  ['gpt-5.5', { displayName: 'GPT-5.5', provider: 'codex', rates: { input: 5, output: 30, cacheRead: 0.5 } }],
  [
    'gpt-5.4-mini',
    { displayName: 'GPT-5.4 mini', provider: 'codex', rates: { input: 0.75, output: 4.5, cacheRead: 0.075 } }
  ],
  ['gpt-5.4', { displayName: 'GPT-5.4', provider: 'codex', rates: { input: 2.5, output: 15, cacheRead: 0.25 } }],
  [
    'gpt-5.3-codex-spark',
    { displayName: 'GPT-5.3 Codex Spark', provider: 'codex', rates: { input: 1.75, output: 14, cacheRead: 0.175 } }
  ],
  [
    'gpt-5.3-codex',
    { displayName: 'GPT-5.3 Codex', provider: 'codex', rates: { input: 1.75, output: 14, cacheRead: 0.175 } }
  ],
  [
    'gpt-5.2-codex',
    { displayName: 'GPT-5.2 Codex', provider: 'codex', rates: { input: 1.75, output: 14, cacheRead: 0.175 } }
  ],
  ['gpt-5-codex', { displayName: 'GPT-5 Codex', provider: 'codex', rates: { input: 1.25, output: 10 } }],
  ['gpt-5-mini', { displayName: 'GPT-5 mini', provider: 'codex', rates: { input: 0.25, output: 2, cacheRead: 0.025 } }],
  ['gpt-5', { displayName: 'GPT-5', provider: 'codex', rates: { input: 1.25, output: 10, cacheRead: 0.125 } }],
  [
    'gpt-4.1-mini',
    { displayName: 'GPT-4.1 mini', provider: 'codex', rates: { input: 0.4, output: 1.6, cacheRead: 0.1 } }
  ],
  ['gpt-4.1', { displayName: 'GPT-4.1', provider: 'codex', rates: { input: 2, output: 8, cacheRead: 0.5 } }],
  ['o4-mini', { displayName: 'o4-mini', provider: 'codex', rates: { input: 1.1, output: 4.4, cacheRead: 0.275 } }],
  ['o3-mini', { displayName: 'o3-mini', provider: 'codex', rates: { input: 1.1, output: 4.4, cacheRead: 0.55 } }],
  ['o3', { displayName: 'o3', provider: 'codex', rates: { input: 2, output: 8, cacheRead: 0.5 } }],
  ['o1-mini', { displayName: 'o1-mini', provider: 'codex', rates: { input: 1.1, output: 4.4, cacheRead: 0.55 } }],
  ['o1', { displayName: 'o1', provider: 'codex', rates: { input: 15, output: 60, cacheRead: 7.5 } }]
];

/**
 * Look up rates + display info for a model name.
 * Matches the longest prefix in PRICING_TABLE. Returns null for unknown models
 * so callers can surface "unpriced" instead of silently charging $0.
 */
export function priceFor(model: string | undefined | null): PricingEntry | null {
  if (!model) return null;
  const normalized = model.toLowerCase();
  let best: PricingEntry | null = null;
  let bestLen = 0;
  for (const [prefix, entry] of PRICING_TABLE) {
    if (normalized.startsWith(prefix) && prefix.length > bestLen) {
      best = entry;
      bestLen = prefix.length;
    }
  }
  return best;
}

/**
 * Compute cost in USD given a token bucket and a model name.
 * Returns null when the model is unpriced — caller decides how to surface.
 */
export function costForTokens(
  model: string | undefined | null,
  tokens: { input: number; output: number; cacheWrite: number; cacheRead: number }
): number | null {
  const entry = priceFor(model);
  if (!entry) return null;
  const r = entry.rates;
  const perMillion = 1_000_000;
  return (
    (tokens.input * r.input) / perMillion +
    (tokens.output * r.output) / perMillion +
    (tokens.cacheWrite * (r.cacheWrite ?? 0)) / perMillion +
    (tokens.cacheRead * (r.cacheRead ?? 0)) / perMillion
  );
}

/** Resolve a display name, falling back to the raw id when unknown. */
export function displayNameFor(model: string | undefined | null): string {
  const entry = priceFor(model);
  return entry?.displayName ?? model ?? 'unknown';
}
