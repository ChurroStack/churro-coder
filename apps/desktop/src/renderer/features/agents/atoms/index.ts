import { atom } from 'jotai';
import { atomFamily, atomWithStorage } from 'jotai/utils';
import { atomWithWindowStorage } from '../../../lib/window-storage';
import { makeScopeKey } from '../../../lib/scope-key';
import type { FileMentionOption } from '../mentions/agents-mentions-editor';
import type { WizardTemplate, WorkType } from '../lib/wizard-state';
import { DEFAULT_CODEX_MODEL_ID } from '../lib/models';
/** @deprecated Use WizardTemplate; kept for backwards compatibility */
type Harness = WizardTemplate;

export type AgentMode = 'plan' | 'execute' | 'explore';
type LegacyAgentMode = AgentMode | 'agent';

const MODE_STORAGE_MIGRATION_KEY = 'migration:agent-to-execute-v1';
const LEGACY_DEFAULT_MODE_KEY = 'preferences:default-agent-mode';
const EXECUTE_DEFAULT_MODE_KEY = 'preferences:default-execute-mode';
const LEGACY_DEFAULT_AGENT_MODEL_KEY = 'preferences:default-agent-mode-model';
const EXECUTE_DEFAULT_MODEL_KEY = 'preferences:default-execute-mode-model';
const LEGACY_DEFAULT_AGENT_THINKING_KEY = 'preferences:default-agent-mode-thinking';
const EXECUTE_DEFAULT_THINKING_KEY = 'preferences:default-execute-mode-thinking';

export function normalizeAgentMode(mode: string | null | undefined): AgentMode {
  if (mode === 'plan' || mode === 'execute' || mode === 'explore') return mode;
  if (mode === 'agent') return 'execute';
  return 'plan';
}

function migrateAgentModeStorage() {
  if (typeof window === 'undefined' || typeof localStorage === 'undefined') return;
  if (localStorage.getItem(MODE_STORAGE_MIGRATION_KEY) === 'done') return;

  try {
    const legacyDefaultMode = localStorage.getItem(LEGACY_DEFAULT_MODE_KEY);
    if (legacyDefaultMode !== null && localStorage.getItem(EXECUTE_DEFAULT_MODE_KEY) === null) {
      localStorage.setItem(EXECUTE_DEFAULT_MODE_KEY, JSON.stringify(normalizeAgentMode(JSON.parse(legacyDefaultMode))));
    }

    const legacyDefaultModel = localStorage.getItem(LEGACY_DEFAULT_AGENT_MODEL_KEY);
    if (legacyDefaultModel !== null && localStorage.getItem(EXECUTE_DEFAULT_MODEL_KEY) === null) {
      localStorage.setItem(EXECUTE_DEFAULT_MODEL_KEY, legacyDefaultModel);
    }

    const legacyDefaultThinking = localStorage.getItem(LEGACY_DEFAULT_AGENT_THINKING_KEY);
    if (legacyDefaultThinking !== null && localStorage.getItem(EXECUTE_DEFAULT_THINKING_KEY) === null) {
      localStorage.setItem(EXECUTE_DEFAULT_THINKING_KEY, legacyDefaultThinking);
    }

    for (const key of [LEGACY_DEFAULT_MODE_KEY, EXECUTE_DEFAULT_MODE_KEY]) {
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      localStorage.setItem(key, JSON.stringify(normalizeAgentMode(JSON.parse(raw))));
    }

    localStorage.removeItem(LEGACY_DEFAULT_MODE_KEY);
    localStorage.removeItem(LEGACY_DEFAULT_AGENT_MODEL_KEY);
    localStorage.removeItem(LEGACY_DEFAULT_AGENT_THINKING_KEY);
  } catch (error) {
    console.warn('[agents] Failed to migrate mode storage', error);
  } finally {
    localStorage.setItem(MODE_STORAGE_MIGRATION_KEY, 'done');
  }
}

migrateAgentModeStorage();

// Ordered list of modes - Shift+Tab cycles through these
export const AGENT_MODES: AgentMode[] = ['plan', 'execute', 'explore'];

// Get next mode in cycle (for Shift+Tab toggle)
export function getNextMode(current: AgentMode): AgentMode {
  const idx = AGENT_MODES.indexOf(current);
  return AGENT_MODES[(idx + 1) % AGENT_MODES.length];
}

// Selected agent chat ID - null means "new chat" view (persisted to restore on reload)
// Uses window-scoped storage so each Electron window can have its own selected chat
export const selectedAgentChatIdAtom = atomWithWindowStorage<string | null>('agents:selectedChatId', null, {
  getOnInit: true
});

// Whether the selected chat is a remote (sandbox) chat
// This is needed because remote and local chats may have the same ID
export const selectedChatIsRemoteAtom = atomWithWindowStorage<boolean>('agents:selectedChatIsRemote', false, {
  getOnInit: true
});

// Previous agent chat ID - used to navigate back after archiving current chat
// Not persisted - only tracks within current session
export const previousAgentChatIdAtom = atom<string | null>(null);

// Selected draft ID - when user clicks on a draft in sidebar, this is set
// NewChatForm uses this to restore the draft text
// Reset to null when "New Workspace" is clicked or chat is created
export const selectedDraftIdAtom = atom<string | null>(null);

// Show new chat form explicitly - true by default so new users see the form, not kanban
// Set to false when kanban is explicitly opened (via hotkey or button)
// Set to true when "New Workspace" is clicked
export const showNewChatFormAtom = atom<boolean>(true);

// Session-only remount key for New Workspace. Bumped when the user explicitly
// asks for a fresh workspace form, including while already on that view.
export const newWorkspaceFormKeyAtom = atom(0);

// When true, suppress auto-focus on chat input (e.g. during sidebar keyboard navigation)
export const suppressInputFocusAtom = atom<boolean>(false);

// Pending mention to insert into the editor from external components (e.g. MCP widget in sidebar)
// When set, active-chat picks it up, calls editorRef.insertMention(), and resets to null
export const pendingMentionAtom = atom<FileMentionOption | null>(null);

// Preview paths storage - stores all preview paths keyed by chatId
const previewPathsStorageAtom = atomWithStorage<Record<string, string>>('agents:previewPaths', {}, undefined, {
  getOnInit: true
});

// atomFamily to get/set preview path per chatId
export const previewPathAtomFamily = atomFamily((chatId: string) =>
  atom(
    (get) => get(previewPathsStorageAtom)[chatId] ?? '/',
    (get, set, newPath: string) => {
      const current = get(previewPathsStorageAtom);
      set(previewPathsStorageAtom, { ...current, [chatId]: newPath });
    }
  )
);

// Preview viewport modes storage - stores viewport mode per chatId
const viewportModesStorageAtom = atomWithStorage<Record<string, 'desktop' | 'mobile'>>(
  'agents:viewportModes',
  {},
  undefined,
  { getOnInit: true }
);

// atomFamily to get/set viewport mode per chatId
export const viewportModeAtomFamily = atomFamily((chatId: string) =>
  atom(
    (get) => get(viewportModesStorageAtom)[chatId] ?? 'desktop',
    (get, set, newMode: 'desktop' | 'mobile') => {
      const current = get(viewportModesStorageAtom);
      set(viewportModesStorageAtom, { ...current, [chatId]: newMode });
    }
  )
);

// Preview scales storage - stores scale per chatId
const previewScalesStorageAtom = atomWithStorage<Record<string, number>>('agents:previewScales', {}, undefined, {
  getOnInit: true
});

// atomFamily to get/set preview scale per chatId
export const previewScaleAtomFamily = atomFamily((chatId: string) =>
  atom(
    (get) => get(previewScalesStorageAtom)[chatId] ?? 100,
    (get, set, newScale: number) => {
      const current = get(previewScalesStorageAtom);
      set(previewScalesStorageAtom, { ...current, [chatId]: newScale });
    }
  )
);

// Mobile device dimensions storage - stores device settings per chatId
type MobileDeviceSettings = {
  width: number;
  height: number;
  preset: string;
};

const mobileDevicesStorageAtom = atomWithStorage<Record<string, MobileDeviceSettings>>(
  'agents:mobileDevices',
  {},
  undefined,
  { getOnInit: true }
);

