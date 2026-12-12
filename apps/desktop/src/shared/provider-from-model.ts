export type Provider = 'claude-code' | 'codex';

const CLAUDE_MODEL_IDS = new Set([
  'opus',
  'opus[1m]',
  'claude-opus-5-5',
  'claude-opus-5',
  'claude-opus-4-8',
  'claude-opus-4-7',
  'claude-opus-4-6',
  'sonnet',
  'sonnet[1m]',
  'haiku',
  'fable',
  'opusplan'
]);

const CODEX_MODEL_IDS = new Set([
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
  // Legacy — retired upstream but kept so stored prefs resolve to the codex provider
  'gpt-5.3-codex',
  'gpt-5.3-codex-spark',
  'gpt-5.2-codex',
  'gpt-5.1-codex-max',
  'gpt-5.1-codex-mini'
]);

export function getProviderForModelId(modelId: string | undefined | null): Provider {
  if (!modelId) return 'claude-code';
  if (CODEX_MODEL_IDS.has(modelId)) return 'codex';
  if (CLAUDE_MODEL_IDS.has(modelId)) return 'claude-code';
  // Heuristic fallback for unknown/legacy IDs
  if (modelId.includes('codex') || modelId.startsWith('gpt-')) return 'codex';
  return 'claude-code';
}