// atomFamily to get/set mobile device settings per chatId
export const mobileDeviceAtomFamily = atomFamily((chatId: string) =>
  atom(
    (get) =>
      get(mobileDevicesStorageAtom)[chatId] ?? {
        width: 393,
        height: 852,
        preset: 'iPhone 16'
      },
    (get, set, newDevice: MobileDeviceSettings) => {
      const current = get(mobileDevicesStorageAtom);
      set(mobileDevicesStorageAtom, { ...current, [chatId]: newDevice });
    }
  )
);

// ============================================================================
// Unified "is sub-chat busy" state — single source of truth
// ============================================================================
//
// `subChatBusyAtom` is the ONE atom every consumer reads (through a derived
// family). It replaces the previous trio:
//   - cliRunningStatesAtom (cliBusyAtomFamily)
//   - useStreamingStatusStore (dock tab spinner, continue button)
//   - loadingSubChatsAtom (sidebar rows, kanban)
//
// Writers (only these sites):
//   - cli-state-subscriber.tsx (CLI PTY running/idle transitions)
//   - queue-processor.tsx       (builtin sub-chats — submit/finish/error)
//   - sub-chat-store.ts         (cleanup on sub-chat close)
//   - streaming-status-store.ts wrapper (active-chat.tsx mirror)
//
// Reads go through the derived families below so consumers cannot pick the
// "wrong" store and divergence is impossible.
//
// Trace prefix for writers: `[sub-chat-busy]`.

export type SubChatBusySource = 'cli' | 'builtin';

export type SubChatBusyEntry = {
  /** running = PTY/streaming actively producing output;
   *  submitted = builtin enqueued, awaiting first chunk. */
  state: 'running' | 'submitted';
  /** parentChatId is informational — null is tolerated. parent-keyed
   *  consumers (workspace row, project group header, kanban card) skip
   *  entries with null parents. */
  parentChatId: string | null;
  source: SubChatBusySource;
};

/**
 * Presence ↔ busy; absence ↔ not busy, regardless of whether the underlying
 * PTY / Chat instance is still alive. The CLI subscriber and the queue
 * processor DELETE the entry on idle/finish; consumers should never expect
 * to see a `{ state: 'idle' }` value here. This is a deliberate change vs.
 * the old `cliRunningStatesAtom`, which retained entries through idle.
 */
export const subChatBusyAtom = atom<Map<string, SubChatBusyEntry>>(new Map());

/** Per-subChat error flag — split out of the busy atom because errors persist
 *  past the busy lifetime (the dock tab keeps an AlertCircle until the user
 *  acknowledges). Written by queue-processor / use-transport-factory-deps on
 *  stream error. The base atom is a single Set so consumers needing the full
 *  list (e.g. the dock priority sync) can enumerate; the derived family is
 *  what UI components subscribe to. */
export const subChatErrorAtom = atom<Set<string>>(new Set<string>());
export const subChatErrorAtomFamily = atomFamily((subChatId: string) =>
  atom((get) => {
    if (!subChatId) return false;
    return get(subChatErrorAtom).has(subChatId);
  })
);

/** Derived: is this specific subChat busy? Replaces both `cliBusyAtomFamily`
 *  read sites AND `useStreamingStatusStore.isStreaming(subChatId)`. */
export const subChatBusyAtomFamily = atomFamily((subChatId: string) =>
  atom((get) => {
    if (!subChatId) return false;
    return get(subChatBusyAtom).has(subChatId);
  })
);

/** Derived: is this subChat in an active CLI turn? `CliStateSubscriber` tags its
 *  entries `source: 'cli'`; the queue processor tags builtin turns
 *  `source: 'builtin'`. The read-only CLI transcript uses this to feed older
 *  (non-last) messages a `'turn-active'` status so their in-flight tools render
 *  as "running" rather than "interrupted" — without affecting builtin chat
 *  rendering, which stays on its existing path. Distinct from the legacy
 *  `cliBusyAtomFamily`, which is source-AGNOSTIC (an alias of
 *  `subChatBusyAtomFamily`) — this one is `true` ONLY for `source: 'cli'`. Flips
 *  only on running↔idle transitions (never per token). */
export const subChatCliTurnActiveAtomFamily = atomFamily((subChatId: string) =>
  atom((get) => {
    if (!subChatId) return false;
    return get(subChatBusyAtom).get(subChatId)?.source === 'cli';
  })
);

/** Derived: is any sub-chat under this parent chat busy? Used by the sidebar
 *  workspace row, the project group header, and the kanban card. Keys off
 *  parentChatId so the kanban doesn't depend on a fresh chats.list query
 *  including the new sub-chat. */
export const parentChatBusyAtomFamily = atomFamily((parentChatId: string) =>
  atom((get) => {
    if (!parentChatId) return false;
    for (const entry of get(subChatBusyAtom).values()) {
      if (entry.parentChatId === parentChatId) return true;
    }
    return false;
  })
);

/** Derived: the set of busy subChatIds whose parentChatId matches. Used by
 *  surfaces that need the actual subChat membership (kanban card decoration,
 *  sub-chats sidebar row aggregations). */
export const busySubChatsByParentAtomFamily = atomFamily((parentChatId: string) =>
  atom((get) => {
    const out = new Set<string>();
    if (!parentChatId) return out;
    for (const [subChatId, entry] of get(subChatBusyAtom)) {
      if (entry.parentChatId === parentChatId) out.add(subChatId);
    }
    return out;
  })
);

// ----- Writer helpers — the ONLY way to mutate subChatBusyAtom -----
//
// These take a `setter` of the canonical `subChatBusyAtom` shape so the call
// site stays explicit about which store it touches. Callers should obtain the
// setter via `appStore.set(subChatBusyAtom, …)` or `useSetAtom(subChatBusyAtom)`.

type BusyMapSetter = (fn: (prev: Map<string, SubChatBusyEntry>) => Map<string, SubChatBusyEntry>) => void;

export const setSubChatBusy = (setter: BusyMapSetter, subChatId: string, entry: SubChatBusyEntry) => {
  setter((prev) => {
    const existing = prev.get(subChatId);
    if (
      existing &&
      existing.state === entry.state &&
      existing.parentChatId === entry.parentChatId &&
      existing.source === entry.source
    ) {
      return prev;
    }
    const next = new Map(prev);
    next.set(subChatId, entry);
    return next;
  });
};

export const clearSubChatBusy = (setter: BusyMapSetter, subChatId: string) => {
  setter((prev) => {
    if (!prev.has(subChatId)) return prev;
    const next = new Map(prev);
    next.delete(subChatId);
    return next;
  });
};

// Persisted preferences for agents page
export type SavedRepo = {
  id: string;
  name: string;
  full_name: string;
  sandbox_status?: 'not_setup' | 'in_progress' | 'ready' | 'error';
  installation_id?: string;
  isPublicImport?: boolean;
} | null;

export const lastSelectedRepoAtom = atomWithStorage<SavedRepo>('agents:lastSelectedRepo', null, undefined, {
  getOnInit: true
});

// Selected local project (persisted)
export type SelectedProject = {
  id: string;
  name: string;
  path: string;
  gitRemoteUrl?: string | null;
  gitProvider?: string | null;
  gitOwner?: string | null;
  gitRepo?: string | null;
} | null;

// Selected local project - uses window-scoped storage so each window can work with different projects
export const selectedProjectAtom = atomWithWindowStorage<SelectedProject>('agents:selectedProject', null, {
  getOnInit: true
});

export const lastSelectedAgentIdAtom = atomWithStorage<string>('agents:lastSelectedAgentId', 'claude-code', undefined, {
  getOnInit: true
});

export const lastSelectedModelIdAtom = atomWithStorage<string>('agents:lastSelectedModelId', 'opus', undefined, {
  getOnInit: true
});

// Available Claude model IDs (kept in sync with CLAUDE_MODELS in lib/models.ts)
const AVAILABLE_CLAUDE_MODEL_IDS = [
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
  'fable'
] as const;

function sanitizeModelId(candidate: string, fallback: string): string {
  return (AVAILABLE_CLAUDE_MODEL_IDS as readonly string[]).includes(candidate) ? candidate : fallback;
}

export const defaultPlanModeModelAtom = atomWithStorage<string>(
  'preferences:default-plan-mode-model',
  sanitizeModelId('opus[1m]', 'opus'),
  undefined,
  { getOnInit: true }
);

export const defaultExecuteModeModelAtom = atomWithStorage<string>(
  EXECUTE_DEFAULT_MODEL_KEY,
  sanitizeModelId('sonnet', 'opus'),
  undefined,
  { getOnInit: true }
);

export const defaultExploreModeModelAtom = atomWithStorage<string>(
  'preferences:default-explore-mode-model',
  sanitizeModelId('haiku', 'opus'),
  undefined,
  { getOnInit: true }
);

export const defaultReviewModeModelAtom = atomWithStorage<string>(
  'preferences:default-review-mode-model',
  sanitizeModelId('opus', 'opus'),
  undefined,
  { getOnInit: true }
);

// Advisor default mode (opt-in): when enabled, new Claude chats run the
// server-side advisor tool. The CLI bootstrap sends `/advisor <model>` (and
// sets CLAUDE_CODE_ENABLE_EXPERIMENTAL_ADVISOR_TOOL=1); the builtin SDK path
// passes `--advisor <model>` + the same env var. The type lists all three
// aliases the UI offers, but Claude Code rejects `fable` outright in the
// advisor role ("The model \"fable\" cannot be used as an advisor.") — it does
// NOT silently no-op, it errors the session. Default to `opus`, which Claude
// Code does accept as an advisor.
export type AdvisorModel = 'opus' | 'sonnet' | 'fable';

export const advisorEnabledAtom = atomWithStorage<boolean>('preferences:advisor-enabled', false, undefined, {
  getOnInit: true
});

export const advisorModeModelAtom = atomWithStorage<AdvisorModel>('preferences:advisor-mode-model', 'opus', undefined, {
  getOnInit: true
});

export const lastSelectedCodexModelIdAtom = atomWithStorage<string>(
  'agents:lastSelectedCodexModelId',
  DEFAULT_CODEX_MODEL_ID,
  undefined,
  { getOnInit: true }
);

export type CodexThinkingPreference = 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';

export const lastSelectedCodexThinkingAtom = atomWithStorage<CodexThinkingPreference>(
  'agents:lastSelectedCodexThinking',
  'high',
  undefined,
  { getOnInit: true }
);

export type ClaudeThinkingPreference = 'off' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

// One-time migration from the legacy boolean toggle: true → "high", false → "off".
// Only consulted the first time the new key is read (atomWithStorage keeps the user's
// choice thereafter).
function readInitialClaudeThinking(): ClaudeThinkingPreference {
  try {
    const raw = localStorage.getItem('preferences:extended-thinking-enabled');
    if (raw === null) return 'high';
    return JSON.parse(raw) === false ? 'off' : 'high';
  } catch {
    return 'high';
  }
}

export const lastSelectedClaudeThinkingAtom = atomWithStorage<ClaudeThinkingPreference>(
  'agents:lastSelectedClaudeThinking',
  readInitialClaudeThinking(),
  undefined,
  { getOnInit: true }
);

export const defaultPlanModeThinkingAtom = atomWithStorage<ClaudeThinkingPreference>(
  'preferences:default-plan-mode-thinking',
  'high',
  undefined,
  { getOnInit: true }
);

export const defaultExecuteModeThinkingAtom = atomWithStorage<ClaudeThinkingPreference>(
  EXECUTE_DEFAULT_THINKING_KEY,
  'high',
  undefined,
  { getOnInit: true }
);

export const defaultExploreModeThinkingAtom = atomWithStorage<ClaudeThinkingPreference>(
  'preferences:default-explore-mode-thinking',
  'high',
  undefined,
  { getOnInit: true }
);

export const defaultReviewModeThinkingAtom = atomWithStorage<ClaudeThinkingPreference>(
  'preferences:default-review-mode-thinking',
  'high',
  undefined,
  { getOnInit: true }
);

export const lastSelectedWorkTypeAtom = atomWithStorage<WorkType>('preferences:work-type', 'feature', undefined, {
  getOnInit: true
});

export const lastSelectedHarnessAtom = atomWithStorage<Harness>('preferences:harness', 'vibe-coding', undefined, {
  getOnInit: true
});

/** Agent harness chosen in the New Workspace wizard. Defaults to builtin. */
export const lastSelectedAgentHarnessAtom = atomWithStorage<'builtin' | 'claude-cli' | 'codex-cli'>(
  'preferences:agent-harness',
  'builtin',
  undefined,
  { getOnInit: true }
);

export const continueFromSpecExpandedAtom = atomWithStorage<boolean>(
  'preferences:spec-strip-expanded',
  true,
  undefined,
  { getOnInit: true }
);

export const specPickerOpenAtom = atom<boolean>(false);

// Storage for per-subChat Claude model selection.
// Falls back to lastSelectedModelIdAtom when sub-chat has no explicit selection yet.
const subChatModelIdsStorageAtom = atomWithStorage<Record<string, string>>('agents:subChatModelIds', {}, undefined, {
  getOnInit: true
});

export const subChatModelIdAtomFamily = atomFamily((subChatId: string) =>
  atom(
    (get) => {
      if (!subChatId) return get(lastSelectedModelIdAtom);
      return get(subChatModelIdsStorageAtom)[subChatId] ?? get(lastSelectedModelIdAtom);
    },
    (get, set, newModelId: string) => {
      if (!subChatId) {
        set(lastSelectedModelIdAtom, newModelId);
        return;
      }
      const current = get(subChatModelIdsStorageAtom);
      if (current[subChatId] === newModelId) return;
      set(subChatModelIdsStorageAtom, { ...current, [subChatId]: newModelId });
    }
  )
);

// Storage for per-subChat Codex model selection.
// Falls back to lastSelectedCodexModelIdAtom when sub-chat has no explicit selection yet.
const subChatCodexModelIdsStorageAtom = atomWithStorage<Record<string, string>>(
  'agents:subChatCodexModelIds',
  {},
  undefined,
  { getOnInit: true }
);

export const subChatCodexModelIdAtomFamily = atomFamily((subChatId: string) =>
  atom(
    (get) => {
      if (!subChatId) return get(lastSelectedCodexModelIdAtom);
      return get(subChatCodexModelIdsStorageAtom)[subChatId] ?? get(lastSelectedCodexModelIdAtom);
    },
    (get, set, newModelId: string) => {
      if (!subChatId) {
        set(lastSelectedCodexModelIdAtom, newModelId);
        return;
      }
      const current = get(subChatCodexModelIdsStorageAtom);
      if (current[subChatId] === newModelId) return;
      set(subChatCodexModelIdsStorageAtom, { ...current, [subChatId]: newModelId });
    }
  )
);

export const subChatClaudeSessionEpochAtomFamily = atomFamily((_subChatId: string) => atom(0));
export const subChatCodexSessionEpochAtomFamily = atomFamily((_subChatId: string) => atom(0));

export function bumpSessionEpoch(
  subChatId: string,
  provider: 'claude-code' | 'codex',
  set: <Value, Args extends unknown[], Result>(atomConfig: any, ...args: Args) => Result
): void {
  const targetAtom =
    provider === 'codex'
      ? subChatCodexSessionEpochAtomFamily(subChatId)
      : subChatClaudeSessionEpochAtomFamily(subChatId);
  set(targetAtom, (prev: number) => prev + 1);
}

// Storage for per-subChat Codex thinking level.
// Falls back to lastSelectedCodexThinkingAtom when sub-chat has no explicit selection yet.
const subChatCodexThinkingStorageAtom = atomWithStorage<Record<string, CodexThinkingPreference>>(
  'agents:subChatCodexThinking',
  {},
  undefined,
  { getOnInit: true }
);

export const subChatCodexThinkingAtomFamily = atomFamily((subChatId: string) =>
  atom(
    (get) => {
      if (!subChatId) return get(lastSelectedCodexThinkingAtom);
      return get(subChatCodexThinkingStorageAtom)[subChatId] ?? get(lastSelectedCodexThinkingAtom);
    },
    (get, set, newThinking: CodexThinkingPreference) => {
      if (!subChatId) {
        set(lastSelectedCodexThinkingAtom, newThinking);
        return;
      }
      const current = get(subChatCodexThinkingStorageAtom);
      if (current[subChatId] === newThinking) return;
      set(subChatCodexThinkingStorageAtom, { ...current, [subChatId]: newThinking });
    }
  )
);

// Storage for per-subChat Claude thinking level.
// Falls back to lastSelectedClaudeThinkingAtom when sub-chat has no explicit selection yet.
const subChatClaudeThinkingStorageAtom = atomWithStorage<Record<string, ClaudeThinkingPreference>>(
  'agents:subChatClaudeThinking',
  {},
  undefined,
  { getOnInit: true }
);

export const subChatClaudeThinkingAtomFamily = atomFamily((subChatId: string) =>
  atom(
    (get) => {
      if (!subChatId) return get(lastSelectedClaudeThinkingAtom);
      return get(subChatClaudeThinkingStorageAtom)[subChatId] ?? get(lastSelectedClaudeThinkingAtom);
    },
    (get, set, newThinking: ClaudeThinkingPreference) => {
      if (!subChatId) {
        set(lastSelectedClaudeThinkingAtom, newThinking);
        return;
      }
      const current = get(subChatClaudeThinkingStorageAtom);
      if (current[subChatId] === newThinking) return;
      set(subChatClaudeThinkingStorageAtom, { ...current, [subChatId]: newThinking });
    }
  )
);

// Model ID to full Claude model string mapping
export const MODEL_ID_MAP: Record<string, string> = {
  opus: 'opus',
  'opus[1m]': 'opus[1m]',
  'claude-opus-5-5': 'claude-opus-5-5',
  'claude-opus-5': 'claude-opus-5',
  'claude-opus-4-8': 'claude-opus-4-8',
  'claude-opus-4-7': 'claude-opus-4-7',
  'claude-opus-4-6': 'claude-opus-4-6',
  sonnet: 'sonnet',
  'sonnet[1m]': 'sonnet[1m]',
  haiku: 'haiku',
  fable: 'fable'
};

// Per-subChat provider override (Claude vs Codex). Runtime-only (not
// persisted); cleared when the active chat changes. Replaces the previous
// local React state so the model-switching helper can write to it from
// non-React contexts (e.g. autoswitch on plan approval or /review).
export const subChatProviderOverridesAtom = atom<Record<string, 'claude-code' | 'codex'>>({});

export const subChatProviderOverrideAtomFamily = atomFamily((subChatId: string) =>
  atom(
    (get) => get(subChatProviderOverridesAtom)[subChatId] as 'claude-code' | 'codex' | undefined,
    (get, set, next: 'claude-code' | 'codex' | null) => {
      const current = get(subChatProviderOverridesAtom);
      const prev = current[subChatId] ?? null;
      if (prev === next) return;
      const updated = { ...current };
      if (next === null) {
        delete updated[subChatId];
      } else {
        updated[subChatId] = next;
      }
      set(subChatProviderOverridesAtom, updated);
    }
  )
);

// Sidebar state - window-scoped so each window has independent sidebar visibility
export const agentsSidebarOpenAtom = atomWithWindowStorage<boolean>('agents-sidebar-open', true, { getOnInit: true });

// Sidebar width with localStorage persistence
export const agentsSidebarWidthAtom = atomWithStorage<number>('agents-sidebar-width', 224, undefined, {
  getOnInit: true
});

// Preview sidebar (right) width and open state
export const agentsPreviewSidebarWidthAtom = atomWithStorage<number>('agents-preview-sidebar-width', 500, undefined, {
  getOnInit: true
});

// Preview sidebar open state - window-scoped
export const agentsPreviewSidebarOpenAtom = atomWithWindowStorage<boolean>('agents-preview-sidebar-open', true, {
  getOnInit: true
});

// Diff sidebar (right) width (global - same width for all chats)
export const agentsDiffSidebarWidthAtom = atomWithStorage<number>('agents-diff-sidebar-width', 800, undefined, {
  getOnInit: true
});

// Changes panel (file list) width within the diff sidebar
export const agentsChangesPanelWidthAtom = atomWithStorage<number>('agents-changes-panel-width', 280, undefined, {
  getOnInit: true
});

// Changes panel collapsed state in narrow view (collapsed by default)
export const agentsChangesPanelCollapsedAtom = atomWithStorage<boolean>(
  'agents-changes-panel-collapsed',
  true, // collapsed by default
  undefined,
  { getOnInit: true }
);

// Diff view display mode - sidebar (side peek), center dialog, or fullscreen
// Defined early because diffSidebarOpenAtomFamily depends on it
export type DiffViewDisplayMode = 'side-peek' | 'center-peek' | 'full-page';

export const diffViewDisplayModeAtom = atomWithStorage<DiffViewDisplayMode>(
  'agents:diffViewDisplayMode',
  'center-peek', // default to dialog for new users
  undefined,
  { getOnInit: true }
);

// Diff sidebar open state storage - window-scoped, stores per chatId
const diffSidebarOpenStorageAtom = atomWithWindowStorage<Record<string, boolean>>(
  'agents:diffSidebarOpen',
  {},
  { getOnInit: true }
);

// Runtime open state - not persisted, used for dialog/fullscreen modes
const diffSidebarOpenRuntimeAtom = atom<Record<string, boolean>>({});

// atomFamily to get/set diff sidebar open state per chatId
// Only restores persisted state when display mode is "side-peek" (sidebar mode)
// For dialog/fullscreen modes, we use runtime state only (not auto-restored on page load)
export const diffSidebarOpenAtomFamily = atomFamily((chatId: string) =>
  atom(
    (get) => {
      const displayMode = get(diffViewDisplayModeAtom);
      const runtimeOpen = get(diffSidebarOpenRuntimeAtom)[chatId];

      // If we have a runtime value, use it (user explicitly opened/closed)
      if (runtimeOpen !== undefined) {
        return runtimeOpen;
      }

      // For initial load: only restore persisted state for sidebar mode
      // Dialog and fullscreen should not auto-open on page load
      if (displayMode !== 'side-peek') {
        return false;
      }
      return get(diffSidebarOpenStorageAtom)[chatId] ?? false;
    },
    (get, set, isOpen: boolean) => {
      // Always update runtime state
      const currentRuntime = get(diffSidebarOpenRuntimeAtom);
      set(diffSidebarOpenRuntimeAtom, { ...currentRuntime, [chatId]: isOpen });

      // Also persist for sidebar mode
      const current = get(diffSidebarOpenStorageAtom);
      set(diffSidebarOpenStorageAtom, { ...current, [chatId]: isOpen });
    }
  )
);

// Legacy global atom - kept for backwards compatibility, maps to empty string key
// TODO: Remove after migration
export const agentsDiffSidebarOpenAtom = atomWithWindowStorage<boolean>('agents-diff-sidebar-open', false, {
  getOnInit: true
});

// Focused file path in diff sidebar (for scroll-to-file feature)
// Set by AgentEditTool on click, consumed by AgentDiffView
export const agentsFocusedDiffFileAtom = atom<string | null>(null);

// Collapsed state for diff files per chat - preserved across narrow/wide layout changes
// Map<fileKey, isCollapsed>
const diffFilesCollapsedStorageAtom = atom<Record<string, Record<string, boolean>>>({});

export const diffFilesCollapsedAtomFamily = atomFamily((chatId: string) =>
  atom(
    (get) => get(diffFilesCollapsedStorageAtom)[chatId] ?? {},
    (get, set, collapsed: Record<string, boolean>) => {
      const current = get(diffFilesCollapsedStorageAtom);
      set(diffFilesCollapsedStorageAtom, { ...current, [chatId]: collapsed });
    }
  )
);

// Helpers for split view ratio management
export function getDefaultRatios(n: number): number[] {
  if (n <= 0) return [];
  return Array(n).fill(1 / n) as number[];
}

export function addPaneRatio(ratios: number[]): number[] {
  const n = ratios.length + 1;
  const scale = (n - 1) / n;
  return [...ratios.map((r) => r * scale), 1 / n];
}

export function removePaneRatio(ratios: number[], removeIdx: number): number[] {
  if (removeIdx < 0 || removeIdx >= ratios.length) return getDefaultRatios(ratios.length);
  const removed = ratios[removeIdx]!;
  const rest = ratios.filter((_, i) => i !== removeIdx);
  if (rest.length === 0) return [];
  const sum = rest.reduce((a, b) => a + b, 0);
  if (sum === 0) return getDefaultRatios(rest.length);
  const result = rest.map((r) => r + (r / sum) * removed);
  // Normalize to prevent floating-point drift
  const total = result.reduce((a, b) => a + b, 0);
  return total > 0 ? result.map((r) => r / total) : getDefaultRatios(rest.length);
}

// Sub-chats display mode - tabs (horizontal) or sidebar (vertical list)
// Window-scoped so each window can have its own layout preference
export const agentsSubChatsSidebarModeAtom = atomWithWindowStorage<'tabs' | 'sidebar'>('agents-subchats-mode', 'tabs', {
  getOnInit: true
});

// Sub-chats sidebar width (left side of chat area)
export const agentsSubChatsSidebarWidthAtom = atomWithStorage<number>('agents-subchats-sidebar-width', 200, undefined, {
  getOnInit: true
});

// Track chats with unseen changes (finished streaming but user hasn't opened them)
// Updated by onFinish callback in Chat instances
export const agentsUnseenChangesAtom = atom<Set<string>>(new Set<string>());

// Current todos state per sub-chat
// Syncs the first (creation) todo tool with subsequent updates
// Map structure: { [subChatId]: TodoState }
interface TodoItem {
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
  activeForm?: string;
}

interface TodoState {
  todos: TodoItem[];
  creationToolCallId: string | null; // ID of the tool call that created the todos
}

const allTodosStorageAtom = atom<Record<string, TodoState>>({});

// atomFamily to get/set todos per subChatId
export const currentTodosAtomFamily = atomFamily((subChatId: string) =>
  atom(
    (get) => get(allTodosStorageAtom)[makeScopeKey('todos', { subChatId })] ?? { todos: [], creationToolCallId: null },
    (get, set, newState: TodoState) => {
      const key = makeScopeKey('todos', { subChatId });
      set(allTodosStorageAtom, { ...get(allTodosStorageAtom), [key]: newState });
    }
  )
);

// Current task tools state per sub-chat (from TaskCreate/TaskUpdate/TaskList/TaskGet)
// Synced from AgentTaskToolsGroup component snapshot cache
export interface TaskToolItem {
  id: string;
  subject: string;
  description?: string;
  activeForm?: string;
  status: 'pending' | 'in_progress' | 'completed';
}

interface TaskToolState {
  tasks: TaskToolItem[];
}

const allTaskToolsStorageAtom = atom<Record<string, TaskToolState>>({});

// atomFamily to get/set task tool state per subChatId
export const currentTaskToolsAtomFamily = atomFamily((subChatId: string) =>
  atom(
    (get) => get(allTaskToolsStorageAtom)[makeScopeKey('tasks', { subChatId })] ?? { tasks: [] },
    (get, set, newState: TaskToolState) => {
      const key = makeScopeKey('tasks', { subChatId });
      set(allTaskToolsStorageAtom, { ...get(allTaskToolsStorageAtom), [key]: newState });
    }
  )
);

// Track sub-chats with unseen changes (finished streaming but user hasn't viewed them)
// Updated by onFinish callback in Chat instances
export const agentsSubChatUnseenChangesAtom = atom<Set<string>>(new Set<string>());

// Archive popover open state
export const archivePopoverOpenAtom = atom<boolean>(false);

// Search query for archive
export const archiveSearchQueryAtom = atom<string>('');

// Repository filter for archive (null = all repositories)
export const archiveRepositoryFilterAtom = atom<string | null>(null);

// Track last used mode per chat.
// Map<chatId, AgentMode>
export const lastChatModesAtom = atom<Map<string, AgentMode>>(new Map<string, AgentMode>());

// Mobile view mode - chat (default, shows NewChatForm), chats list, preview, diff, or terminal
export type AgentsMobileViewMode = 'chats' | 'chat' | 'preview' | 'diff' | 'terminal';
export const agentsMobileViewModeAtom = atom<AgentsMobileViewMode>('chat');

// Debug mode for testing first-time user experience
// Only works in development mode
export interface AgentsDebugMode {
  enabled: boolean;
  simulateNoTeams: boolean; // Simulate no teams available
  simulateNoRepos: boolean; // Simulate no repositories connected
  simulateNoReadyRepos: boolean; // Simulate only non-ready repos (in_progress/error)
  resetOnboarding: boolean; // Reset onboarding dialog on next load
  bypassConnections: boolean; // Allow going through onboarding steps even if already connected
  forceStep: 'workspace' | 'profile' | 'claude-code' | 'github' | 'discord' | null; // Force a specific onboarding step
  simulateCompleted: boolean; // Simulate onboarding as completed
}

export const agentsDebugModeAtom = atomWithStorage<AgentsDebugMode>(
  'agents:debugMode',
  {
    enabled: false,
    simulateNoTeams: false,
    simulateNoRepos: false,
    simulateNoReadyRepos: false,
    resetOnboarding: false,
    bypassConnections: false,
    forceStep: null,
    simulateCompleted: false
  },
  undefined,
  { getOnInit: true }
);

// Changed files per sub-chat for tracking edits/writes
// Map<subChatId, FileChange[]>
export interface SubChatFileChange {
  filePath: string;
  displayPath: string;
  additions: number;
  deletions: number;
}

export const subChatFilesAtom = atom<Map<string, SubChatFileChange[]>>(new Map());

// Mapping from subChatId to chatId (workspace ID) for aggregating stats
// Map<subChatId, chatId>
export const subChatToChatMapAtom = atom<Map<string, string>>(new Map());

// Filter files for diff sidebar (null = show all files)
// When set, AgentDiffView will only show files matching these paths
export const filteredDiffFilesAtom = atom<string[] | null>(null);

// Selected file path in diff sidebar (for highlighting in file list and showing in diff view)
// Using atom instead of useState to prevent re-renders of unrelated components
export const selectedDiffFilePathAtom = atom<string | null>(null);

// PR creation loading state - atom to allow ChatViewInner to reset it after sending message
export const isCreatingPrAtom = atom<boolean>(false);

// Filter by subchat ID for diff sidebar and changes panel (null = show all)
// When set by Review button, both diff view and file list filter to this subchat's files
export const filteredSubChatIdAtom = atom<string | null>(null);

// Selected commit for viewing in diff view
// null = show working tree diff (current behavior)
// When set, diff view shows files from this commit instead of working tree
export type SelectedCommit = {
  hash: string;
  shortHash: string;
  message: string;
  description?: string;
  author?: string;
  date?: Date;
} | null;
export const selectedCommitAtom = atom<SelectedCommit>(null);

// Active tab in diff sidebar (Changes/History)
// Exposed as atom so external components (e.g. git activity badges) can switch tabs
export const diffActiveTabAtom = atom<'changes' | 'history'>('changes');

// Per-subChat pending-message atom families.
//
// These were previously six global singletons that carried `{ subChatId, message }`
// payloads, with a `sendPendingMessage` service rejecting the wrong subChat. That
// shape was racy when two ChatViewInner panels were mounted simultaneously (split
// pane, OpenSpec + CLI sidebar, two CLI panels in the same worktree): a setter
// for subChat B would overwrite a still-pending payload for subChat A, and A's
// action would silently never fire. The per-subChat keying invariant
// (apps/desktop/AGENTS.md → Per-subChat isolation invariant) now forbids this
// pattern: any state whose lifecycle is tied to a single subChat MUST be keyed
// by subChatId via atomFamily. The atom value is now just the message body
// (or `true` for the trigger-only Build Plan family); subChatId is implicit in
// the family key.

// Pending PR message to send to chat
// Set by ChatView when "Create PR" is clicked, consumed by ChatViewInner
export const pendingPrMessageAtomFamily = atomFamily((_subChatId: string) => atom<string | null>(null));

// Pending Review message to send to chat
// Set by ChatView when "Review" is clicked, consumed by ChatViewInner
export const pendingReviewMessageAtomFamily = atomFamily((_subChatId: string) => atom<string | null>(null));

// Pending "Fix issues" from review card — sends a fix-review-issues prompt
// Set by AgentReviewTool, consumed by ChatViewInner
export const pendingFixReviewIssuesAtomFamily = atomFamily((_subChatId: string) => atom<string | null>(null));

// Pending merge conflict resolution message to send to chat
// Set when user clicks "Fix Conflicts" button, consumed by ChatViewInner
export const pendingConflictResolutionMessageAtomFamily = atomFamily((_subChatId: string) => atom<string | null>(null));

// Pending merge-base message to send to chat (Status widget "Merge from base" action)
export const pendingMergeBaseMessageAtomFamily = atomFamily((_subChatId: string) => atom<string | null>(null));

// Pending Continue trigger. The body is always the literal string "Continue";
// the atom is just a boolean flag flipped on by the Continue button.
export const pendingContinueMessageAtomFamily = atomFamily((_subChatId: string) => atom<boolean>(false));

// Pending auth retry - stores failed message when auth-error occurs
// After successful OAuth flow, this triggers automatic retry of the message
export type PendingAuthRetryMessage = {
  subChatId: string; // Required: only retry in the correct chat
  provider: 'claude-code' | 'codex';
  prompt: string;
  images?: Array<{
    base64Data: string;
    mediaType: string;
    filename?: string;
  }>;
  readyToRetry: boolean; // Only retry when this is true (set by modal on OAuth success)
};
export const pendingAuthRetryMessageAtom = atom<PendingAuthRetryMessage | null>(null);

// Pending chat history file to inject into a newly created sub-chat
// Set when user switches provider mid-chat, consumed by ChatInputArea on mount
export interface PendingChatHistory {
  subChatId: string;
  file: {
    id: string;
    filePath: string;
    filename: string;
    size: number;
    preview: string;
    createdAt: Date;
    kind: 'chatHistory';
  };
}
export const pendingChatHistoryAtom = atom<PendingChatHistory | null>(null);

// Last selected branch per project (persisted)
// Maps projectId -> { name: string, type: "local" | "remote" }
// Custom storage with migration from old string format
const lastSelectedBranchesStorage = {
  getItem: (key: string, initialValue: Record<string, { name: string; type: 'local' | 'remote' }>) => {
    const storedValue = localStorage.getItem(key);
    if (!storedValue) return initialValue;

    try {
      const parsed = JSON.parse(storedValue);

      // Migrate old format: Record<string, string> -> Record<string, { name, type }>
      const migrated: Record<string, { name: string; type: 'local' | 'remote' }> = {};
      for (const [projectId, value] of Object.entries(parsed)) {
        if (typeof value === 'string') {
          // Old format: string branch name -> assume "local" type
          migrated[projectId] = { name: value, type: 'local' };
        } else if (value && typeof value === 'object' && 'name' in value && 'type' in value) {
          // New format: already migrated
          migrated[projectId] = value as { name: string; type: 'local' | 'remote' };
        }
      }

      // Save migrated data back to localStorage
      if (Object.keys(migrated).length > 0) {
        localStorage.setItem(key, JSON.stringify(migrated));
      }

      return migrated;
    } catch {
      return initialValue;
    }
  },
  setItem: (key: string, value: Record<string, { name: string; type: 'local' | 'remote' }>) => {
    localStorage.setItem(key, JSON.stringify(value));
  },
  removeItem: (key: string) => {
    localStorage.removeItem(key);
  }
};

export const lastSelectedBranchesAtom = atomWithStorage<Record<string, { name: string; type: 'local' | 'remote' }>>(
  'agents:lastSelectedBranches',
  {},
  lastSelectedBranchesStorage,
  { getOnInit: true }
);

// Compacting status per sub-chat
// Set<subChatId> - subChats currently being compacted
export const compactingSubChatsAtom = atom<Set<string>>(new Set<string>());

// Track IDs of chats/subchats created in this browser session (NOT persisted - resets on reload)
// Used to determine whether to show placeholder + typewriter effect
export const justCreatedIdsAtom = atom<Set<string>>(new Set<string>());

// Pending user questions from AskUserQuestion tool
// Set when Claude requests user input, cleared when answered or skipped.
// Messages live in the shared module so all three harnesses agree on the text.
export { QUESTIONS_SKIPPED_MESSAGE, QUESTIONS_TIMED_OUT_MESSAGE } from '@/../shared/ask-user-question';

export type PendingUserQuestion = {
  subChatId: string;
  parentChatId: string;
  toolUseId: string;
  questions: Array<{
    question: string;
    header: string;
    options: Array<{ label: string; description: string }>;
    multiSelect: boolean;
  }>;
  /** Discriminates SDK vs CLI tool-call origin. Absent means SDK. */
  source?: 'sdk' | 'cli';
  /** For CLI questions: the requestId used to resolve the pending MCP tool call. */
  requestId?: string;
};
// Map<subChatId, PendingUserQuestion> - supports multiple pending questions across workspaces
export const pendingUserQuestionsAtom = atom<Map<string, PendingUserQuestion>>(new Map());

// Legacy type alias for backwards compatibility
export type PendingUserQuestions = PendingUserQuestion;

// Expired user questions - questions that timed out but should still be answerable
// When answered, responses are sent as normal user messages instead of tool approvals
// Map<subChatId, PendingUserQuestion>
export const expiredUserQuestionsAtom = atom<Map<string, PendingUserQuestion>>(new Map());

// Pending "Build plan" trigger — per-subChat boolean flag. Was previously a
// global `string | null` atom carrying the subChatId; converted to atomFamily
// so two subChats can have independent pending-approval state (see the
// per-subChat isolation invariant in apps/desktop/AGENTS.md).
export const pendingBuildPlanAtomFamily = atomFamily((_subChatId: string) => atom<boolean>(false));

// Store AskUserQuestion results by toolUseId for real-time updates
// Map<toolUseId, result>
export const askUserQuestionResultsAtom = atom<Map<string, unknown>>(new Map());

// Unified undo stack for workspace and sub-chat archivation
// Supports Cmd+Z to restore the last archived item (workspace or sub-chat)
export type UndoItem =
  | { type: 'workspace'; chatId: string; timeoutId: ReturnType<typeof setTimeout>; isRemote?: boolean }
  | { type: 'subchat'; subChatId: string; chatId: string; timeoutId: ReturnType<typeof setTimeout> };

export const undoStackAtom = atom<UndoItem[]>([]);

// Viewed files state for diff review (GitHub-style "Viewed" checkbox)
// Tracks which files have been reviewed with content hash to detect changes
export type ViewedFileState = {
  viewed: boolean;
  contentHash: string; // Hash of diffText when marked as viewed
};

// Storage atom for viewed files per chat
// Structure: { [chatId]: { [fileKey]: ViewedFileState } }
const viewedFilesStorageAtom = atomWithStorage<Record<string, Record<string, ViewedFileState>>>(
  'agents:viewedFiles',
  {},
  undefined,
  { getOnInit: true }
);

// atomFamily to get/set viewed files per chatId
export const viewedFilesAtomFamily = atomFamily((chatId: string) =>
  atom(
    (get) => get(viewedFilesStorageAtom)[chatId] ?? {},
    (get, set, newState: Record<string, ViewedFileState>) => {
      const current = get(viewedFilesStorageAtom);
      set(viewedFilesStorageAtom, { ...current, [chatId]: newState });
    }
  )
);

// Open Locally dialog trigger - set to chatId to open dialog for that chat
export const openLocallyChatIdAtom = atom<string | null>(null);

// Current plan path storage - stores per subChatId (runtime only, not persisted).
// Storage key is the canonical scope key so producers and consumers can never
// disagree on the slot. See lib/scope-key.ts.
const currentPlanPathStorageAtom = atom<Record<string, string | null>>({});

// atomFamily to get/set current plan path per subChatId
export const currentPlanPathAtomFamily = atomFamily((subChatId: string) =>
  atom(
    (get) => get(currentPlanPathStorageAtom)[makeScopeKey('plan', { subChatId })] ?? null,
    (get, set, planPath: string | null) => {
      const key = makeScopeKey('plan', { subChatId });
      set(currentPlanPathStorageAtom, { ...get(currentPlanPathStorageAtom), [key]: planPath });
    }
  )
);

type VirtualPlanContent = {
  title?: string;
  content: string;
};

const virtualPlanContentStorageAtom = atom<Record<string, VirtualPlanContent>>({});

export const virtualPlanContentAtomFamily = atomFamily((planPath: string) =>
  atom(
    (get) => get(virtualPlanContentStorageAtom)[planPath] ?? null,
    (get, set, content: VirtualPlanContent | null) => {
      const current = get(virtualPlanContentStorageAtom);
      if (content === null) {
        const rest = { ...current };
        delete rest[planPath];
        set(virtualPlanContentStorageAtom, rest);
        return;
      }
      set(virtualPlanContentStorageAtom, { ...current, [planPath]: content });
    }
  )
);

// Per-sub-chat plan edit refetch trigger - incremented when an Edit on a plan file completes
// Used to trigger sidebar refetch when plan content changes
const planEditRefetchTriggerStorageAtom = atom<Record<string, number>>({});

export const planEditRefetchTriggerAtomFamily = atomFamily((subChatId: string) =>
  atom(
    (get) => get(planEditRefetchTriggerStorageAtom)[makeScopeKey('plan-refetch', { subChatId })] ?? 0,
    (get, set) => {
      const key = makeScopeKey('plan-refetch', { subChatId });
      const current = get(planEditRefetchTriggerStorageAtom);
      set(planEditRefetchTriggerStorageAtom, { ...current, [key]: (current[key] ?? 0) + 1 });
    }
  )
);

// Per-scope "agent finished" tick. Incremented when an agent run finishes
// (Claude or Codex) for a given sub-chat or parent chat. Widgets in the
// Details Sidebar subscribe to this and decide their own refresh behavior.
const agentFinishedTickStorageAtom = atom<Record<string, number>>({});

export const agentFinishedTickAtomFamily = atomFamily((scopeId: string) =>
  atom(
    (get) => get(agentFinishedTickStorageAtom)[scopeId] ?? 0,
    (get, set) => {
      const current = get(agentFinishedTickStorageAtom);
      set(agentFinishedTickStorageAtom, {
        ...current,
        [scopeId]: (current[scopeId] ?? 0) + 1
      });
    }
  )
);

/**
 * Backwards-compatible alias over `subChatBusyAtomFamily`. Historical CLI
 * consumers (`ChatCliSurface` for the workflow notch's `isStreaming`,
 * `useWorkflowSnapshot`, `ChatInputArea`) keep their imports.
 *
 * The truth is `subChatBusyAtom` (declared near the top of this file). This
 * family is a thin re-export; new code should import `subChatBusyAtomFamily`
 * directly.
 *
 * NOTE: this is a DERIVED atomFamily. The TS compiler will reject any attempt
 * to `useSetAtom(cliBusyAtomFamily(id))`; CLI busy state must flow through
 * `subChatBusyAtom` written by the global `<CliStateSubscriber/>`.
 */
export const cliBusyAtomFamily = subChatBusyAtomFamily;

// Per-subChat hard-reset dialog open state. Shared between ChatCliSurface (which
// owns doHardReset and the AlertDialog) and CliPromptBar (which owns the trigger button).
export const subChatHardResetDialogOpenAtomFamily = atomFamily((_subChatId: string) => atom(false));

// Per-subChat CLI restart handler. Registered by ChatCliSurface on mount; CliPromptBar
// reads it to trigger an explicit restart (kill + respawn + re-inject first user message).
// null = not mounted or builtin harness.
export const subChatCliRestartHandlerAtomFamily = atomFamily((_subChatId: string) =>
  atom<(() => Promise<void>) | null>(null)
);

// ============================================================================
// Diff Data Cache (per workspace) - prevents data loss when switching workspaces
// ============================================================================

// ParsedDiffFile type (same as in shared/changes-types.ts but avoiding import cycle)
export interface CachedParsedDiffFile {
  key: string;
  oldPath: string;
  newPath: string;
  diffText: string;
  isBinary: boolean;
  additions: number;
  deletions: number;
  isValid: boolean;
  fileLang: string | null;
  isNewFile: boolean;
  isDeletedFile: boolean;
}

export interface DiffStatsCache {
  fileCount: number;
  additions: number;
  deletions: number;
  isLoading: boolean;
  hasChanges: boolean;
}

export interface WorkspaceDiffCache {
  parsedFileDiffs: CachedParsedDiffFile[] | null;
  diffStats: DiffStatsCache;
  prefetchedFileContents: Record<string, string>;
  diffContent: string | null;
}

// Default stats for loading state
const DEFAULT_DIFF_STATS: DiffStatsCache = {
  fileCount: 0,
  additions: 0,
  deletions: 0,
  isLoading: true,
  hasChanges: false
};

// Runtime cache for diff data per workspace (not persisted)
const workspaceDiffCacheStorageAtom = atom<Record<string, WorkspaceDiffCache>>({});

// Default cache value
const DEFAULT_DIFF_CACHE: WorkspaceDiffCache = {
  parsedFileDiffs: null,
  diffStats: DEFAULT_DIFF_STATS,
  prefetchedFileContents: {},
  diffContent: null
};

export const workspaceDiffCacheAtomFamily = atomFamily((chatId: string) =>
  atom(
    (get) => get(workspaceDiffCacheStorageAtom)[chatId] ?? DEFAULT_DIFF_CACHE,
    (get, set, update: WorkspaceDiffCache | ((prev: WorkspaceDiffCache) => WorkspaceDiffCache)) => {
      const current = get(workspaceDiffCacheStorageAtom);
      const prevCache = current[chatId] ?? DEFAULT_DIFF_CACHE;
      const newCache = typeof update === 'function' ? update(prevCache) : update;
      set(workspaceDiffCacheStorageAtom, {
        ...current,
        [chatId]: newCache
      });
    }
  )
);

// ============================================================================
// CHAT MODE FSM STATE
// ============================================================================
//
// Per-subChatId container for the chat-mode FSM state (see
// `machines/chat-mode-machine.ts`). Used by `mode-switch-service`,
// `plan-approval-service` for `readState` / `writeState` deps.
//
// Stored as an atom family — non-reactive on purpose. Consumers that want to
// react to the FSM state (e.g., the toggle UI gating on `activity === "idle"`)
// should derive it from other signals (`useChat.status`); the FSM atom is
// just a container the services read/write through their deps interface.
//
// Initial state defaults to `mode: "execute"` (matches execute-mode runtime
// fallback). The hydration loop will overwrite this from the DB the first time
// it sees a sub-chat with a persisted mode.
//
// Storage isn't needed — the FSM state is derivable from `subChatMode` +
// `useChat.status` after a fresh launch. The atom is in-memory only.
import { initialChatModeState, type ChatModeState } from '../machines/chat-mode-machine';

export const chatModeFsmStateAtomFamily = atomFamily((_subChatId: string) =>
  atom<ChatModeState>(initialChatModeState('execute'))
);

/**
 * Refresh trigger for the per-workspace diff cache.
 *
 * `fetchDiffStats` (in `active-chat.tsx`) calls the **vanilla** trpcClient
 * (`trpcClient.chats.getParsedDiff.query`), so invalidating the React Query
 * cache via `trpcUtils.chats.getParsedDiff.invalidate` does NOT cause it to
 * re-run. The diff content stays stale until one of the natural triggers
 * fires (mount, sidebar open, file-change listener, stream finish).
 *
 * To let UI surfaces (e.g. the dock diff panel's Refresh button) ask
 * `active-chat.tsx` to re-fetch immediately, we expose this counter atom.
 * Bumping it (`set((n) => n + 1)`) trips a `useEffect` in `ChatViewInner`
 * that re-runs `fetchDiffStats`. Per-chatId so refreshes don't fan out
 * across workspaces.
 */
export const workspaceDiffRefreshTickAtomFamily = atomFamily((_chatId: string) => atom(0));

// Show raw JSON for each message in chat (dev only)
export const showMessageJsonAtom = atomWithStorage<boolean>('agents:showMessageJson', false, undefined, {
  getOnInit: true
});

// ============================================================================
// DESKTOP VIEW NAVIGATION (Automations / Inbox)
// ============================================================================

// Desktop view mode - takes priority over chat-based rendering
// null = default behavior (chat/new-chat/kanban)
export type DesktopView =
  | 'automations'
  | 'automations-detail'
  | 'inbox'
  | 'my-work'
  | 'settings'
  | 'usage'
  | 'project-stats'
  | 'time'
  | null;
export const desktopViewAtom = atom<DesktopView>(null);

// Usage page — persisted user preferences
export type UsagePeriod = '7d' | '30d' | '90d' | 'all';
export type UsageSourceFilter = 'claude' | 'codex' | 'all';
export const usagePeriodAtom = atomWithStorage<UsagePeriod>('usage-period', '30d');
export const usageSourceAtom = atomWithStorage<UsageSourceFilter>('usage-source', 'all');

// Time / billing page — persisted user preferences
export type TimePeriod = 'today' | 'week' | '7d' | '30d' | 'thisMonth' | 'lastMonth' | 'all';
export type TimeSpendAxis = 'harness' | 'provider';
export const timePeriodAtom = atomWithStorage<TimePeriod>('time-period', 'thisMonth');
export const timeSpendAxisAtom = atomWithStorage<TimeSpendAxis>('time-spend-axis', 'harness');

// Project statistics page
export type ProjectStatsPeriod = '7d' | '30d' | '90d' | '1y' | 'all';
export const projectStatsTargetIdAtom = atom<string | null>(null);
export const projectStatsPeriodAtom = atomWithStorage<ProjectStatsPeriod>('project-stats-period', '90d');

// Which automation is being viewed/edited (ID or "new" for creation)
export const automationDetailIdAtom = atom<string | null>(null);

// Template params passed when navigating from "Use Template" to create
export type AutomationTemplateParams = {
  name: string;
  platform: string;
  trigger: string;
  instructions: string;
} | null;
export const automationTemplateParamsAtom = atom<AutomationTemplateParams>(null);

// Selected chat within inbox (separate from main selectedAgentChatIdAtom)
export const inboxSelectedChatIdAtom = atom<string | null>(null);

// Inbox sidebar width
export const agentsInboxSidebarWidthAtom = atomWithStorage<number>('agents-inbox-sidebar-width', 240, undefined, {
  getOnInit: true
});

// Inbox mobile view mode
export type InboxMobileViewMode = 'list' | 'chat';
export const inboxMobileViewModeAtom = atom<InboxMobileViewMode>('list');

// Settings inner sidebar widths (for MCP, Skills, Agents two-panel layouts)
// Non-persisted — resets to default on re-render
export const settingsMcpSidebarWidthAtom = atom(240);
export const settingsSkillsSidebarWidthAtom = atom(240);
export const settingsAgentsSidebarWidthAtom = atom(240);
export const settingsPluginsSidebarWidthAtom = atom(240);
export const settingsKeyboardSidebarWidthAtom = atom(240);
export const settingsProjectsSidebarWidthAtom = atom(240);

// File viewer display mode - sidebar (side peek), center dialog, or fullscreen
export type FileViewerDisplayMode = 'side-peek' | 'center-peek' | 'full-page';

export const fileViewerDisplayModeAtom = atomWithStorage<FileViewerDisplayMode>(
  'agents:fileViewerDisplayMode',
  'side-peek',
  undefined,
  { getOnInit: true }
);

// File viewer sidebar width (persisted)
export const fileViewerSidebarWidthAtom = atomWithStorage<number>('agents:fileViewerSidebarWidth', 500, undefined, {
  getOnInit: true
});

// File viewer word wrap preference (persisted)
export const fileViewerWordWrapAtom = atomWithStorage<boolean>('agents:fileViewerWordWrap', false, undefined, {
  getOnInit: true
});

// File viewer font size (persisted), clamped to 11-22 px
export const fileViewerFontSizeAtom = atomWithStorage<number>('agents:fileViewerFontSize', 13, undefined, {
  getOnInit: true
});

// File viewer minimap preference (persisted)
export const fileViewerMinimapAtom = atomWithStorage<boolean>('agents:fileViewerMinimap', true, undefined, {
  getOnInit: true
});

// File viewer line numbers preference (persisted)
export const fileViewerLineNumbersAtom = atomWithStorage<boolean>('agents:fileViewerLineNumbers', true, undefined, {
  getOnInit: true
});

// File viewer sticky scroll preference (persisted)
export const fileViewerStickyScrollAtom = atomWithStorage<boolean>('agents:fileViewerStickyScroll', false, undefined, {
  getOnInit: true
});

// File viewer render whitespace preference (persisted)
export type FileViewerWhitespace = 'none' | 'selection' | 'all';
export const fileViewerWhitespaceAtom = atomWithStorage<FileViewerWhitespace>(
  'agents:fileViewerWhitespace',
  'selection',
  undefined,
  { getOnInit: true }
);

// File viewer bracket pair colorization preference (persisted)
export const fileViewerBracketPairsAtom = atomWithStorage<boolean>('agents:fileViewerBracketPairs', true, undefined, {
  getOnInit: true
});

// File viewer open state - stores the currently open file path per chatId
const fileViewerOpenStorageAtom = atom<Record<string, string | null>>({});

// Recently opened files - ordered list (most recent first), max 50
const MAX_RECENT_FILES = 50;
export const recentlyOpenedFilesAtom = atom<string[]>([]);

export const fileViewerOpenAtomFamily = atomFamily((chatId: string) =>
  atom(
    (get) => get(fileViewerOpenStorageAtom)[chatId] ?? null,
    (get, set, filePath: string | null) => {
      const current = get(fileViewerOpenStorageAtom);
      set(fileViewerOpenStorageAtom, { ...current, [chatId]: filePath });
      // Track in recently opened files
      if (filePath) {
        const recent = get(recentlyOpenedFilesAtom);
        const filtered = recent.filter((p) => p !== filePath);
        set(recentlyOpenedFilesAtom, [filePath, ...filtered].slice(0, MAX_RECENT_FILES));
      }
    }
  )
);

/**
 * Global pending scroll target for the file viewer. Set by Search tab on
 * result click, read by FileViewerSidebar after mount + content load.
 * `nonce` ensures clicking the same {path, line} twice still re-scrolls.
 */
export interface FileViewerScrollTarget {
  path: string;
  line: number;
  nonce: number;
}

export const fileViewerScrollTargetAtom = atom<FileViewerScrollTarget | null>(null);

// New-workspace surface: file Explore / Search side panel + file viewer state.
// Non-persistent (per-window, in-memory) — resets on window close.
export type NewWorkspaceSidePanelMode = 'explore' | 'search' | 'my-work' | null;
export const newWorkspaceSidePanelModeAtom = atom<NewWorkspaceSidePanelMode>(null);
export const newWorkspaceViewerFileAtom = atom<string | null>(null);
export const newWorkspaceSidePanelWidthAtom = atom(280);
export const newWorkspaceFileViewerWidthAtom = atom(560);

/**
 * Set of subChatIds that this window does NOT own.
 * Written by useSubChatOwnership when a claim is denied or ownership changes.
 * ChatInputArea reads this to disable the Send button for non-owner panels.
 */
export const subChatNonOwnerSetAtom = atom<ReadonlySet<string>>(new Set<string>());

// ──────────────────────────────────────────────────────────────────────────────
// CLI conversation pane (split view inside ChatCliSurface)
//
// Layout terminology:
//   'vertical'   = panes side-by-side (chat-left, CLI-right) — default
//   'horizontal' = panes stacked (chat-top, CLI-bottom)
//   'off'        = CLI only (conversation pane hidden)
//
// The CliConversationPane is read-only: it renders the JSONL-ingested
// transcript that lives in the messages table. Setting layout='off' hides
// the pane entirely; size atoms persist the user's chosen split ratio.
// ──────────────────────────────────────────────────────────────────────────────
export type CliSplitLayout = 'off' | 'vertical' | 'horizontal';

const cliSplitLayoutsAtom = atomWithStorage<Record<string, CliSplitLayout>>('agents:cliSplitLayouts', {}, undefined, {
  getOnInit: true
});

export const cliSplitLayoutAtomFamily = atomFamily((subChatId: string) =>
  atom(
    (get) => get(cliSplitLayoutsAtom)[subChatId] ?? 'horizontal',
    (get, set, next: CliSplitLayout) => {
      const current = get(cliSplitLayoutsAtom);
      set(cliSplitLayoutsAtom, { ...current, [subChatId]: next });
    }
  )
);

const cliSplitSizesAtom = atomWithStorage<Record<string, number>>('agents:cliSplitSizes', {}, undefined, {
  getOnInit: true
});

/** Stored as the size (0-100) of the FIRST panel (chat) in the split. */
export const cliSplitSizeAtomFamily = atomFamily((subChatId: string) =>
  atom(
    (get) => get(cliSplitSizesAtom)[subChatId] ?? 70,
    (get, set, next: number) => {
      const current = get(cliSplitSizesAtom);
      set(cliSplitSizesAtom, { ...current, [subChatId]: Math.max(10, Math.min(90, next)) });
    }
  )
);
