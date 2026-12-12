import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import { observable } from '@trpc/server/observable';
import { getProviderForModelId } from '../../../../shared/provider-from-model';
import { cliMcpReminder } from '../../../../shared/cli-mcp-reminder';
import { buildCliInitialInputChunks } from '../../cli-harness/bootstrap-chunks';
import { stripClaudeCliEnvelopes, stripCodexUserEnvelopes } from '../../../../shared/cli-text-envelopes';
import {
  ensurePlanWritten,
  extractPlanTitleFromContent,
  getPlanFilePath,
  hasPlan,
  markApproved,
  onPlanWritten,
  readCurrentPlan
} from '../../plans/plan-store';
import { hasReview, readCurrentReview, onReviewWritten, markAccepted } from '../../reviews/review-store';
import { onTasksWritten, readTasks } from '../../tasks/task-store';
import { onFileChangesNotified, readFileChanges } from '../../file-changes/file-changes-store';
import { app, BrowserWindow, safeStorage } from 'electron';
import * as fs from 'fs/promises';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import * as path from 'path';
import simpleGit from 'simple-git';
import { z } from 'zod';
import { trackPRCreated, trackWorkspaceArchived, trackWorkspaceCreated, trackWorkspaceDeleted } from '../../analytics';
import { anthropicAccounts, anthropicSettings, chats, getDatabase, messages, projects, subChats } from '../../db';
import { readMessagesFromTable, readMessagesForSubChats, replaceMessagesInTable } from '../../db/messages-table';
import { computeFileStatsFromMessages } from '../../file-stats';
import {
  createWorktreeForChat,
  deleteLocalBranch,
  getWorktreeDiff,
  removeWorktree,
  sanitizeProjectName
} from '../../git';
import { removeSubChatArtifacts } from '../../sub-chat-artifacts/orphan-sweep';
import { fetchPRStatus, fetchPRComments, invalidatePRCache, mergePR, updatePRTitle } from '../../git/providers';
import type { WorktreeSetupResult } from '../../git/worktree-config';
import { computeContentHash, gitCache } from '../../git/cache';
import { splitUnifiedDiffByFile } from '../../git/diff-parser';
import { applyRollbackStash } from '../../git/stash';
import { repairSubChatModeForHydration } from '../../sub-chat-mode';
import { checkOllamaStatus } from '../../ollama';
import { resolveClaudeRestAuth } from '../../claude-title-auth';
import { getPrompt } from '../../prompts/prompt-service';
import { terminalManager } from '../../terminal/manager';
import {
  claimOwnership,
  releaseOwnership,
  releaseAllForSubChat,
  takeOverOwnership,
  getOwner,
  addOwnershipListener
} from '../../sub-chat-artifacts/ownership-registry';
import { publicProcedure, router } from '../index';
import { abortClaudeSessionsForSubChats } from './claude';
import { cleanupCodexAppServerSubChat } from './codex';
import { writeSessionPastedImage } from './files';
import {
  onCliUserQuestion,
  onCliUserQuestionExpired,
  onCliUserQuestionCleared,
  getPendingForSubChat,
  pendingCliQuestions,
  rejectAllForSubChat
} from '../../mcp/pending-cli-questions';
import type { CliUserQuestionEntry } from '../../mcp/pending-cli-questions';
import { timedSync } from '../../perf/slow-op';
import { walkNewestFirst } from './newest-first-walk';
import {
  parseClaudeCommitResponse,
  parseOllamaCommitResponse,
  buildHeuristicCommitMessage
} from './commit-message-helpers';

/** Shape of a parsed part on the first stored user message (text + attachments). */
type FirstMessagePart = {
  type: string;
  text?: string;
  data?: { url?: string; mediaType?: string; filename?: string; base64Data?: string };
  filePath?: string;
  content?: string;
};

/**
 * Collect absolute, CLI-readable file paths for the attachments on the first user
 * message. `data-image` parts carry only base64, so they're written to the sub-chat's
 * session `pasted/` dir (sandbox-whitelisted) to give them a path; `file-content`
 * parts already carry a path (resolved against `cwd` when relative). Used by
 * `buildCliBootstrap` so the bootstrap string can point the CLI at the attachments.
 */
async function collectAttachmentPaths(
  parts: FirstMessagePart[],
  subChatId: string,
  cwd: string | undefined
): Promise<string[]> {
  const paths: string[] = [];
  let imageIdx = 0;
  for (const part of parts) {
    if (part.type === 'data-image' && part.data?.base64Data) {
      const mediaType = part.data.mediaType ?? 'image/png';
      const ext = (mediaType.split('/')[1] ?? 'png').replace('jpeg', 'jpg');
      const rawName = part.data.filename?.replace(/[/\\\0]/g, '_').trim();
      // Deterministic filename so a restart re-derives the same path instead of
      // piling up duplicate files on every relaunch.
      const filename = `attachment-${imageIdx}-${rawName || `image.${ext}`}`;
      const idxForLog = imageIdx;
      imageIdx++;
      try {
        const { filePath } = await writeSessionPastedImage({
          subChatId,
          base64Data: part.data.base64Data,
          mediaType,
          filename
        });
        paths.push(filePath);
      } catch (err) {
        console.warn(
          `[buildCliBootstrap] attachment-image-write-failed sub=${subChatId} idx=${idxForLog} err=${String(err)}`
        );
      }
    } else if (part.type === 'file-content' && part.filePath) {
      const abs = path.isAbsolute(part.filePath)
        ? part.filePath
        : cwd
          ? path.resolve(cwd, part.filePath)
          : part.filePath;
      paths.push(abs);
    }
  }
  return paths;
}

type WorktreeSetupFailurePayload = {
  kind: 'create-failed' | 'setup-failed';
  message: string;
  projectId: string;
};

/**
 * Immutable-harness rule enforcement (harness-immutable).
 * Throw if any caller attempts to set `harness` on an existing subChat row.
 * Zod schemas on current mutations never include `harness`, but this guard
 * makes the invariant auditable and prevents future regressions.
 */
function assertHarnessNotInPatch(patch: object, mutationName: string): void {
  if ('harness' in patch) {
    console.error(`[harness-immutable] mutation=${mutationName} attempted to set harness — rejected`);
    throw new Error('[harness-immutable] harness is write-once; it cannot be updated on an existing subChat');
  }
}

function sendWorktreeSetupFailure(windowId: number | null, payload: WorktreeSetupFailurePayload): void {
  const targets: BrowserWindow[] = [];

  if (windowId !== null) {
    const window = BrowserWindow.fromId(windowId);
    if (window && !window.isDestroyed()) {
      targets.push(window);
    }
  }

  if (targets.length === 0) {
    targets.push(...BrowserWindow.getAllWindows());
  }

  for (const window of targets) {
    if (window.isDestroyed()) continue;
    window.webContents.send('worktree:setup-failed', payload);
  }
}

// Strip title-only mention tokens before using a message as a fallback name
// or as LLM input for title generation.
function stripTitleMentionTokens(message: string): string {
  return message
    .replace(/@\[(?:quote|diff|pasted|chatHistory):[^\]]+\]/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

// Fallback to user message if AI generation fails. 255-char cap is a
// safety floor against pathological pasted prompts bloating the row;
// any sane title fits well within it and the UI handles overflow.
function getFallbackName(userMessage: string): string {
  return stripTitleMentionTokens(userMessage).slice(0, 255) || 'New Chat';
}

function parseMcpContentJson(value: any): any | null {
  const content = Array.isArray(value?.content) ? value.content : [];
  const firstText = content.find((item: any) => typeof item?.text === 'string');
  if (!firstText?.text) return null;

  try {
    return JSON.parse(firstText.text);
  } catch {
    return null;
  }
}

function getPlanFromPlanWritePart(part: any): any | null {
  const candidates = [
    part?.input?.plan,
    part?.input?.args?.plan,
    part?.input?.arguments?.plan,
    part?.args?.plan,
    part?.output?.plan,
    part?.result?.plan,
    part?.output?.structuredContent?.plan,
    part?.result?.structuredContent?.plan,
    parseMcpContentJson(part?.output)?.plan,
    parseMcpContentJson(part?.result)?.plan
  ];

  return candidates.find((plan) => plan && typeof plan === 'object') || null;
}

/**
 * Generate text using local Ollama model
 * Used for chat title generation in offline mode
 * @param userMessage - The user message to generate a title for
 * @param model - Optional model to use (if not provided, uses recommended model)
 */
async function generateChatNameWithOllama(
  userMessage: string,
  model?: string | null,
  signal?: AbortSignal
): Promise<string | null> {
  try {
    const cleanedMessage = stripTitleMentionTokens(userMessage);
    if (!cleanedMessage) {
      return null;
    }

    const ollamaStatus = await checkOllamaStatus();
    if (!ollamaStatus.available) {
      return null;
    }

    // Use provided model, or recommended, or first available
    const modelToUse = model || ollamaStatus.recommendedModel || ollamaStatus.models[0];
    if (!modelToUse) {
      console.error('[Ollama] No model available');
      return null;
    }

    const prompt = `Generate a very short (2-5 words) title for a coding chat that starts with this message. The title MUST be in the same language as the user's message. Only output the title, nothing else. No quotes, no explanations.

User message: "${cleanedMessage.slice(0, 500)}"

Title:`;

    const response = await fetch('http://localhost:11434/api/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: modelToUse,
        prompt,
        stream: false,
        options: {
          temperature: 0.3,
          num_predict: 50
        }
      }),
      signal
    });

    if (!response.ok) {
      console.error('[Ollama] Generate chat name failed:', response.status);
      return null;
    }

    const data = await response.json();
    const result = data.response?.trim();
    if (result) {
      // Clean up the result - remove quotes and trim
      const cleaned = result
        .replace(/^["']|["']$/g, '')
        .replace(/^title:\s*/i, '')
        .trim();
      if (cleaned.length > 0) {
        return cleaned;
      }
    }
    return null;
  } catch (error) {
    console.error('[Ollama] Generate chat name error:', error);
    return null;
  }
}

// ============ Session summary (rolling, incremental) ============
// Powers the Session sidebar widget. Provider order: explicit API key
// (resolveClaudeRestAuth, same as title/commit gen) -> Claude subscription
// (OAuth, see the "Subscription-OAuth fallback" section below — summary-only,
// title/commit gen stays API-key-only) -> Ollama local fallback. Only NEW
// messages (idx > summaryLastIdx) are summarized so token usage stays small
// even for long sessions.

/** Max chars of compact transcript fed to the model (tail-biased). */
const SESSION_SUMMARY_INPUT_CHAR_CAP = 4000;
/** Max chars of summary we persist/display. */
const SESSION_SUMMARY_MAX_CHARS = 600;

/**
 * Reduce a stored `parts` JSON to a compact one-line transcript entry for
 * summarization: text parts verbatim (capped), tool-use parts as `[toolName]`.
 * Drops images, reasoning, and tool outputs (noise / large). Returns '' when
 * the row contributes nothing.
 */
function compactPartsForSummary(partsJson: string, role: string, harness: string | null): string {
  let parts: unknown;
  try {
    parts = JSON.parse(partsJson);
  } catch {
    return '';
  }
  if (!Array.isArray(parts)) return '';
  const chunks: string[] = [];
  for (const p of parts) {
    if (!p || typeof p !== 'object') continue;
    const type = (p as { type?: unknown }).type;
    if (type === 'text') {
      const t = (p as { text?: unknown }).text;
      if (typeof t === 'string' && t.trim()) chunks.push(t.trim());
    } else if (typeof type === 'string' && type.startsWith('tool-')) {
      chunks.push(`[${type.slice(5)}]`);
    }
  }
  let text = chunks.join(' ').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  if (role === 'user') {
    text = (harness === 'codex-cli' ? stripCodexUserEnvelopes : stripClaudeCliEnvelopes)(text).trim();
    if (!text) return '';
  }
  return `${role === 'user' ? 'User' : 'Assistant'}: ${text.slice(0, 400)}`;
}

/**
 * Build the incremental summarization input from messages with idx > sinceIdx.
 * Returns:
 *   - null                       → no new rows at all (cursor already current)
 *   - { text: null, maxIdx }     → new rows exist but none carry renderable text
 *                                  (images / tool_result-only). The caller still
 *                                  advances the cursor to maxIdx so `stale`
 *                                  clears and the trigger stops re-firing.
 *   - { text, maxIdx }           → summarizable content.
 */
function buildSessionSummaryInput(
  db: ReturnType<typeof getDatabase>,
  subChatId: string,
  sinceIdx: number
): { text: string | null; maxIdx: number } | null {
  const sub = db.select({ harness: subChats.harness }).from(subChats).where(eq(subChats.id, subChatId)).get();
  const harness = sub?.harness ?? null;
  const rows = db
    .select({ idx: messages.idx, role: messages.role, parts: messages.parts })
    .from(messages)
    .where(and(eq(messages.subChatId, subChatId), gt(messages.idx, sinceIdx)))
    .orderBy(asc(messages.idx))
    .all();
  if (rows.length === 0) return null;
  const maxIdx = rows[rows.length - 1].idx;
  const lines: string[] = [];
  for (const r of rows) {
    const c = compactPartsForSummary(r.parts, r.role, harness);
    if (c) lines.push(c);
  }
  if (lines.length === 0) return { text: null, maxIdx };
  let text = lines.join('\n');
  // Tail-bias: the latest activity matters most for "what is it doing now".
  if (text.length > SESSION_SUMMARY_INPUT_CHAR_CAP) {
    text = `…\n${text.slice(text.length - SESSION_SUMMARY_INPUT_CHAR_CAP)}`;
  }
  return { text, maxIdx };
}

// Per-subChat in-flight guard for summary generation. Three independent
// triggers (debounced turn-completion, mount auto-fire, manual refresh) can
// race; this serializes them so we never pay for two concurrent LLM calls over
// the same idx range. Cleaned up in the mutation's `finally`.
const sessionSummaryInFlight = new Set<string>();

async function generateSessionSummaryWithClaude(
  priorSummary: string | null,
  newMessages: string,
  signal: AbortSignal,
  customConfig?: CustomClaudeAuthConfig
): Promise<string | null> {
  if (signal.aborted) return null;
  try {
    const auth = resolveClaudeRestAuth(customConfig);
    if (!auth) return null;
    const prompt = await getPrompt({
      key: 'session-summary/prompt',
      vars: { priorSummary: priorSummary ?? '', newMessages }
    });
    const response = await fetch(auth.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01', ...auth.headers },
      body: JSON.stringify({ model: auth.model, max_tokens: 200, messages: [{ role: 'user', content: prompt }] }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(10000)])
    });
    if (!response.ok) {
      console.error('[session-summary] claude failed:', response.status);
      return null;
    }
    const data = await response.json();
    if (!data || typeof data !== 'object') {
      console.error('[session-summary] claude unexpected body shape');
      return null;
    }
    const text = data.content?.[0]?.text?.trim();
    return text || null;
  } catch (error) {
    if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) return null;
    console.error('[session-summary] claude error:', error);
    return null;
  }
}

async function generateSessionSummaryWithOllama(
  priorSummary: string | null,
  newMessages: string,
  model: string | null | undefined,
  signal: AbortSignal
): Promise<string | null> {
  try {
    const status = await checkOllamaStatus();
    if (!status.available) return null;
    const modelToUse = model || status.recommendedModel || status.models[0];
    if (!modelToUse) return null;
    const prompt = await getPrompt({
      key: 'session-summary/prompt',
      vars: { priorSummary: priorSummary ?? '', newMessages }
    });
    const response = await fetch('http://localhost:11434/api/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: modelToUse,
        prompt,
        stream: false,
        // Disable reasoning for models with a hybrid thinking mode (Qwen3,
        // DeepSeek-R1, gpt-oss, ...). Ollama translates this into whatever the
        // underlying model's real reasoning-control mechanism is; it's a no-op
        // for models with no thinking mode. Without it, a thinking model can
        // burn the whole num_predict budget on hidden reasoning and return an
        // empty `response` for this short summary prompt.
        think: false,
        options: { temperature: 0.3, num_predict: 220 }
      }),
      signal
    });
    if (!response.ok) return null;
    const data = await response.json();
    const result = data.response?.trim();
    return result || null;
  } catch (error) {
    if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) return null;
    console.error('[session-summary] ollama error:', error);
    return null;
  }
}

// ---- Subscription-OAuth fallback (session summary ONLY) --------------------
//
// title/commit generation and `resolveClaudeRestAuth` remain API-key-only —
// that invariant ("NEVER the subscription OAuth token") stays intact. This is
// a deliberate, separate, explicitly-labeled branch for the summary alone,
// added because most users authenticate with a Claude *subscription* and have
// no API key, so `resolveClaudeRestAuth` returning `null` left them with no
// working provider but Ollama.
//
// The prior removal of subscription-token usage here (see claude-title-auth.ts)
// was not because OAuth can't work — it was because the old code sent a
// half-formed request: `Authorization: Bearer <token>` with NEITHER the
// `anthropic-beta: oauth-2025-04-20` header NOR the Claude-Code identity system
// prompt the API requires for OAuth-token auth. That produced 401s / erroring
// background requests during live CLI sessions. This path sends the complete
// shape.
const SUBSCRIPTION_MESSAGES_URL = 'https://api.anthropic.com/v1/messages';
const SUBSCRIPTION_SUMMARY_MODEL = 'claude-haiku-4-5-20251001';
const SUBSCRIPTION_SYSTEM_PROMPT = "You are Claude Code, Anthropic's official CLI for Claude.";

/**
 * Decrypt the active Claude subscription's OAuth token, quietly — unlike
 * `getClaudeCodeToken` in routers/claude.ts (which logs a token preview for
 * connection debugging), this never logs token material. Used ONLY by
 * `generateSessionSummaryWithSubscription` below.
 */
function getActiveSubscriptionOAuthToken(): string | null {
  try {
    const db = getDatabase();
    const settings = db.select().from(anthropicSettings).where(eq(anthropicSettings.id, 'singleton')).get();
    if (!settings?.activeAccountId) return null;
    const account = db.select().from(anthropicAccounts).where(eq(anthropicAccounts.id, settings.activeAccountId)).get();
    if (!account?.oauthToken) return null;
    if (!safeStorage.isEncryptionAvailable()) return Buffer.from(account.oauthToken, 'base64').toString('utf-8');
    return safeStorage.decryptString(Buffer.from(account.oauthToken, 'base64'));
  } catch (error) {
    console.error('[session-summary] subscription token read failed:', error);
    return null;
  }
}

async function generateSessionSummaryWithSubscription(
  priorSummary: string | null,
  newMessages: string,
  signal: AbortSignal
): Promise<string | null> {
  if (signal.aborted) return null;
  try {
    const token = getActiveSubscriptionOAuthToken();
    if (!token) return null;
    const prompt = await getPrompt({
      key: 'session-summary/prompt',
      vars: { priorSummary: priorSummary ?? '', newMessages }
    });
    const response = await fetch(SUBSCRIPTION_MESSAGES_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'anthropic-version': '2023-06-01',
        'anthropic-beta': 'oauth-2025-04-20',
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify({
        model: SUBSCRIPTION_SUMMARY_MODEL,
        max_tokens: 200,
        system: SUBSCRIPTION_SYSTEM_PROMPT,
        messages: [{ role: 'user', content: prompt }]
      }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(10000)])
    });
    if (!response.ok) {
      console.error('[session-summary] subscription failed:', response.status);
      return null;
    }
    const data = await response.json();
    if (!data || typeof data !== 'object') {
      console.error('[session-summary] subscription unexpected body shape');
      return null;
    }
    const text = data.content?.[0]?.text?.trim();
    return text || null;
  } catch (error) {
    if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) return null;
    console.error('[session-summary] subscription error:', error);
    return null;
  }
}

/**
 * Explicit API-key config threaded in from the renderer (the in-app onboarding
 * key, `customClaudeConfig`). Never carries the Claude subscription OAuth token.
 */
type CustomClaudeAuthConfig = { model: string; token: string; baseUrl: string };

async function generateChatNameWithClaude(
  userMessage: string,
  signal: AbortSignal,
  customConfig?: CustomClaudeAuthConfig
): Promise<string | null> {
  if (signal.aborted) return null;
  const start = Date.now();
  try {
    const auth = resolveClaudeRestAuth(customConfig);
    if (!auth) return null;

    const userPrompt = await getPrompt({
      key: 'chat-title/prompt',
      vars: { userMessage: stripTitleMentionTokens(userMessage).slice(0, 4000) }
    });

    const response = await fetch(auth.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'anthropic-version': '2023-06-01',
        ...auth.headers
      },
      body: JSON.stringify({
        model: auth.model,
        max_tokens: 40,
        messages: [{ role: 'user', content: userPrompt }]
      }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(3000)])
    });

    if (!response.ok) {
      console.error('[Claude] Generate chat name failed:', response.status);
      return null;
    }

    const data = await response.json();
    const text = data.content?.[0]?.text?.trim();
    if (!text) return null;

    const cleaned = text
      .replace(/^["']|["']$/g, '')
      .replace(/^title:\s*/i, '')
      .trim()
      .slice(0, 80);
    if (!cleaned) return null;

    console.log(`[generateChatName] provider=claude len=${cleaned.length} ms=${Date.now() - start}`);
    return cleaned;
  } catch (error) {
    if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) return null;
    console.error('[Claude] Generate chat name failed:', error);
    return null;
  }
}

async function generateChatNameWithOpenAI(userMessage: string, signal: AbortSignal): Promise<string | null> {
  if (signal.aborted) return null;
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) return null;
  const start = Date.now();
  try {
    const userPrompt = await getPrompt({
      key: 'chat-title/prompt',
      vars: { userMessage: stripTitleMentionTokens(userMessage).slice(0, 4000) }
    });

    const response = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model: 'gpt-5-mini',
        reasoning_effort: 'minimal',
        max_completion_tokens: 40,
        messages: [{ role: 'user', content: userPrompt }]
      }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(3000)])
    });

    if (!response.ok) {
      console.error('[OpenAI] Generate chat name failed:', response.status);
      return null;
    }

    const data = await response.json();
    const text = data.choices?.[0]?.message?.content?.trim();
    if (!text) return null;

    const cleaned = text
      .replace(/^["']|["']$/g, '')
      .replace(/^title:\s*/i, '')
      .trim()
      .slice(0, 80);
    if (!cleaned) return null;

    console.log(`[generateChatName] provider=openai len=${cleaned.length} ms=${Date.now() - start}`);
    return cleaned;
  } catch (error) {
    if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) return null;
    console.error('[OpenAI] Generate chat name failed:', error);
    return null;
  }
}

function buildChatContextFromMessages(db: ReturnType<typeof getDatabase>, chatId: string): string | undefined {
  try {
    const userRows = db
      .select({ parts: messages.parts })
      .from(messages)
      .innerJoin(subChats, eq(messages.subChatId, subChats.id))
      .where(and(eq(subChats.chatId, chatId), eq(messages.role, 'user')))
      .orderBy(desc(messages.createdAt))
      .limit(4)
      .all();

    const userTexts: string[] = [];
    for (const row of userRows.reverse()) {
      try {
        const parts = JSON.parse(row.parts) as Array<{ type: string; text?: string }>;
        const text = parts
          .filter((p) => p.type === 'text' && p.text)
          .map((p) => p.text!)
          .join(' ')
          .trim();
        if (text) userTexts.push(text);
      } catch {
        continue;
      }
    }

    if (userTexts.length === 0) return undefined;
    return userTexts.map((t) => t.slice(0, 300)).join('\n');
  } catch {
    return undefined;
  }
}

async function generateCommitMessageWithClaude(
  diff: string,
  fileCount: number,
  additions: number,
  deletions: number,
  existingTitle?: string,
  chatContext?: string,
  customConfig?: CustomClaudeAuthConfig
): Promise<{ title: string; description: string } | null> {
  try {
    const auth = resolveClaudeRestAuth(customConfig);
    if (!auth) return null;

    const contextBlock = chatContext ? `Task context (what the developer was working on):\n${chatContext}\n\n` : '';
    const vars = { contextBlock, fileCount, additions, deletions, diff: diff.slice(0, 6000) };

    let userPrompt: string;
    if (existingTitle) {
      userPrompt = await getPrompt({ key: 'commit-message/claude-description-only', vars: { ...vars, existingTitle } });
    } else {
      userPrompt = await getPrompt({ key: 'commit-message/claude-full', vars });
    }

    const response = await fetch(auth.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'anthropic-version': '2023-06-01',
        ...auth.headers
      },
      body: JSON.stringify({
        model: auth.model,
        max_tokens: 400,
        messages: [{ role: 'user', content: userPrompt }]
      }),
      signal: AbortSignal.timeout(15000)
    });

    if (!response.ok) {
      console.error('[Claude] Commit message generation failed:', response.status);
      return null;
    }

    const data = await response.json();
    const text = data.content?.[0]?.text?.trim();
    if (!text) return null;

    return parseClaudeCommitResponse(text, existingTitle);
  } catch (error) {
    console.error('[Claude] Commit message generation error:', error);
    return null;
  }
}

async function generateCommitMessageWithOllama(
  diff: string,
  fileCount: number,
  additions: number,
  deletions: number,
  model?: string | null,
  existingTitle?: string,
  chatContext?: string
): Promise<{ title: string; description: string } | null> {
  try {
    const ollamaStatus = await checkOllamaStatus();
    if (!ollamaStatus.available) {
      return null;
    }

    const modelToUse = model || ollamaStatus.recommendedModel || ollamaStatus.models[0];
    if (!modelToUse) {
      console.error('[Ollama] No model available');
      return null;
    }

    const contextBlock = chatContext ? `Task context (what the developer was working on):\n${chatContext}\n\n` : '';
    const vars = { contextBlock, fileCount, additions, deletions, diff: diff.slice(0, 6000) };

    let prompt: string;
    if (existingTitle) {
      prompt = await getPrompt({ key: 'commit-message/ollama-description-only', vars: { ...vars, existingTitle } });
    } else {
      prompt = await getPrompt({ key: 'commit-message/ollama-full', vars });
    }

    const response = await fetch('http://localhost:11434/api/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: modelToUse,
        prompt,
        stream: false,
        options: { temperature: 0.3, num_predict: 300 }
      })
    });

    if (!response.ok) {
      console.error('[Ollama] Generate commit message failed:', response.status);
      return null;
    }

    const data = await response.json();
    const result = data.response?.trim();
    if (!result) return null;

    return parseOllamaCommitResponse(result, existingTitle);
  } catch (error) {
    console.error('[Ollama] Generate commit message error:', error);
    return null;
  }
}

type SubChatModeSummary = { id: string; mode: 'plan' | 'execute' | 'explore'; updatedAt: Date | null };

function normalizeSubChatMode(raw: string | null | undefined): 'plan' | 'execute' | 'explore' {
  return raw === 'execute' || raw === 'explore' ? raw : 'plan';
}

/** Attach sub-chat mode summaries to a chat list (single IN-query, no N+1). */
function attachSubChatModes<T extends { id: string }>(
  db: ReturnType<typeof getDatabase>,
  chatList: T[]
): (T & { subChats: SubChatModeSummary[] })[] {
  if (chatList.length === 0) return chatList.map((c) => ({ ...c, subChats: [] }));
  const chatIds = chatList.map((c) => c.id);
  const rows = db
    .select({ id: subChats.id, chatId: subChats.chatId, mode: subChats.mode, updatedAt: subChats.updatedAt })
    .from(subChats)
    .where(inArray(subChats.chatId, chatIds))
    .orderBy(desc(subChats.updatedAt))
    .all();
  const byChat = new Map<string, SubChatModeSummary[]>();
  for (const row of rows) {
    if (!byChat.has(row.chatId)) byChat.set(row.chatId, []);
    byChat.get(row.chatId)!.push({ id: row.id, mode: normalizeSubChatMode(row.mode), updatedAt: row.updatedAt });
  }
  return chatList.map((c) => ({ ...c, subChats: byChat.get(c.id) ?? [] }));
}

/**
 * Tear down all live machinery owned by a workspace (chat) before it is
 * archived or deleted: builtin Claude SDK sessions, Codex app-server streams,
 * pending CLI approval prompts, ownership claims, and every terminal/PTY (and
 * its process tree — e.g. a play-button dev server). Always kills terminals
 * regardless of worktree/local mode.
 *
 * Idempotent: each underlying helper no-ops when there is no matching entry, so
 * it is safe to call from both archive and a later permanent delete.
 *
 * Callers that also remove the worktree MUST await this first, so no process
 * still holds the worktree directory when `removeWorktree` runs. (Note: the
 * builtin-Claude abort is a synchronous signal and does not await the SDK's own
 * Bash-tool children — `removeWorktree`'s force+retry covers that residual.)
 */
async function teardownWorkspaceSessions(chatId: string, knownSubChatIds?: string[]): Promise<void> {
  // Pass `knownSubChatIds` when the chat's sub-chat rows have already been
  // (or are about to be) cascade-deleted — otherwise the lookup returns none
  // and session teardown is skipped.
  const subChatIds =
    knownSubChatIds ??
    getDatabase()
      .select({ id: subChats.id })
      .from(subChats)
      .where(eq(subChats.chatId, chatId))
      .all()
      .map((row) => row.id);

  if (subChatIds.length > 0) {
    abortClaudeSessionsForSubChats(subChatIds);
    for (const subChatId of subChatIds) {
      cleanupCodexAppServerSubChat(subChatId);
      rejectAllForSubChat(subChatId, 'workspace torn down');
      releaseAllForSubChat(subChatId);
    }
  }

  try {
    const { killed } = await terminalManager.killByWorkspaceId(chatId);
    if (killed > 0) {
      console.log(`[chats.teardown] Killed ${killed} terminal session(s) for workspace ${chatId}`);
    }
  } catch (error) {
    console.error(`[chats.teardown] Error killing terminals for workspace ${chatId}:`, error);
  }
}

export const chatsRouter = router({
  /**
   * List all non-archived chats (optionally filter by project)
   */
  list: publicProcedure.input(z.object({ projectId: z.string().optional() })).query(({ input }) => {
    const db = getDatabase();
    const conditions = [isNull(chats.archivedAt)];
    if (input.projectId) {
      conditions.push(eq(chats.projectId, input.projectId));
    }
    const chatList = db
      .select()
      .from(chats)
      .where(and(...conditions))
      .orderBy(desc(chats.updatedAt))
      .all();
    return attachSubChatModes(db, chatList);
  }),

  listArchived: publicProcedure.input(z.object({ projectId: z.string().optional() })).query(({ input }) => {
    const db = getDatabase();
    const conditions = [isNotNull(chats.archivedAt)];
    if (input.projectId) {
      conditions.push(eq(chats.projectId, input.projectId));
    }
    const chatList = db
      .select()
      .from(chats)
      .where(and(...conditions))
      .orderBy(desc(chats.archivedAt))
      .all();
    return attachSubChatModes(db, chatList);
  }),

  /**
   * Get a single chat with all sub-chats
   */
  get: publicProcedure.input(z.object({ id: z.string() })).query(({ input }) => {
    const db = getDatabase();
    const chat = db.select().from(chats).where(eq(chats.id, input.id)).get();
    if (!chat) return null;

    const rawSubChats = db
      .select()
      .from(subChats)
      .where(eq(subChats.chatId, input.id))
      .orderBy(subChats.createdAt)
      .all();

    const msgsBySubChat = readMessagesForSubChats(
      db,
      rawSubChats.map((sc) => sc.id)
    );
    const chatSubChats = rawSubChats.map((row) =>
      repairSubChatModeForHydration(db, { ...row, messages: msgsBySubChat.get(row.id) ?? [] })
    );

    const project = db.select().from(projects).where(eq(projects.id, chat.projectId)).get();

    console.log('[chats.get] returning', {
      id: chat.id,
      worktreePath: chat.worktreePath,
      branch: chat.branch
    });
    return { ...chat, subChats: chatSubChats, project };
  }),

  getProjectIdById: publicProcedure.input(z.object({ chatId: z.string() })).query(({ input }) => {
    const db = getDatabase();
    const row = db.select({ projectId: chats.projectId }).from(chats).where(eq(chats.id, input.chatId)).get();

    return row?.projectId ?? null;
  }),

  /**
   * Create a new chat with optional git worktree
   */
  create: publicProcedure
    .input(
      z.object({
        projectId: z.string(),
        name: z.string().optional(),
        model: z.string().optional(),
        initialMessage: z.string().optional(),
        initialMessageParts: z
          .array(
            z.union([
              z.object({ type: z.literal('text'), text: z.string() }),
              z.object({
                type: z.literal('data-image'),
                data: z.object({
                  url: z.string(),
                  mediaType: z.string().optional(),
                  filename: z.string().optional(),
                  base64Data: z.string().optional()
                })
              }),
              // Hidden file content - sent to agent but not displayed in UI
              z.object({
                type: z.literal('file-content'),
                filePath: z.string(),
                content: z.string()
              })
            ])
          )
          .optional(),
        baseBranch: z.string().optional(), // Branch to base the worktree off
        branchType: z.enum(['local', 'remote']).optional(), // Whether baseBranch is local or remote
        useWorktree: z.boolean().default(true), // If false, work directly in project dir
        mode: z.enum(['plan', 'execute', 'explore']).default('execute'),
        harness: z.enum(['builtin', 'claude-cli', 'codex-cli']).default('builtin'),
        tempPastedSubChatId: z
          .string()
          .regex(/^new-chat-\d+$/)
          .optional()
      })
    )
    .mutation(async ({ input, ctx }) => {
      console.log('[chats.create] called with:', input);
      const db = getDatabase();
      const requestingWindowId = ctx.getWindow?.()?.id ?? null;

      // Get project path
      const project = db.select().from(projects).where(eq(projects.id, input.projectId)).get();
      console.log('[chats.create] found project:', project);
      if (!project) throw new Error('Project not found');

      // Create chat (fast path)
      const chat = db
        .insert(chats)
        .values({
          name: input.name,
          projectId: input.projectId
        })
        .returning()
        .get();
      console.log('[chats.create] created chat:', chat);

      // Create initial sub-chat with user message (AI SDK format)
      const initialMetadata = input.model ? { model: input.model } : undefined;
      let initialMsgs: any[] = [];

      if (input.initialMessageParts && input.initialMessageParts.length > 0) {
        initialMsgs = [
          {
            id: `msg-${Date.now()}`,
            role: 'user',
            parts: input.initialMessageParts,
            ...(initialMetadata ? { metadata: initialMetadata } : {})
          }
        ];
      } else if (input.initialMessage) {
        initialMsgs = [
          {
            id: `msg-${Date.now()}`,
            role: 'user',
            parts: [{ type: 'text', text: input.initialMessage }],
            ...(initialMetadata ? { metadata: initialMetadata } : {})
          }
        ];
      }

      const subChat = db
        .insert(subChats)
        .values({
          chatId: chat.id,
          mode: input.mode,
          harness: input.harness
        })
        .returning()
        .get();
      console.log('[chats.create] created subChat:', subChat);

      if (initialMsgs.length > 0) {
        replaceMessagesInTable(db, subChat.id, initialMsgs);
      }

      let claimedMessages: any[] = initialMsgs;

      if (input.tempPastedSubChatId && input.tempPastedSubChatId !== subChat.id) {
        try {
          const userData = app.getPath('userData');
          const tempDir = path.join(userData, 'agent-sessions', input.tempPastedSubChatId);
          const realDir = path.join(userData, 'agent-sessions', subChat.id);
          const tempPastedDir = path.join(tempDir, 'pasted');
          const realPastedDir = path.join(realDir, 'pasted');

          const tempPastedDirExists = await fs
            .stat(tempPastedDir)
            .then((stats) => stats.isDirectory())
            .catch((error: NodeJS.ErrnoException) => {
              if (error.code === 'ENOENT') return false;
              throw error;
            });

          if (tempPastedDirExists) {
            await fs.mkdir(realDir, { recursive: true });
            await fs.rename(tempPastedDir, realPastedDir);
            await fs.rmdir(tempDir).catch(() => {});

            const updatedMessages = claimedMessages.map((message) => ({
              ...message,
              parts: message.parts?.map((part: any) =>
                part.type === 'text' && typeof part.text === 'string'
                  ? { ...part, text: part.text.split(tempDir).join(realDir) }
                  : part
              )
            }));
            replaceMessagesInTable(db, subChat.id, updatedMessages);
            claimedMessages = updatedMessages;
          }
        } catch (error) {
          console.warn('[chats.create] Failed to claim pasted dir for new chat', {
            tempPastedSubChatId: input.tempPastedSubChatId,
            subChatId: subChat.id,
            error
          });
        }
      }

      const claimedSubChat = { ...subChat, messages: claimedMessages };

      // Worktree creation result (will be set if useWorktree is true)
      let worktreeResult: {
        worktreePath?: string;
        branch?: string;
        baseBranch?: string;
      } = {};

      // Only create worktree if useWorktree is true
      if (input.useWorktree) {
        console.log('[chats.create] creating worktree with baseBranch:', input.baseBranch, 'type:', input.branchType);
        const result = await createWorktreeForChat(
          project.path,
          sanitizeProjectName(project.name),
          chat.id,
          input.baseBranch,
          input.branchType,
          {
            onSetupComplete: (setupResult: WorktreeSetupResult) => {
              if (setupResult.success) return;
              const message = setupResult.errors[0] || 'Worktree setup failed. Check your setup commands.';
              sendWorktreeSetupFailure(requestingWindowId, {
                kind: 'setup-failed',
                message,
                projectId: project.id
              });
            }
          }
        );
        console.log('[chats.create] worktree result:', result);

        if (result.success && result.worktreePath) {
          db.update(chats)
            .set({
              worktreePath: result.worktreePath,
              branch: result.branch,
              baseBranch: result.baseBranch
            })
            .where(eq(chats.id, chat.id))
            .run();
          worktreeResult = {
            worktreePath: result.worktreePath,
            branch: result.branch,
            baseBranch: result.baseBranch
          };
        } else {
          console.warn(`[Worktree] Failed: ${result.error}`);
          sendWorktreeSetupFailure(requestingWindowId, {
            kind: 'create-failed',
            message: result.error || 'Worktree creation failed.',
            projectId: project.id
          });
          // Fallback to project path
          db.update(chats).set({ worktreePath: project.path }).where(eq(chats.id, chat.id)).run();
          worktreeResult = { worktreePath: project.path };
        }
      } else {
        // Local mode: use project path directly, no branch info
        console.log('[chats.create] local mode - using project path directly');
        db.update(chats).set({ worktreePath: project.path }).where(eq(chats.id, chat.id)).run();
        worktreeResult = { worktreePath: project.path };
      }

      const response = {
        ...chat,
        worktreePath: worktreeResult.worktreePath || project.path,
        branch: worktreeResult.branch,
        baseBranch: worktreeResult.baseBranch,
        subChats: [claimedSubChat]
      };

      // Track workspace created
      trackWorkspaceCreated({
        id: chat.id,
        projectId: input.projectId,
        useWorktree: input.useWorktree
      });

      const initialModel = input.model ?? null;
      const initialProvider =
        typeof initialModel === 'string' &&
        (initialModel.toLowerCase().includes('codex') || initialModel.toLowerCase().startsWith('gpt-'))
          ? 'codex'
          : 'claude-code';
      console.log(
        `[chats.create] initialModel=${initialModel ?? 'none'} expectedProvider=${initialProvider} mode=${input.mode}`
      );

      console.log('[chats.create] returning:', response);
      return response;
    }),

  /**
   * Rename a chat
   */
  rename: publicProcedure.input(z.object({ id: z.string(), name: z.string().min(1) })).mutation(({ input }) => {
    const db = getDatabase();
    return db
      .update(chats)
      .set({ name: input.name, updatedAt: new Date() })
      .where(eq(chats.id, input.id))
      .returning()
      .get();
  }),

  /**
   * Archive a chat (also kills any terminal processes in the workspace)
   * Optionally deletes the worktree to free disk space
   */
  archive: publicProcedure
    .input(
      z.object({
        id: z.string(),
        deleteWorktree: z.boolean().default(false)
      })
    )
    .mutation(async ({ input }) => {
      const db = getDatabase();

      // Get chat to check for worktree (before archiving)
      const chat = db.select().from(chats).where(eq(chats.id, input.id)).get();

      // Archive immediately (optimistic)
      const result = db.update(chats).set({ archivedAt: new Date() }).where(eq(chats.id, input.id)).returning().get();

      // Track workspace archived
      trackWorkspaceArchived(input.id);

      // Tear down all live machinery (Claude/Codex sessions, CLI prompts,
      // ownership, and every terminal + its process tree). Await teardown ONLY
      // when we're about to remove the worktree, so no process still holds the
      // dir when removeWorktree runs; otherwise run it in the background to keep
      // archive snappy (a stuck process must not block the response).
      const willRemoveWorktree = !!(input.deleteWorktree && chat?.worktreePath && chat?.branch);
      const teardownDone = teardownWorkspaceSessions(input.id).catch((error) => {
        console.error(`[chats.archive] Error tearing down workspace ${input.id}:`, error);
      });
      if (willRemoveWorktree) {
        await teardownDone;
      }

      // Optionally delete worktree in background (don't await)
      if (input.deleteWorktree && chat?.worktreePath && chat?.branch) {
        const project = db.select().from(projects).where(eq(projects.id, chat.projectId)).get();

        if (project) {
          removeWorktree(project.path, chat.worktreePath)
            .then((worktreeResult) => {
              if (worktreeResult.success) {
                console.log(`[chats.archive] Deleted worktree for workspace ${input.id}`);
                // Clear worktreePath since it's deleted (keep branch for reference)
                db.update(chats).set({ worktreePath: null }).where(eq(chats.id, input.id)).run();
              } else {
                console.warn(`[chats.archive] Failed to delete worktree: ${worktreeResult.error}`);
              }
            })
            .catch((error) => {
              console.error(`[chats.archive] Error removing worktree:`, error);
            });
        }
      }

      // Invalidate git cache for this worktree
      if (chat?.worktreePath) {
        gitCache.invalidateStatus(chat.worktreePath);
        gitCache.invalidateParsedDiff(chat.worktreePath);
      }

      return result;
    }),

  restore: publicProcedure.input(z.object({ id: z.string() })).mutation(({ input }) => {
    const db = getDatabase();
    return db
      .update(chats)
      .set({ archivedAt: null, updatedAt: new Date() })
      .where(eq(chats.id, input.id))
      .returning()
      .get();
  }),

  /**
   * Archive multiple chats at once (also kills terminal processes in each workspace)
   */
  archiveBatch: publicProcedure.input(z.object({ chatIds: z.array(z.string()) })).mutation(({ input }) => {
    const db = getDatabase();
    if (input.chatIds.length === 0) return [];

    // Archive immediately (optimistic)
    const result = db
      .update(chats)
      .set({ archivedAt: new Date() })
      .where(inArray(chats.id, input.chatIds))
      .returning()
      .all();

    // Tear down each workspace's sessions + terminals in the background
    // (always, regardless of worktree/local mode).
    void Promise.all(input.chatIds.map((id) => teardownWorkspaceSessions(id))).catch((error) => {
      console.error(`[chats.archiveBatch] Error tearing down workspaces:`, error);
    });

    return result;
  }),

  /**
   * Delete a chat permanently. Worktree directory is preserved by default;
   * callers must pass `deleteWorktree: true` to remove it. This matches the
   * archive flow and ensures worktrees are never deleted without explicit opt-in.
   */
  delete: publicProcedure
    .input(
      z.object({
        id: z.string(),
        deleteWorktree: z.boolean().default(false)
      })
    )
    .mutation(async ({ input }) => {
      const db = getDatabase();

      // Get chat before deletion
      const chat = db.select().from(chats).where(eq(chats.id, input.id)).get();

      // Capture sub-chat ids up front (before the cascade delete) so we can both
      // tear down their sessions and remove their on-disk artifacts afterwards.
      const subChatIds = db
        .select({ id: subChats.id })
        .from(subChats)
        .where(eq(subChats.chatId, input.id))
        .all()
        .map((row) => row.id);

      // Tear down all sessions + terminals (and their process trees) BEFORE
      // removing the worktree, so no process still holds the directory when
      // `removeWorktree` runs. Awaited for the same reason.
      await teardownWorkspaceSessions(input.id, subChatIds);

      // Only delete worktree if the caller explicitly opted in.
      if (input.deleteWorktree && chat?.worktreePath && chat?.branch) {
        const project = db.select().from(projects).where(eq(projects.id, chat.projectId)).get();
        if (project) {
          const result = await removeWorktree(project.path, chat.worktreePath);
          if (!result.success) {
            console.warn(`[Worktree] Cleanup failed: ${result.error}`);
          }
        }
      }

      // Delete the local branch unless a live worktree still holds it. The branch
      // is orphaned when the worktree is being removed now OR was already removed
      // during a prior archive-with-delete-worktree (which nulls worktreePath but
      // keeps the branch). Skip when another non-archived chat still uses it.
      const worktreeStillPresent = !input.deleteWorktree && !!chat?.worktreePath;
      if (chat?.branch && !worktreeStillPresent) {
        const branchStillUsed = db
          .select({ id: chats.id })
          .from(chats)
          .where(and(eq(chats.branch, chat.branch), isNull(chats.archivedAt)))
          .all()
          .some((row) => row.id !== input.id);
        if (branchStillUsed) {
          console.log(`[chats.delete] branch cleanup skipped (in use by another workspace): ${chat.branch}`);
        } else {
          const project = db.select().from(projects).where(eq(projects.id, chat.projectId)).get();
          if (project) await deleteLocalBranch(project.path, chat.branch, chat.baseBranch);
        }
      }

      // Track workspace deleted
      trackWorkspaceDeleted(input.id);

      // Invalidate git cache for this worktree
      if (chat?.worktreePath) {
        gitCache.invalidateStatus(chat.worktreePath);
        gitCache.invalidateParsedDiff(chat.worktreePath);
      }

      const deleted = db.delete(chats).where(eq(chats.id, input.id)).returning().get();

      // Remove leftover per-sub-chat on-disk artifacts (best-effort, in background).
      void Promise.all(subChatIds.map(removeSubChatArtifacts)).catch((error) => {
        console.warn('[chats.delete] sub-chat artifact cleanup error:', error);
      });

      return deleted;
    }),

  deleteAllArchived: publicProcedure.mutation(async () => {
    const db = getDatabase();
    const archived = db
      .select({
        id: chats.id,
        worktreePath: chats.worktreePath,
        branch: chats.branch,
        baseBranch: chats.baseBranch,
        projectId: chats.projectId
      })
      .from(chats)
      .where(isNotNull(chats.archivedAt))
      .all();
    if (archived.length === 0) return { deleted: 0 };

    // Capture each chat's sub-chat ids BEFORE the cascade delete wipes the rows,
    // so background teardown can still abort their Claude/Codex/CLI sessions.
    const subChatIdsByChat = new Map<string, string[]>();
    const archivedIds = archived.map((c) => c.id);
    for (const row of db
      .select({ id: subChats.id, chatId: subChats.chatId })
      .from(subChats)
      .where(inArray(subChats.chatId, archivedIds))
      .all()) {
      const list = subChatIdsByChat.get(row.chatId) ?? [];
      list.push(row.id);
      subChatIdsByChat.set(row.chatId, list);
    }

    // Delete DB rows first (cascade removes sub-chats)
    db.delete(chats).where(inArray(chats.id, archivedIds)).run();

    // In the background: tear down each workspace's sessions + terminals, THEN
    // remove its worktree (only worktree-mode chats with a path), so no process
    // still holds the directory when `removeWorktree` runs.
    void Promise.all(
      archived.map(async (c) => {
        const subIds = subChatIdsByChat.get(c.id) ?? [];
        await teardownWorkspaceSessions(c.id, subIds);

        const project =
          c.branch || c.worktreePath ? db.select().from(projects).where(eq(projects.id, c.projectId)).get() : undefined;

        if (c.worktreePath && project) {
          const result = await removeWorktree(project.path, c.worktreePath);
          if (!result.success) {
            console.warn(`[chats.deleteAllArchived] Worktree cleanup failed for ${c.id}: ${result.error}`);
          }
          gitCache.invalidateStatus(c.worktreePath);
          gitCache.invalidateParsedDiff(c.worktreePath);
        }

        // Delete the (now-orphaned) local branch unless a still-live, non-archived
        // workspace references the same branch name.
        if (c.branch && project) {
          const branchStillUsed =
            db
              .select({ id: chats.id })
              .from(chats)
              .where(and(eq(chats.branch, c.branch), isNull(chats.archivedAt)))
              .all().length > 0;
          if (branchStillUsed) {
            console.log(`[chats.deleteAllArchived] branch cleanup skipped (in use): ${c.branch}`);
          } else {
            await deleteLocalBranch(project.path, c.branch, c.baseBranch);
          }
        }

        // Remove leftover per-sub-chat on-disk artifacts.
        await Promise.all(subIds.map(removeSubChatArtifacts));
      })
    ).catch((error) => {
      console.error('[chats.deleteAllArchived] Error tearing down archived workspaces:', error);
    });

    return { deleted: archived.length };
  }),

  // ============ Sub-chat procedures ============

  /**
   * Get a single sub-chat
   */
  getSubChat: publicProcedure.input(z.object({ id: z.string() })).query(({ input }) => {
    const db = getDatabase();
    const subChat = db.select().from(subChats).where(eq(subChats.id, input.id)).get();

    if (!subChat) return null;

    const chat = db.select().from(chats).where(eq(chats.id, subChat.chatId)).get();
    const project = chat ? db.select().from(projects).where(eq(projects.id, chat.projectId)).get() : null;
    const subChatMessages = readMessagesFromTable(db, input.id);

    return { ...subChat, messages: subChatMessages, chat: chat ? { ...chat, project } : null };
  }),

  /** Returns only the bootstrappedAt timestamp for a CLI sub-chat (lightweight — used by chat-panel to compute startDisconnected). */
  getSubChatBootstrapState: publicProcedure.input(z.object({ id: z.string() })).query(({ input }) => {
    const db = getDatabase();
    const row = db
      .select({ bootstrappedAt: subChats.bootstrappedAt })
      .from(subChats)
      .where(eq(subChats.id, input.id))
      .get();
    return { bootstrappedAt: row?.bootstrappedAt ?? null };
  }),

  /**
   * Create a new sub-chat
   *
   * Accepts an optional client-provided `id` so the renderer can do optimistic UI
   * (insert the row in the store synchronously, then fire-and-forget the create).
   */
  createSubChat: publicProcedure
    .input(
      z.object({
        id: z.string().optional(),
        chatId: z.string(),
        name: z.string().optional(),
        mode: z.enum(['plan', 'execute', 'explore']).default('execute'),
        harness: z.enum(['builtin', 'claude-cli', 'codex-cli']).default('builtin'),
        // Optional initial user message to seed + auto-send when the sub-chat
        // opens (same shape as `create`). Lets callers like the project-settings
        // "Fill with AI" buttons start a conversation inside the current workspace
        // (which already owns the correct worktreePath) instead of spawning a new
        // top-level chat in the project root.
        initialMessageParts: z
          .array(
            z.union([
              z.object({ type: z.literal('text'), text: z.string() }),
              z.object({
                type: z.literal('data-image'),
                data: z.object({
                  url: z.string(),
                  mediaType: z.string().optional(),
                  filename: z.string().optional(),
                  base64Data: z.string().optional()
                })
              }),
              z.object({
                type: z.literal('file-content'),
                filePath: z.string(),
                content: z.string()
              })
            ])
          )
          .optional()
      })
    )
    .mutation(({ input }) => {
      const db = getDatabase();
      const subChat = db
        .insert(subChats)
        .values({
          ...(input.id ? { id: input.id } : {}),
          chatId: input.chatId,
          name: input.name,
          mode: input.mode,
          harness: input.harness
        })
        .returning()
        .get();

      if (input.initialMessageParts && input.initialMessageParts.length > 0) {
        replaceMessagesInTable(db, subChat.id, [
          {
            id: `msg-${Date.now()}`,
            role: 'user',
            parts: input.initialMessageParts
          }
        ]);
      }

      return subChat;
    }),

  /**
   * Fork a sub-chat from a specific message, preserving SDK session context.
   * Creates a new sub-chat with messages up to the target message,
   * copies the .jsonl session file, and marks it for forkSession resume.
   */
  forkSubChat: publicProcedure
    .input(
      z.object({
        subChatId: z.string(),
        messageId: z.string(),
        messageIndex: z.number().int().nonnegative().optional(),
        name: z.string().optional()
      })
    )
    .mutation(async ({ input }) => {
      const db = getDatabase();

      // 1. Get the source sub-chat
      const sourceSubChat = db.select().from(subChats).where(eq(subChats.id, input.subChatId)).get();
      if (!sourceSubChat) throw new Error('Source sub-chat not found');

      // 2. Read messages from table and find the cutoff point
      const allMessages = readMessagesFromTable(db, input.subChatId);
      let cutoffIndex = allMessages.findIndex((m: any) => m.id === input.messageId);
      // Fallback: AI SDK generates its own message IDs on the client which differ
      // from the server-generated UUIDs stored in the DB. Use the message index
      // (passed from the client) as a fallback when the ID doesn't match.
      if (cutoffIndex === -1 && input.messageIndex !== undefined && input.messageIndex < allMessages.length) {
        cutoffIndex = input.messageIndex;
      }
      if (cutoffIndex === -1) throw new Error('Message not found');

      // 3. Slice messages up to and including the target
      const messagesToFork = allMessages.slice(0, cutoffIndex + 1);

      // 4. Find sdkMessageUuid of last assistant message (for resumeSessionAt)
      const lastAssistant = [...messagesToFork].reverse().find((m: any) => m.role === 'assistant');
      const forkAtSdkUuid = lastAssistant?.metadata?.sdkMessageUuid || null;

      // 5. Generate new IDs for all messages + set shouldForkResume on last assistant
      const forkedMessages = messagesToFork.map((msg: any, i: number) => ({
        ...msg,
        id: `fork-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 7)}`,
        metadata: {
          ...msg.metadata,
          shouldResume: undefined,
          ...(msg === lastAssistant &&
            forkAtSdkUuid && {
              shouldForkResume: true
            })
        }
      }));

      // 6. Generate fork name: [N] originalName
      let forkName = input.name;
      if (!forkName) {
        // Strip existing [N] prefix from source name to get base name
        const sourceName = sourceSubChat.name || 'Chat';
        const baseName = sourceName.replace(/^\[\d+\]\s*/, '');

        // Find highest [N] among all sibling sub-chats
        const siblings = db
          .select({ name: subChats.name })
          .from(subChats)
          .where(eq(subChats.chatId, sourceSubChat.chatId))
          .all();

        let maxN = 0;
        for (const s of siblings) {
          const match = s.name?.match(/^\[(\d+)\]/);
          if (match) {
            maxN = Math.max(maxN, parseInt(match[1], 10));
          }
        }

        forkName = `[${maxN + 1}] ${baseName}`;
      }

      // 7. Insert new sub-chat with sessionId from original (needed for resume)
      const newSubChat = db
        .insert(subChats)
        .values({
          chatId: sourceSubChat.chatId,
          name: forkName,
          mode: sourceSubChat.mode,
          sessionId: sourceSubChat.sessionId
        })
        .returning()
        .get();

      // Write forked messages to the messages table
      replaceMessagesInTable(db, newSubChat.id, forkedMessages);

      // 8. Copy .jsonl session files to the new isolated config dir
      if (sourceSubChat.sessionId) {
        try {
          const { app } = await import('electron');
          const userDataPath = app.getPath('userData');
          const sourceDir = path.join(userDataPath, 'agent-sessions', input.subChatId, 'projects');
          const targetDir = path.join(userDataPath, 'agent-sessions', newSubChat.id, 'projects');

          const sourceDirExists = await fs
            .stat(sourceDir)
            .then(() => true)
            .catch(() => false);

          if (sourceDirExists) {
            await fs.cp(sourceDir, targetDir, { recursive: true });
          }
        } catch (err) {
          console.warn('[forkSubChat] Failed to copy session files:', err);
          // Clear shouldForkResume since there's no .jsonl to fork from
          for (const m of forkedMessages) {
            if (m.metadata?.shouldForkResume) {
              delete m.metadata.shouldForkResume;
            }
          }
          // Re-replace since forkedMessages was mutated above
          replaceMessagesInTable(db, newSubChat.id, forkedMessages);
        }
      }

      console.log('[forkSubChat] Created', { id: newSubChat.id, name: forkName, messages: forkedMessages.length });

      return {
        subChat: newSubChat,
        messageCount: forkedMessages.length,
        forkAtSdkUuid
      };
    }),

  /**
   * Update sub-chat messages
   */
  updateSubChatMessages: publicProcedure
    .input(z.object({ id: z.string(), messages: z.string() }))
    .mutation(({ input }) => {
      const db = getDatabase();
      let parsed: any[] = [];
      try {
        parsed = JSON.parse(input.messages) || [];
      } catch {}

      replaceMessagesInTable(db, input.id, parsed);

      return db.update(subChats).set({ updatedAt: new Date() }).where(eq(subChats.id, input.id)).returning().get();
    }),

  /**
   * Rollback to a specific message by sdkMessageUuid
   * Handles both git state rollback and message truncation
   * Git rollback is done first - if it fails, the whole operation aborts
   */
  rollbackToMessage: publicProcedure
    .input(
      z.object({
        subChatId: z.string(),
        sdkMessageUuid: z.string()
      })
    )
    .mutation(async ({ input }): Promise<{ success: false; error: string } | { success: true; messages: any[] }> => {
      const db = getDatabase();

      // 1. Get the sub-chat and its messages
      const subChat = db.select().from(subChats).where(eq(subChats.id, input.subChatId)).get();
      if (!subChat) {
        return { success: false, error: 'Sub-chat not found' };
      }

      // 2. Read messages from table and find the target message by sdkMessageUuid
      const messages = readMessagesFromTable(db, input.subChatId);
      const targetIndex = messages.findIndex((m: any) => m.metadata?.sdkMessageUuid === input.sdkMessageUuid);

      if (targetIndex === -1) {
        return { success: false, error: 'Message not found' };
      }

      // 3. Get the parent chat for worktreePath
      const chat = db.select().from(chats).where(eq(chats.id, subChat.chatId)).get();

      // 4. Rollback git state first - if this fails, abort the whole operation
      if (chat?.worktreePath) {
        const res = await applyRollbackStash(chat.worktreePath, input.sdkMessageUuid);
        if (!res.success) {
          return { success: false, error: `Git rollback failed: ${res.error}` };
        }
        // If checkpoint wasn't found, we still fail because we can't safely rollback
        // without reverting the git state to match the message history
        if (!res.checkpointFound) {
          return { success: false, error: 'Checkpoint not found - cannot rollback git state' };
        }
      }

      // 5. Truncate messages to include up to and including the target message
      let truncatedMessages = messages.slice(0, targetIndex + 1);

      // 5.5. Clear any old shouldResume flags, then set on the target message
      truncatedMessages = truncatedMessages.map((m: any, i: number) => {
        const { shouldResume, ...restMeta } = m.metadata || {};
        return {
          ...m,
          metadata: {
            ...restMeta,
            ...(i === truncatedMessages.length - 1 && { shouldResume: true })
          }
        };
      });

      // 6. Replace messages table with truncated set and update timestamp
      replaceMessagesInTable(db, input.subChatId, truncatedMessages);
      db.update(subChats).set({ updatedAt: new Date() }).where(eq(subChats.id, input.subChatId)).run();

      return {
        success: true,
        messages: truncatedMessages
      };
    }),

  /**
   * Update sub-chat session ID (for Claude resume)
   */
  updateSubChatSession: publicProcedure
    .input(z.object({ id: z.string(), sessionId: z.string().nullable() }))
    .mutation(({ input }) => {
      assertHarnessNotInPatch(input, 'updateSubChatSession');
      const db = getDatabase();
      return db.update(subChats).set({ sessionId: input.sessionId }).where(eq(subChats.id, input.id)).returning().get();
    }),

  /**
   * Update sub-chat mode
   */
  updateSubChatMode: publicProcedure
    .input(
      z.object({
        id: z.string(),
        mode: z.enum(['plan', 'execute', 'explore']),
        exitPlan: z.boolean().optional()
      })
    )
    .mutation(async ({ input }) => {
      assertHarnessNotInPatch(input, 'updateSubChatMode');
      const db = getDatabase();
      const result = db
        .update(subChats)
        .set({
          mode: input.mode,
          ...(input.exitPlan ? { sessionId: null, sessionMode: null } : {})
        })
        .where(eq(subChats.id, input.id))
        .returning()
        .get();
      if (input.exitPlan) {
        await markApproved(input.id);
        cleanupCodexAppServerSubChat(input.id);
      }
      return result;
    }),

  persistPlan: publicProcedure
    .input(
      z.object({
        subChatId: z.string(),
        content: z.string().min(1),
        source: z.string().optional(),
        title: z.string().optional()
      })
    )
    .mutation(async ({ input }) => {
      return ensurePlanWritten({
        subChatId: input.subChatId,
        content: input.content,
        source: input.source ?? 'fallback:approve',
        title: input.title?.trim() || extractPlanTitleFromContent(input.content),
        approvedAt: new Date().toISOString()
      });
    }),

  getCurrentPlan: publicProcedure.input(z.object({ subChatId: z.string() })).query(async ({ input }) => {
    const plan = await readCurrentPlan(input.subChatId);
    if (!plan) return { exists: false as const };
    return {
      exists: true as const,
      filePath: getPlanFilePath(input.subChatId),
      meta: { createdAt: plan.meta.createdAt, approvedAt: plan.meta.approvedAt }
    };
  }),

  getCurrentReview: publicProcedure.input(z.object({ subChatId: z.string() })).query(async ({ input }) => {
    const review = await readCurrentReview(input.subChatId);
    if (!review) return { exists: false as const };
    return { exists: true as const, meta: { createdAt: review.meta.createdAt, acceptedAt: review.meta.acceptedAt } };
  }),

  markReviewAccepted: publicProcedure.input(z.object({ subChatId: z.string() })).mutation(async ({ input }) => {
    await markAccepted(input.subChatId);
    console.log(`[churro-coder] markReviewAccepted sub=${input.subChatId}`);
  }),

  /**
   * Heavy: returns the review markdown body. Split from `getCurrentReview` so
   * the workflow snapshot (which only needs `{ exists }`) doesn't pull the
   * full content over IPC on every poll/invalidation.
   */
  getReviewContent: publicProcedure.input(z.object({ subChatId: z.string() })).query(async ({ input }) => {
    const review = await readCurrentReview(input.subChatId);
    if (!review) return { exists: false as const };
    return {
      exists: true as const,
      content: review.content,
      meta: { title: review.meta.title, createdAt: review.meta.createdAt, acceptedAt: review.meta.acceptedAt }
    };
  }),

  /**
   * Rename a sub-chat
   */
  renameSubChat: publicProcedure.input(z.object({ id: z.string(), name: z.string().min(1) })).mutation(({ input }) => {
    assertHarnessNotInPatch(input, 'renameSubChat');
    const db = getDatabase();
    return db.update(subChats).set({ name: input.name }).where(eq(subChats.id, input.id)).returning().get();
  }),

  /**
   * Delete a sub-chat
   */
  deleteSubChat: publicProcedure.input(z.object({ id: z.string() })).mutation(({ input }) => {
    const db = getDatabase();
    abortClaudeSessionsForSubChats([input.id]);
    rejectAllForSubChat(input.id, 'sub-chat-closed');
    const deleted = db.delete(subChats).where(eq(subChats.id, input.id)).returning().get();
    return deleted;
  }),

  /**
   * Delete a sub-chat only if it has no messages.
   * Used for auto-cleanup when a tab is closed without ever being used.
   * Idempotent — returns null if the sub-chat doesn't exist or has messages.
   */
  deleteSubChatIfEmpty: publicProcedure.input(z.object({ id: z.string() })).mutation(({ input }) => {
    const db = getDatabase();
    // Conservative match: keep any sub-chat the user invested effort
    // in. A renamed-but-never-typed-in sub-chat must survive — only
    // the truly-untouched (no name, no messages) rows are eligible.
    // Mirrors the shutdown sweep in [main/index.ts]'s before-quit
    // handler.
    const deleted =
      db
        .delete(subChats)
        .where(and(eq(subChats.id, input.id), eq(subChats.messageCount, 0), isNull(subChats.name)))
        .returning()
        .get() ?? null;
    return deleted;
  }),

  /**
   * Bulk-delete any sub-chats from the given id list that have no messages.
   * Used on window/app close to sweep up sub-chats created in the session
   * that the user never sent a message in.
   */
  deleteEmptySubChatsByIds: publicProcedure.input(z.object({ ids: z.array(z.string()) })).mutation(({ input }) => {
    if (input.ids.length === 0) return { deleted: 0 };
    const db = getDatabase();
    // Same conservative predicate as `deleteSubChatIfEmpty` — keep
    // anything named (the rename is a user investment) or
    // message-bearing.
    const result = db
      .delete(subChats)
      .where(and(inArray(subChats.id, input.ids), eq(subChats.messageCount, 0), isNull(subChats.name)))
      .returning()
      .all();
    return { deleted: result.length };
  }),

  /**
   * Get git diff for a chat's worktree
   */
  getDiff: publicProcedure.input(z.object({ chatId: z.string() })).query(async ({ input }) => {
    const db = getDatabase();
    const chat = db.select().from(chats).where(eq(chats.id, input.chatId)).get();

    if (!chat?.worktreePath) {
      return { diff: null, error: 'No worktree path' };
    }

    const result = await getWorktreeDiff(chat.worktreePath, chat.baseBranch ?? undefined);

    if (!result.success) {
      return { diff: null, error: result.error };
    }

    return { diff: result.diff || '' };
  }),

  /**
   * Get parsed diff with prefetched file contents
   * This endpoint does all diff parsing on the server side to avoid blocking UI
   * Uses GitCache for instant responses when diff hasn't changed
   */
  getParsedDiff: publicProcedure.input(z.object({ chatId: z.string() })).query(async ({ input }) => {
    const db = getDatabase();
    const chat = db.select().from(chats).where(eq(chats.id, input.chatId)).get();

    if (!chat?.worktreePath) {
      return {
        files: [],
        totalAdditions: 0,
        totalDeletions: 0,
        fileContents: {},
        error: 'No worktree path'
      };
    }

    // 1. Get raw diff (only uncommitted changes - don't show branch diff after commit)
    const result = await getWorktreeDiff(chat.worktreePath, chat.baseBranch ?? undefined, { onlyUncommitted: true });

    if (!result.success) {
      return {
        files: [],
        totalAdditions: 0,
        totalDeletions: 0,
        fileContents: {},
        error: result.error
      };
    }

    // 2. Check cache using diff hash
    const diffHash = computeContentHash(result.diff || '');
    type ParsedDiffResponse = {
      files: ReturnType<typeof splitUnifiedDiffByFile>;
      totalAdditions: number;
      totalDeletions: number;
      fileContents: Record<string, string>;
    };
    const cached = gitCache.getParsedDiff<ParsedDiffResponse>(chat.worktreePath, diffHash);
    if (cached) {
      return cached;
    }

    // 3. Parse diff into files
    const files = splitUnifiedDiffByFile(result.diff || '');

    // 4. Calculate totals
    const totalAdditions = files.reduce((sum, f) => sum + f.additions, 0);
    const totalDeletions = files.reduce((sum, f) => sum + f.deletions, 0);

    // 5. Prefetch file contents (first 20 files, non-deleted, non-binary)
    const MAX_PREFETCH = 20;
    const MAX_FILE_SIZE = 2 * 1024 * 1024; // 2MB

    const filesToFetch = files
      .filter((f) => !f.isBinary && !f.isDeletedFile)
      .slice(0, MAX_PREFETCH)
      .map((f) => ({
        key: f.key,
        filePath: f.newPath !== '/dev/null' ? f.newPath : f.oldPath
      }))
      .filter((f) => f.filePath && f.filePath !== '/dev/null');

    const fileContents: Record<string, string> = {};

    // Read files in parallel
    await Promise.all(
      filesToFetch.map(async ({ key, filePath }) => {
        try {
          const fullPath = path.join(chat.worktreePath!, filePath);

          // Check file size first
          const stats = await fs.stat(fullPath);
          if (stats.size > MAX_FILE_SIZE) {
            return; // Skip large files
          }

          const content = await fs.readFile(fullPath, 'utf-8');

          // Quick binary check (NUL bytes in first 8KB)
          const checkLength = Math.min(content.length, 8192);
          for (let i = 0; i < checkLength; i++) {
            if (content.charCodeAt(i) === 0) {
              return; // Skip binary files
            }
          }

          fileContents[key] = content;
        } catch {
          // File might not exist or be unreadable - skip
        }
      })
    );

    const response: ParsedDiffResponse = {
      files,
      totalAdditions,
      totalDeletions,
      fileContents
    };

    // 6. Store in cache
    gitCache.setParsedDiff(chat.worktreePath, diffHash, response);
    return response;
  }),

  generateCommitMessage: publicProcedure
    .input(
      z.object({
        chatId: z.string(),
        filePaths: z.array(z.string()).optional(),
        ollamaModel: z.string().nullish(),
        existingTitle: z.string().optional(),
        useOllamaFallback: z.boolean().optional(),
        // In-app Anthropic API key (customClaudeConfig). Never the subscription OAuth token.
        customConfig: z
          .object({ model: z.string().min(1), token: z.string().min(1), baseUrl: z.string().min(1) })
          .optional()
      })
    )
    .mutation(async ({ input }) => {
      const db = getDatabase();
      const chat = db.select().from(chats).where(eq(chats.id, input.chatId)).get();

      if (!chat?.worktreePath) {
        throw new Error('No worktree path');
      }

      const result = await getWorktreeDiff(chat.worktreePath, chat.baseBranch ?? undefined);
      if (!result.success || !result.diff) {
        throw new Error('Failed to get diff');
      }

      let files = splitUnifiedDiffByFile(result.diff);

      if (input.filePaths && input.filePaths.length > 0) {
        const selectedPaths = new Set(input.filePaths);
        files = files.filter((f) => {
          const filePath = f.newPath !== '/dev/null' ? f.newPath : f.oldPath;
          return (
            selectedPaths.has(filePath) ||
            [...selectedPaths].some((sp) => filePath.endsWith(sp) || sp.endsWith(filePath))
          );
        });
      }

      if (files.length === 0) {
        throw new Error('No changes to commit');
      }

      const filteredDiff = files.map((f) => f.diffText).join('\n');
      const additions = files.reduce((sum, f) => sum + f.additions, 0);
      const deletions = files.reduce((sum, f) => sum + f.deletions, 0);

      // Build chat context from recent user messages so the AI understands the task intent
      const chatContext = buildChatContextFromMessages(db, input.chatId);

      // 1. Try Claude (primary AI)
      const claudeResult = await generateCommitMessageWithClaude(
        filteredDiff,
        files.length,
        additions,
        deletions,
        input.existingTitle,
        chatContext,
        input.customConfig
      );
      if (claudeResult) {
        console.log('[generateCommitMessage] Generated via Claude, provider: claude');
        return { title: claudeResult.title, description: claudeResult.description, provider: 'claude' as const };
      }

      // 2. Try Ollama (fallback, only when enabled)
      if (input.useOllamaFallback) {
        const ollamaResult = await generateCommitMessageWithOllama(
          filteredDiff,
          files.length,
          additions,
          deletions,
          input.ollamaModel,
          input.existingTitle,
          chatContext
        );
        if (ollamaResult) {
          console.log('[generateCommitMessage] Generated via Ollama, provider: ollama');
          return { title: ollamaResult.title, description: ollamaResult.description, provider: 'ollama' as const };
        }
      }

      // 3. Heuristic fallback — always succeeds
      const heuristic = buildHeuristicCommitMessage(files, input.existingTitle);

      console.log('[generateCommitMessage] Generated via heuristic');
      return { title: heuristic.title, description: heuristic.description, provider: 'heuristic' as const };
    }),

  /**
   * Generate a name for a sub-chat using Ollama (local) or heuristic fallback
   */
  generateSubChatName: publicProcedure
    .input(
      z.object({
        userMessage: z.string(),
        ollamaModel: z.string().nullish(),
        // In-app Anthropic API key (customClaudeConfig). Never the subscription OAuth token.
        customConfig: z
          .object({ model: z.string().min(1), token: z.string().min(1), baseUrl: z.string().min(1) })
          .optional()
      })
    )
    .mutation(async ({ input }) => {
      try {
        const cleaned = stripTitleMentionTokens(input.userMessage);

        if (cleaned.length <= 64) {
          return { name: cleaned || getFallbackName(input.userMessage) };
        }

        const budgetController = new AbortController();
        const budgetTimer = setTimeout(() => budgetController.abort(), 5000);

        try {
          const claudeName = await generateChatNameWithClaude(
            input.userMessage,
            budgetController.signal,
            input.customConfig
          );
          if (claudeName) return { name: claudeName };

          const openaiName = await generateChatNameWithOpenAI(input.userMessage, budgetController.signal);
          if (openaiName) return { name: openaiName };

          if (!budgetController.signal.aborted) {
            const ollamaName = await generateChatNameWithOllama(
              input.userMessage,
              input.ollamaModel,
              budgetController.signal
            );
            if (ollamaName) return { name: ollamaName };
          }
        } finally {
          clearTimeout(budgetTimer);
        }

        return { name: getFallbackName(input.userMessage) };
      } catch (error) {
        console.error('[generateSubChatName] Error:', error);
        return { name: getFallbackName(input.userMessage) };
      }
    }),

  /**
   * Read the persisted rolling session summary for the Session sidebar widget.
   * `stale` is true when new messages have arrived since the summary was last
   * generated (drives the widget's auto-refresh + "updating" affordance).
   */
  getSessionSummary: publicProcedure.input(z.object({ subChatId: z.string() })).query(({ input }) => {
    const db = getDatabase();
    const row = db
      .select({
        summary: subChats.summary,
        summaryUpdatedAt: subChats.summaryUpdatedAt,
        summaryLastIdx: subChats.summaryLastIdx,
        lastMessageIdx: subChats.lastMessageIdx
      })
      .from(subChats)
      .where(eq(subChats.id, input.subChatId))
      .get();
    if (!row) return { summary: null as string | null, updatedAt: null as Date | null, stale: false };
    const stale = row.lastMessageIdx != null && (row.summaryLastIdx == null || row.lastMessageIdx > row.summaryLastIdx);
    return { summary: row.summary ?? null, updatedAt: row.summaryUpdatedAt ?? null, stale };
  }),

  /**
   * (Re)generate the rolling session summary from only the NEW messages since
   * the last summary. Provider order: explicit API key -> Claude subscription
   * (OAuth) -> Ollama; on none available, leaves the prior summary untouched.
   * Persists summary + summaryLastIdx + summaryUpdatedAt so it survives
   * restarts without re-work.
   */
  generateSessionSummary: publicProcedure
    .input(
      z.object({
        subChatId: z.string(),
        ollamaModel: z.string().nullish(),
        // In-app Anthropic API key (customClaudeConfig). Never the subscription OAuth token.
        customConfig: z
          .object({ model: z.string().min(1), token: z.string().min(1), baseUrl: z.string().min(1) })
          .optional()
      })
    )
    .mutation(async ({ input }) => {
      const db = getDatabase();
      const sub = db
        .select({ summary: subChats.summary, summaryLastIdx: subChats.summaryLastIdx })
        .from(subChats)
        .where(eq(subChats.id, input.subChatId))
        .get();
      if (!sub) return { summary: null as string | null, updated: false };

      const built = buildSessionSummaryInput(db, input.subChatId, sub.summaryLastIdx ?? -1);
      if (!built) return { summary: sub.summary ?? null, updated: false };

      // New rows exist but none are summarizable (images / tool_result-only).
      // Advance the cursor so getSessionSummary stops reporting `stale` and the
      // turn-completion trigger stops re-firing on the same empty span.
      if (built.text === null) {
        db.update(subChats).set({ summaryLastIdx: built.maxIdx }).where(eq(subChats.id, input.subChatId)).run();
        return { summary: sub.summary ?? null, updated: false };
      }

      // Serialize concurrent triggers for the same sub-chat — don't pay twice.
      if (sessionSummaryInFlight.has(input.subChatId)) {
        return { summary: sub.summary ?? null, updated: false };
      }
      sessionSummaryInFlight.add(input.subChatId);

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 12000);
      try {
        // Order: explicit API key -> Claude subscription -> Ollama. Track which
        // path produced the summary for tracing (never log the token itself).
        let authUsed: 'api-key' | 'subscription' | 'ollama' | null = null;
        let summary = await generateSessionSummaryWithClaude(
          sub.summary ?? null,
          built.text,
          controller.signal,
          input.customConfig
        );
        if (summary) authUsed = 'api-key';
        if (!summary && !controller.signal.aborted) {
          summary = await generateSessionSummaryWithSubscription(sub.summary ?? null, built.text, controller.signal);
          if (summary) authUsed = 'subscription';
        }
        if (!summary && !controller.signal.aborted) {
          summary = await generateSessionSummaryWithOllama(
            sub.summary ?? null,
            built.text,
            input.ollamaModel,
            controller.signal
          );
          if (summary) authUsed = 'ollama';
        }
        if (!summary) {
          console.log(`[session-summary] sub=${input.subChatId} outcome=skip reason=no-provider`);
          return { summary: sub.summary ?? null, updated: false };
        }
        const trimmed = summary.slice(0, SESSION_SUMMARY_MAX_CHARS);
        db.update(subChats)
          .set({ summary: trimmed, summaryUpdatedAt: new Date(), summaryLastIdx: built.maxIdx })
          .where(eq(subChats.id, input.subChatId))
          .run();
        console.log(
          `[session-summary] sub=${input.subChatId} auth=${authUsed} outcome=ok lastIdx=${built.maxIdx} len=${trimmed.length}`
        );
        return { summary: trimmed, updated: true };
      } catch (error) {
        console.error(`[session-summary] sub=${input.subChatId} error:`, error);
        return { summary: sub.summary ?? null, updated: false };
      } finally {
        clearTimeout(timer);
        sessionSummaryInFlight.delete(input.subChatId);
      }
    }),

  // ============ PR-related procedures ============

  /**
   * Get PR context for message generation (branch info, uncommitted changes, etc.)
   */
  getPrContext: publicProcedure
    .input(z.object({ chatId: z.string(), subChatId: z.string().optional() }))
    .query(async ({ input }) => {
      const db = getDatabase();
      const chat = db.select().from(chats).where(eq(chats.id, input.chatId)).get();

      if (!chat?.worktreePath) {
        return null;
      }

      const project = db.select().from(projects).where(eq(projects.id, chat.projectId)).get();

      try {
        const git = simpleGit(chat.worktreePath);
        const status = await git.status();

        // Check if upstream exists
        let hasUpstream = false;
        try {
          const tracking = await git.raw(['rev-parse', '--abbrev-ref', '@{upstream}']);
          hasUpstream = !!tracking.trim();
        } catch {
          hasUpstream = false;
        }

        // Provider info for agent prompt generation. Null/undefined for
        // unsupported providers keeps the renderer on the GitHub default.
        const provider =
          project?.gitProvider === 'github' || project?.gitProvider === 'azure' ? project.gitProvider : null;
        const azure =
          provider === 'azure' && project?.gitOwner && project?.gitProject && project?.gitRepo
            ? {
                organization: project.gitOwner,
                project: project.gitProject,
                repository: project.gitRepo
              }
            : undefined;

        // OpenSpec change context (only when a subChatId is provided and bound to a change)
        let openspecChange: { name: string; path: string } | undefined;
        if (input.subChatId) {
          const subChat = db.select().from(subChats).where(eq(subChats.id, input.subChatId)).get();
          if (subChat?.openspecChangeId) {
            const changeName = subChat.openspecChangeId;
            openspecChange = {
              name: changeName,
              path: `openspec/changes/${changeName}`
            };
          }
        }

        return {
          branch: chat.branch || status.current || 'unknown',
          baseBranch: chat.baseBranch || 'main',
          uncommittedCount: status.files.length,
          hasUpstream,
          provider,
          azure,
          openspecChange,
          existingPrUrl: chat.prUrl ?? null
        };
      } catch (error) {
        console.error('[getPrContext] Error:', error);
        return null;
      }
    }),

  /**
   * Update PR info after Claude creates a PR
   */
  updatePrInfo: publicProcedure
    .input(
      z.object({
        chatId: z.string(),
        prUrl: z.string(),
        prNumber: z.number()
      })
    )
    .mutation(async ({ input }) => {
      const db = getDatabase();
      const result = db
        .update(chats)
        .set({
          prUrl: input.prUrl,
          prNumber: input.prNumber
        })
        .where(eq(chats.id, input.chatId))
        .returning()
        .get();

      // Track PR created
      trackPRCreated({
        workspaceId: input.chatId,
        prNumber: input.prNumber
      });

      return result;
    }),

  /**
   * Get PR status from GitHub (via gh CLI).
   *
   * Back-fills `chat.prNumber` and `chat.prUrl` when the live fetch detects a
   * PR — this keeps the sidebar workspace card (which reads from the DB) in
   * sync without requiring callers to write those columns manually.
   */
  getPrStatus: publicProcedure.input(z.object({ chatId: z.string() })).query(async ({ input }) => {
    const db = getDatabase();
    const chat = db.select().from(chats).where(eq(chats.id, input.chatId)).get();

    if (!chat?.worktreePath) {
      return null;
    }

    // This is polled every 30 s from the renderer. A worktree directory that was deleted or
    // moved outside the app makes `simpleGit(path)` throw "Cannot use simple-git on a directory
    // that does not exist" (reported to Sentry on every poll) — treat it as "no PR status".
    if (!existsSync(chat.worktreePath)) {
      console.warn(`[chats.getPrStatus] worktree missing chat=${input.chatId} — skipping PR status`);
      return null;
    }

    const status = await fetchPRStatus(chat.worktreePath);

    // Compute how many commits the current branch is behind its base branch
    // (e.g. main). Used by the Status widget to flag "Base branch has new
    // commits" before the PR is created.
    //
    // First do a quiet `git fetch origin <baseBranch>` so the origin ref is
    // actually fresh — without this, the count reflects whatever was last
    // fetched manually / by an agent push and silently under-reports when
    // teammates push to main. The fetch is bounded by an 8 s timeout so a
    // stalled network can't block the 30 s poll. All errors swallowed
    // (offline, no remote, auth failure, timeout) — we fall back to whatever
    // origin/<baseBranch> we already have, which matches the previous
    // behaviour.
    // One git handle reused by both the base-branch-behind count and the
    // remote-branch-gone detection below.
    const git = simpleGit(chat.worktreePath);

    let baseBranchBehind = 0;
    try {
      const baseBranch = chat.baseBranch || 'main';
      try {
        await Promise.race([
          git.fetch('origin', baseBranch, ['--quiet']),
          new Promise((_, reject) => setTimeout(() => reject(new Error('fetch timeout')), 8000))
        ]);
      } catch {
        // Stale origin ref is acceptable — better than blocking the poll.
      }
      const out = await git.raw(['rev-list', '--count', `HEAD..origin/${baseBranch}`]);
      baseBranchBehind = Number.parseInt(out.trim(), 10) || 0;
    } catch {
      baseBranchBehind = 0;
    }

    // Detect "remote branch [gone]": the workspace's branch had an upstream
    // that has since been deleted on the remote (the classic PR-squash-merge +
    // auto-delete-head-branch flow). Tri-state so the renderer can distinguish
    // a confirmed answer from a network failure and avoid flicker:
    //   false     — no upstream configured, or branch still exists on remote
    //   true       — upstream tracking is `[gone]`
    //   'unknown'  — couldn't determine (prune failed/timed out)
    //
    // We reuse the `branchExistsOnRemote` signal `fetchPRStatus` already computed
    // (cached, no extra network) as a GATE: only when an upstream is configured
    // locally AND the provider reports the branch is no longer on the remote do
    // we spend a bounded `git remote prune origin` to make the local tracking
    // ref authoritative, then confirm `[gone]`. This means the common
    // pushed-but-not-merged case pays zero extra network, and a transient gh
    // "error" (also surfaced as branchExistsOnRemote=false) cannot produce a
    // false positive — prune never drops a ref whose branch still exists.
    let remoteBranchGone: boolean | 'unknown' = false;
    try {
      const branch = (await git.raw(['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
      const readTrack = async () =>
        (await git.raw(['for-each-ref', '--format=%(upstream:track)', `refs/heads/${branch}`])).trim();
      let track = await readTrack();
      if (track.length === 0) {
        // No upstream configured (never pushed / pushed without -u) — not gone.
        remoteBranchGone = false;
      } else if (track.includes('gone')) {
        // A prior fetch/prune already pruned the deleted ref — no new network.
        remoteBranchGone = true;
      } else if (status?.branchExistsOnRemote === false) {
        // Provider says the branch is no longer on the remote: prune stale
        // remote-tracking refs (bounded), then re-read. Mirrors
        // cleanBranchesWithoutRemote.
        try {
          await Promise.race([
            git.raw(['remote', 'prune', 'origin']),
            new Promise((_, reject) => setTimeout(() => reject(new Error('prune timeout')), 8000))
          ]);
          track = await readTrack();
          remoteBranchGone = track.includes('gone');
        } catch (err) {
          // Network failure/timeout — keep prior renderer state, don't force a flip.
          remoteBranchGone = 'unknown';
          console.warn(
            `[getPrStatus] remote prune failed; remoteBranchGone=unknown chatId=${input.chatId} worktree=${chat.worktreePath}:`,
            err instanceof Error ? err.message : err
          );
        }
      } else {
        // Upstream configured and branch still on remote (or provider status
        // unavailable) — not gone.
        remoteBranchGone = false;
      }
    } catch (err) {
      remoteBranchGone = 'unknown';
      console.warn(
        `[getPrStatus] remoteBranchGone detection failed chatId=${input.chatId} worktree=${chat.worktreePath}:`,
        err instanceof Error ? err.message : err
      );
    }

    // Back-fill DB so the sidebar badge can render from cached fields
    const pr = status?.pr;
    const nextNumber = pr?.number ?? null;
    const nextUrl = pr?.url ?? null;
    if (nextNumber !== chat.prNumber || nextUrl !== chat.prUrl) {
      try {
        db.update(chats).set({ prNumber: nextNumber, prUrl: nextUrl }).where(eq(chats.id, input.chatId)).run();
      } catch (err) {
        console.error('[getPrStatus] Failed to back-fill PR fields:', err);
      }
    }

    if (status === null) {
      return null;
    }
    return { ...status, baseBranchBehind, remoteBranchGone };
  }),

  refreshWorkflowCaches: publicProcedure.input(z.object({ chatId: z.string() })).mutation(async ({ input }) => {
    const db = getDatabase();
    const chat = db.select().from(chats).where(eq(chats.id, input.chatId)).get();
    const worktreePath = chat?.worktreePath ?? null;
    if (!worktreePath) return { ok: true };
    gitCache.invalidateStatus(worktreePath);
    invalidatePRCache(worktreePath);
    console.log('[refreshWorkflowCaches] busted', { chatId: input.chatId, worktreePath });
    return { ok: true };
  }),

  /**
   * Merge PR via gh CLI
   * First checks if PR is mergeable, returns helpful error if conflicts exist
   */
  mergePr: publicProcedure
    .input(
      z.object({
        chatId: z.string(),
        method: z.enum(['merge', 'squash', 'rebase']).default('squash')
      })
    )
    .mutation(async ({ input }) => {
      const db = getDatabase();
      const chat = db.select().from(chats).where(eq(chats.id, input.chatId)).get();

      if (!chat?.worktreePath || !chat?.prNumber) {
        throw new Error('No PR to merge');
      }

      // Check PR mergeability before attempting merge (provider-agnostic)
      const prStatus = await fetchPRStatus(chat.worktreePath);
      if (prStatus?.pr?.mergeable === 'CONFLICTING') {
        throw new Error(
          'MERGE_CONFLICT: This PR has merge conflicts with the base branch. ' +
            'Please sync your branch with the latest changes from main to resolve conflicts.'
        );
      }

      try {
        return await mergePR({
          worktreePath: chat.worktreePath,
          prNumber: chat.prNumber,
          method: input.method
        });
      } catch (error) {
        console.error('[mergePr] Error:', error);
        const errorMsg = error instanceof Error ? error.message : 'Failed to merge PR';

        // Normalize non-prefixed conflict messages to the MERGE_CONFLICT: contract
        // so the renderer surfaces the "Sync with Main" action.
        if (
          !errorMsg.startsWith('MERGE_CONFLICT:') &&
          (errorMsg.includes('not mergeable') ||
            errorMsg.includes('merge conflict') ||
            errorMsg.includes('cannot be cleanly created') ||
            errorMsg.includes('CONFLICTING'))
        ) {
          throw new Error(
            'MERGE_CONFLICT: This PR has merge conflicts with the base branch. ' +
              'Please sync your branch with the latest changes from main to resolve conflicts.'
          );
        }

        throw new Error(errorMsg);
      }
    }),

  /**
   * Fetch issue + review comments for the current branch's PR.
   */
  getPrComments: publicProcedure.input(z.object({ chatId: z.string() })).query(async ({ input }) => {
    const db = getDatabase();
    const chat = db.select().from(chats).where(eq(chats.id, input.chatId)).get();

    if (!chat?.worktreePath) return [];
    return await fetchPRComments(chat.worktreePath);
  }),

  /**
   * Rename a PR title via `gh pr edit`.
   *
   * Caller passes the PR number explicitly so that switching branches
   * between opening the dialog and saving can't rename the wrong PR.
   * Falls back to the current-branch PR when `prNumber` is omitted.
   */
  updatePrTitle: publicProcedure
    .input(
      z.object({
        chatId: z.string(),
        title: z.string().trim().min(1).max(256),
        prNumber: z.number().int().positive().optional()
      })
    )
    .mutation(async ({ input }) => {
      const db = getDatabase();
      const chat = db.select().from(chats).where(eq(chats.id, input.chatId)).get();

      if (!chat?.worktreePath) {
        throw new Error('No worktree path for this chat');
      }

      try {
        const result = await updatePRTitle({
          worktreePath: chat.worktreePath,
          title: input.title,
          prNumber: input.prNumber
        });
        invalidatePRCache(chat.worktreePath);
        return result;
      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : 'Failed to update PR title';
        console.error('[updatePrTitle] Error:', error);
        if (errorMsg.includes('no pull requests found')) {
          throw new Error('No pull request exists for the current branch');
        }
        throw new Error(errorMsg);
      }
    }),

  /**
   * Get file change stats for workspaces.
   *
   * Reads from cached columns on `sub_chats` (kept in sync by every messages-write path).
   * Supports two modes:
   * - openSubChatIds: query specific sub-chats (used by main sidebar)
   * - chatIds: query all sub-chats for given chats (used by archive popover)
   */
  getFileStats: publicProcedure
    .input(
      z.object({
        openSubChatIds: z.array(z.string()).optional(),
        chatIds: z.array(z.string()).optional()
      })
    )
    .query(({ input }) => {
      const db = getDatabase();

      // Early return if nothing to check
      if (
        (!input.openSubChatIds || input.openSubChatIds.length === 0) &&
        (!input.chatIds || input.chatIds.length === 0)
      ) {
        return [];
      }

      const whereClause =
        input.chatIds && input.chatIds.length > 0
          ? inArray(subChats.chatId, input.chatIds)
          : inArray(subChats.id, input.openSubChatIds!);

      const rows = db
        .select({
          chatId: subChats.chatId,
          additions: sql<number>`COALESCE(SUM(${subChats.fileStatsAdditions}), 0)`,
          deletions: sql<number>`COALESCE(SUM(${subChats.fileStatsDeletions}), 0)`,
          fileCount: sql<number>`COALESCE(SUM(${subChats.fileStatsFileCount}), 0)`
        })
        .from(subChats)
        .where(whereClause)
        .groupBy(subChats.chatId)
        .all();

      return rows
        .filter((r) => r.chatId !== null && r.fileCount > 0)
        .map((r) => ({
          chatId: r.chatId as string,
          additions: Number(r.additions),
          deletions: Number(r.deletions),
          fileCount: Number(r.fileCount)
        }));
    }),

  /**
   * Get sub-chats with pending plan approvals
   * Uses mode field as source of truth: mode="plan" + completed ExitPlanMode = pending approval
   * Logic must match active-chat.tsx hasUnapprovedPlan
   * REQUIRES openSubChatIds to avoid loading all sub-chats (performance optimization)
   */
  getPendingPlanApprovals: publicProcedure.input(z.object({ openSubChatIds: z.array(z.string()) })).query(({ input }) =>
    timedSync(
      'chats.getPendingPlanApprovals',
      () => {
        const db = getDatabase();
        if (input.openSubChatIds.length === 0) return [];

        // Filter to plan-mode sub_chats only — most won't have pending approvals
        const planSubChats = db
          .select({ chatId: subChats.chatId, subChatId: subChats.id })
          .from(subChats)
          .where(and(inArray(subChats.id, input.openSubChatIds), eq(subChats.mode, 'plan')))
          .all();

        if (planSubChats.length === 0) return [];

        type ApprovalMsg = { role: string; parts: any[]; metadata?: any };

        // Decision for ONE message, newest-first: true/false = decisive, undefined = keep walking.
        // (Same rules as the former whole-history scan; see active-chat.tsx hasUnapprovedPlan.)
        const decideApproval = (msg: ApprovalMsg | undefined): boolean | undefined => {
          if (!msg || msg.role !== 'assistant' || !msg.parts) return undefined;

          const exitPlanPart = msg.parts.find((p: any) => p.type === 'tool-ExitPlanMode');
          if (exitPlanPart && exitPlanPart.output !== undefined) return true;

          const planWritePart = msg.parts.find((p: any) => {
            if (p.type !== 'tool-PlanWrite') return false;
            if (p.output === undefined && p.result === undefined) return false;
            const plan = getPlanFromPlanWritePart(p);
            return Boolean(plan) && (plan.status ?? 'awaiting_approval') === 'awaiting_approval';
          });
          if (planWritePart) return true;

          if (msg.parts.some((p: any) => p.type === 'tool-PlanWrite')) return false;

          const hasPendingAskUserQuestion = msg.parts.some(
            (p: any) =>
              p.type === 'tool-AskUserQuestion' &&
              p.input?.questions &&
              p.state !== 'output-available' &&
              p.state !== 'output-error' &&
              p.state !== 'result'
          );
          if (hasPendingAskUserQuestion) return false;

          const msgModel = msg.metadata?.model;
          if (
            msgModel &&
            getProviderForModelId(String(msgModel)) === 'codex' &&
            msg.parts.some((p: any) => p.type === 'text' && p.text?.trim())
          ) {
            return true;
          }
          return undefined;
        };

        // Walk each sub-chat's messages NEWEST-FIRST in small pages and stop at the first decisive
        // message. This polls every 5 s per open plan-mode sub-chat, and it used to SELECT * +
        // JSON.parse every row of every plan sub-chat's whole history (a 2+ MB session re-parsed
        // every tick). Decisive messages are almost always within the last few rows, so typical
        // cost is one small page; the result is identical because the old loop also walked
        // newest-first and returned at the first decisive message.
        const hasPendingPlanApproval = (subChatId: string): boolean =>
          walkNewestFirst(
            (beforeIdx, pageSize) =>
              db
                .select()
                .from(messages)
                .where(
                  beforeIdx === null
                    ? eq(messages.subChatId, subChatId)
                    : and(eq(messages.subChatId, subChatId), lt(messages.idx, beforeIdx))
                )
                .orderBy(desc(messages.idx))
                .limit(pageSize)
                .all(),
            (row) => {
              let msg: ApprovalMsg;
              try {
                const parts = JSON.parse(row.parts);
                const metadata = row.metadata ? JSON.parse(row.metadata) : undefined;
                msg = { role: row.role, parts, ...(metadata !== undefined ? { metadata } : {}) };
              } catch {
                return undefined; // skip unparseable rows
              }
              return decideApproval(msg);
            },
            false
          );

        const pendingApprovals: Array<{ subChatId: string; chatId: string }> = [];
        for (const sc of planSubChats) {
          if (!sc.subChatId || !sc.chatId) continue;
          if (hasPendingPlanApproval(sc.subChatId)) {
            pendingApprovals.push({ subChatId: sc.subChatId, chatId: sc.chatId });
          }
        }
        return pendingApprovals;
      },
      { openSubChats: input.openSubChatIds.length }
    )
  ),

  /**
   * Get worktree status for archive dialog
   * Returns whether workspace has a worktree and uncommitted changes count
   */
  getWorktreeStatus: publicProcedure.input(z.object({ chatId: z.string() })).query(async ({ input }) => {
    const db = getDatabase();
    const chat = db.select().from(chats).where(eq(chats.id, input.chatId)).get();

    // No worktree if no branch (local mode)
    if (!chat?.worktreePath || !chat?.branch) {
      return { hasWorktree: false, uncommittedCount: 0 };
    }

    try {
      const git = simpleGit(chat.worktreePath);
      const status = await git.status();

      return {
        hasWorktree: true,
        uncommittedCount: status.files.length
      };
    } catch (error) {
      // Worktree path doesn't exist or git error
      console.warn('[getWorktreeStatus] Error checking worktree:', error);
      return { hasWorktree: false, uncommittedCount: 0 };
    }
  }),

  /**
   * Export a chat conversation to various formats.
   * Supports exporting entire workspace or a single sub-chat.
   * Useful for sharing, backup, or importing into other tools.
   */
  exportChat: publicProcedure
    .input(
      z.object({
        chatId: z.string(),
        subChatId: z.string().optional(), // If provided, export only this sub-chat
        format: z.enum(['json', 'markdown', 'text']).default('markdown')
      })
    )
    .query(async ({ input }) => {
      const db = getDatabase();
      const chat = db.select().from(chats).where(eq(chats.id, input.chatId)).get();

      if (!chat) {
        throw new Error('Chat not found');
      }

      const project = db.select().from(projects).where(eq(projects.id, chat.projectId)).get();

      // Query sub-chats: either a specific one or all for the chat
      let chatSubChats;
      if (input.subChatId) {
        // Export single sub-chat
        const singleSubChat = db
          .select()
          .from(subChats)
          .where(
            and(
              eq(subChats.id, input.subChatId),
              eq(subChats.chatId, input.chatId) // Ensure sub-chat belongs to this chat
            )
          )
          .get();

        if (!singleSubChat) {
          throw new Error('Sub-chat not found');
        }
        chatSubChats = [singleSubChat];
      } else {
        // Export all sub-chats
        chatSubChats = db
          .select()
          .from(subChats)
          .where(eq(subChats.chatId, input.chatId))
          .orderBy(subChats.createdAt)
          .all();
      }

      // load messages from normalized table
      const subChatIds = chatSubChats.map((sc) => sc.id);
      const messagesBySubChat = readMessagesForSubChats(db, subChatIds);

      const allMessages: Array<{
        subChatId: string;
        subChatName: string | null;
        messages: Array<{
          id: string;
          role: string;
          parts: Array<{ type: string; text?: string; [key: string]: any }>;
          metadata?: any;
        }>;
      }> = chatSubChats.map((sc) => ({
        subChatId: sc.id,
        subChatName: sc.name,
        messages: messagesBySubChat.get(sc.id) ?? []
      }));

      // Sanitize filename - remove characters that are invalid on Windows/macOS/Linux
      const sanitizeFilename = (name: string): string => {
        return (
          name
            .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_') // Invalid chars
            .replace(/\s+/g, '_') // Replace spaces with underscores
            .replace(/_+/g, '_') // Collapse multiple underscores
            .replace(/^_|_$/g, '') // Trim underscores from ends
            .slice(0, 100) || // Limit length
          'chat'
        ); // Fallback if empty
      };

      // Use sub-chat name if exporting single sub-chat, otherwise use chat name
      const exportName =
        input.subChatId && chatSubChats[0]?.name
          ? `${chat.name || 'chat'}-${chatSubChats[0].name}`
          : chat.name || 'chat';
      const safeFilename = sanitizeFilename(exportName);

      if (input.format === 'json') {
        return {
          format: 'json' as const,
          content: JSON.stringify(
            {
              exportedAt: new Date().toISOString(),
              chat: {
                id: chat.id,
                name: chat.name,
                createdAt: chat.createdAt,
                branch: chat.branch,
                baseBranch: chat.baseBranch,
                prUrl: chat.prUrl
              },
              project: project
                ? {
                    id: project.id,
                    name: project.name,
                    path: project.path
                  }
                : null,
              conversations: allMessages
            },
            null,
            2
          ),
          filename: `${safeFilename}-${chat.id.slice(0, 8)}.json`
        };
      }

      if (input.format === 'text') {
        // plain text format
        let text = `# ${chat.name || 'Untitled Chat'}\n`;
        text += `exported: ${new Date().toISOString()}\n`;
        if (project) {
          text += `project: ${project.name}\n`;
        }
        text += `\n---\n\n`;

        for (const subChatData of allMessages) {
          if (subChatData.subChatName) {
            text += `## ${subChatData.subChatName}\n\n`;
          }

          for (const msg of subChatData.messages) {
            const role = msg.role === 'user' ? 'You' : 'Assistant';
            text += `${role}:\n`;

            for (const part of msg.parts || []) {
              if (part.type === 'text' && part.text) {
                text += `${part.text}\n`;
              } else if (part.type?.startsWith('tool-') && part.toolName) {
                text += `[used ${part.toolName} tool]\n`;
              }
            }
            text += '\n';
          }
        }

        return {
          format: 'text' as const,
          content: text,
          filename: `${safeFilename}-${chat.id.slice(0, 8)}.txt`
        };
      }

      // markdown format (default)
      let markdown = `# ${chat.name || 'Untitled Chat'}\n\n`;
      markdown += `**Exported:** ${new Date().toISOString()}\n\n`;
      if (project) {
        markdown += `**Project:** ${project.name}\n\n`;
      }
      if (chat.branch) {
        markdown += `**Branch:** \`${chat.branch}\`\n\n`;
      }
      if (chat.prUrl) {
        markdown += `**PR:** [${chat.prUrl}](${chat.prUrl})\n\n`;
      }
      markdown += `---\n\n`;

      for (const subChatData of allMessages) {
        if (subChatData.subChatName) {
          markdown += `## ${subChatData.subChatName}\n\n`;
        }

        for (const msg of subChatData.messages) {
          const role = msg.role === 'user' ? '**You**' : '**Assistant**';
          markdown += `### ${role}\n\n`;

          for (const part of msg.parts || []) {
            if (part.type === 'text' && part.text) {
              markdown += `${part.text}\n\n`;
            } else if (part.type?.startsWith('tool-') && part.toolName) {
              const toolName = part.toolName;
              if (toolName === 'Bash' && part.input?.command) {
                markdown += `\`\`\`bash\n${part.input.command}\n\`\`\`\n\n`;
              } else if ((toolName === 'Edit' || toolName === 'Write') && part.input?.file_path) {
                markdown += `> Modified: \`${part.input.file_path}\`\n\n`;
              } else if (toolName === 'Read' && part.input?.file_path) {
                markdown += `> Read: \`${part.input.file_path}\`\n\n`;
              } else {
                markdown += `> *Used ${toolName} tool*\n\n`;
              }
            }
          }
        }
      }

      return {
        format: 'markdown' as const,
        content: markdown,
        filename: `${safeFilename}-${chat.id.slice(0, 8)}.md`
      };
    }),

  /**
   * Get basic stats for a chat (message count, tool usage, etc.)
   * Supports both full chat stats and individual sub-chat stats.
   * Useful for showing chat summary in sidebar or export dialogs.
   */
  getChatStats: publicProcedure
    .input(
      z.object({
        chatId: z.string(),
        subChatId: z.string().optional() // If provided, return stats for only this sub-chat
      })
    )
    .query(({ input }) => {
      const db = getDatabase();

      let chatSubChats;
      if (input.subChatId) {
        // Get stats for a single sub-chat
        const singleSubChat = db
          .select()
          .from(subChats)
          .where(and(eq(subChats.id, input.subChatId), eq(subChats.chatId, input.chatId)))
          .get();

        chatSubChats = singleSubChat ? [singleSubChat] : [];
      } else {
        // Get stats for all sub-chats
        chatSubChats = db.select().from(subChats).where(eq(subChats.chatId, input.chatId)).all();
      }

      let messageCount = 0;
      let userMessageCount = 0;
      let assistantMessageCount = 0;
      let toolCalls = 0;
      const toolUsage: Record<string, number> = {};
      let totalInputTokens = 0;
      let totalOutputTokens = 0;

      const statsBySubChat = readMessagesForSubChats(
        db,
        chatSubChats.map((sc) => sc.id)
      );

      for (const subChat of chatSubChats) {
        const msgs = statsBySubChat.get(subChat.id) ?? [];
        for (const msg of msgs as Array<{
          role: string;
          parts?: Array<{ type: string; toolName?: string }>;
          metadata?: { usage?: { inputTokens?: number; outputTokens?: number } };
        }>) {
          messageCount++;
          if (msg.role === 'user') {
            userMessageCount++;
          } else if (msg.role === 'assistant') {
            assistantMessageCount++;

            for (const part of msg.parts || []) {
              if (part.type?.startsWith('tool-') && part.toolName) {
                toolCalls++;
                toolUsage[part.toolName] = (toolUsage[part.toolName] || 0) + 1;
              }
            }

            if (msg.metadata?.usage) {
              totalInputTokens += msg.metadata.usage.inputTokens || 0;
              totalOutputTokens += msg.metadata.usage.outputTokens || 0;
            }
          }
        }
      }

      return {
        messageCount,
        userMessageCount,
        assistantMessageCount,
        toolCalls,
        toolUsage,
        totalInputTokens,
        totalOutputTokens,
        subChatCount: chatSubChats.length
      };
    }),

  /** Initialize OpenSpec for a workspace by delegating to the PATH-installed CLI. */
  openspecInit: publicProcedure
    .input(
      z.object({
        chatId: z.string(),
        tools: z.array(z.enum(['claude', 'codex'])).default(['claude', 'codex']),
        force: z.boolean().default(false)
      })
    )
    .mutation(async ({ input }) => {
      const db = getDatabase();
      const chat = db.select().from(chats).where(eq(chats.id, input.chatId)).get();
      if (!chat) throw new Error('Workspace not found');

      const project = db.select().from(projects).where(eq(projects.id, chat.projectId)).get();
      if (!project) throw new Error('Project not found for workspace');

      const targetRoot = chat.worktreePath || project.path;
      try {
        await fs.access(targetRoot);
      } catch {
        throw new Error(`Workspace path does not exist on disk: ${targetRoot}`);
      }

      const { assertOpenspecBinAvailable } = await import('../../../lib/openspec/openspec-bin-path');
      await assertOpenspecBinAvailable();

      const { detectOpenspecState } = await import('../../../lib/openspec/init-detection');
      const state = await detectOpenspecState(targetRoot, input.tools);
      if (state.state === 'ok' && !input.force) {
        console.log(`[Chats] openspec init skipped (already ok) chat=${input.chatId}`);
        return { targetRoot, tools: input.tools, alreadyInitialized: true };
      }

      const { runOpenspecCli } = await import('../../../lib/openspec/run-openspec-cli');
      const cliArgs = [
        'init',
        '--tools',
        input.tools.join(','),
        '--profile',
        'core',
        ...(input.force ? ['--force'] : [])
      ];
      await runOpenspecCli(cliArgs, targetRoot);

      db.update(chats)
        .set({ openspecTools: JSON.stringify(input.tools) })
        .where(eq(chats.id, input.chatId))
        .run();

      console.log(
        `[Chats] openspec init done chat=${input.chatId} target=${targetRoot} tools=${input.tools.join(',')}`
      );
      return { targetRoot, tools: input.tools, alreadyInitialized: false };
    }),

  /** Run `openspec update` in the workspace to pull upstream skill/command changes. */
  openspecUpdate: publicProcedure.input(z.object({ chatId: z.string() })).mutation(async ({ input }) => {
    const db = getDatabase();
    const chat = db.select().from(chats).where(eq(chats.id, input.chatId)).get();
    if (!chat) throw new Error('Workspace not found');

    const project = db.select().from(projects).where(eq(projects.id, chat.projectId)).get();
    if (!project) throw new Error('Project not found for workspace');

    const targetRoot = chat.worktreePath || project.path;

    const { assertOpenspecBinAvailable } = await import('../../../lib/openspec/openspec-bin-path');
    await assertOpenspecBinAvailable();

    const { runOpenspecCli } = await import('../../../lib/openspec/run-openspec-cli');
    await runOpenspecCli(['update'], targetRoot);

    console.log(`[Chats] openspec update done chat=${input.chatId} target=${targetRoot}`);
    return { targetRoot };
  }),

  /** (Re-)install per-tool skills without touching the spec/change content. */
  openspecInstallTools: publicProcedure
    .input(
      z.object({
        chatId: z.string(),
        tools: z.array(z.enum(['claude', 'codex']))
      })
    )
    .mutation(async ({ input }) => {
      const db = getDatabase();
      const chat = db.select().from(chats).where(eq(chats.id, input.chatId)).get();
      if (!chat) throw new Error('Workspace not found');

      const project = db.select().from(projects).where(eq(projects.id, chat.projectId)).get();
      if (!project) throw new Error('Project not found for workspace');

      const targetRoot = chat.worktreePath || project.path;

      const { assertOpenspecBinAvailable } = await import('../../../lib/openspec/openspec-bin-path');
      await assertOpenspecBinAvailable();

      const { runOpenspecCli } = await import('../../../lib/openspec/run-openspec-cli');
      await runOpenspecCli(['init', '--tools', input.tools.join(','), '--profile', 'core'], targetRoot);

      db.update(chats)
        .set({ openspecTools: JSON.stringify(input.tools) })
        .where(eq(chats.id, input.chatId))
        .run();

      console.log(`[Chats] openspec install-tools done chat=${input.chatId} tools=${input.tools.join(',')}`);
      return { targetRoot, tools: input.tools };
    }),

  /** Query the current OpenSpec state by project (pre-chat, for the new-workspace form). */
  openspecStateByProject: publicProcedure
    .input(
      z.object({
        projectId: z.string(),
        tools: z.array(z.enum(['claude', 'codex'])).default(['claude', 'codex'])
      })
    )
    .query(async ({ input }) => {
      const db = getDatabase();
      const project = db.select().from(projects).where(eq(projects.id, input.projectId)).get();
      if (!project) throw new Error('Project not found');

      const targetRoot = project.path;

      const { detectOpenspecState } = await import('../../../lib/openspec/init-detection');
      const result = await detectOpenspecState(targetRoot, input.tools);

      return { ...result, targetRoot };
    }),

  /**
   * Build a TerminalBootstrap config for a CLI-harness subChat.
   * Returns either a bootstrap object or a typed BootstrapError.
   */
  buildCliBootstrap: publicProcedure
    .input(
      z.object({
        subChatId: z.string(),
        harness: z.enum(['claude-cli', 'codex-cli']),
        cwd: z.string().optional(),
        /** Direct workspace/chat ID — used as a fallback when the subChat row is missing (e.g. ghost panels after a DB wipe). */
        chatId: z.string().optional(),
        /** 'initial': first spawn — inject bootstrap prompt (skipped if already bootstrapped). 'reattach'/'hard-reset': skip injection. 'restart': force-inject even if previously bootstrapped. */
        trigger: z.enum(['initial', 'reattach', 'hard-reset', 'restart']).optional().default('initial'),
        /** Claude CLI only. When set (e.g. 'opusplan'), bootstrap runs `/model <cmd>` before `/plan`. Derived from the default Plan/Execute models by the renderer. */
        claudeModelCommand: z.string().optional(),
        /** Claude CLI only. When set (e.g. 'opus'/'sonnet'), the Advisor mode is enabled: bootstrap runs `/advisor <model>` and the spawn sets CLAUDE_CODE_ENABLE_EXPERIMENTAL_ADVISOR_TOOL=1. */
        advisorModel: z.string().optional()
      })
    )
    .mutation(async ({ input }) => {
      // Resolve cwd from the DB when the renderer hasn't provided one — this removes the
      // race between the renderer's tRPC query and the bootstrap call.
      let resolvedCwd = input.cwd;
      console.log(
        `[buildCliBootstrap] start sub=${input.subChatId} harness=${input.harness} input.cwd=${input.cwd ?? '(omitted)'}`
      );
      if (!resolvedCwd) {
        const db = getDatabase();
        const subChatRow = db.select().from(subChats).where(eq(subChats.id, input.subChatId)).get();
        console.log(
          `[buildCliBootstrap] db-lookup sub=${input.subChatId} subChatRow.chatId=${subChatRow?.chatId ?? '(none)'}`
        );
        if (subChatRow?.chatId) {
          const chatRow = db.select().from(chats).where(eq(chats.id, subChatRow.chatId)).get();
          console.log(
            `[buildCliBootstrap] db-lookup sub=${input.subChatId} chatRow.worktreePath=${chatRow?.worktreePath ?? '(none)'} chatRow.projectId=${chatRow?.projectId ?? '(none)'}`
          );
          if (chatRow) {
            resolvedCwd = chatRow.worktreePath || undefined;
            if (!resolvedCwd && chatRow.projectId) {
              const projectRow = db.select().from(projects).where(eq(projects.id, chatRow.projectId)).get();
              console.log(
                `[buildCliBootstrap] db-lookup sub=${input.subChatId} projectRow.path=${projectRow?.path ?? '(none)'}`
              );
              resolvedCwd = projectRow?.path || undefined;
            }
          }
        }
        // Direct chatId fallback: subChat row missing but workspace chat still exists.
        // Happens when the dockview layout (localStorage) outlives the subChats table after a DB reset.
        if (!resolvedCwd && input.chatId) {
          const chatRow = db.select().from(chats).where(eq(chats.id, input.chatId)).get();
          console.log(
            `[buildCliBootstrap] chatId-fallback sub=${input.subChatId} chatId=${input.chatId} worktreePath=${chatRow?.worktreePath ?? '(none)'}`
          );
          if (chatRow) {
            resolvedCwd = chatRow.worktreePath || undefined;
            if (!resolvedCwd && chatRow.projectId) {
              const projectRow = db.select().from(projects).where(eq(projects.id, chatRow.projectId)).get();
              resolvedCwd = projectRow?.path || undefined;
            }
          }
        }
        if (resolvedCwd) {
          console.log(`[buildCliBootstrap] resolved cwd from DB sub=${input.subChatId} cwd=${resolvedCwd}`);
        } else {
          console.log(`[buildCliBootstrap] cwd-unresolved sub=${input.subChatId} falling back to CLI default`);
        }
      }
      // CLI native resume: if we have a stored session id AND any persisted
      // messages AND the underlying JSONL still exists on disk, ask the CLI
      // to resume that session via --resume (claude) / resume <id> (codex
      // subcommand). Falls back silently to fresh spawn when any condition is
      // unmet. ("if no message exists, keeps functionality as now")
      //
      // When NOT resuming and harness is claude-cli, we ALSO pre-allocate a
      // UUID for this subChat and persist it as cliSessionId. The bootstrap
      // then passes `--session-id <uuid>` to claude so the JSONL transcript
      // lands at the exactly predictable path
      // `~/.claude/projects/<encoded-cwd>/<uuid>.jsonl`. This is the load-
      // bearing guarantee that two claude-cli sub-chats in the same worktree
      // cannot inherit each other's session — without it, the locator falls
      // back to an mtime scan that latches onto another sub-chat's actively-
      // streaming transcript (see CLAUDE.md § Per-subChat isolation invariant).
      let resumeSessionId: string | undefined;
      let claimedSessionId: string | undefined;
      {
        const db = getDatabase();
        const row = db
          .select({
            cliSessionId: subChats.cliSessionId,
            cliSessionFile: subChats.cliSessionFile,
            messageCount: subChats.messageCount
          })
          .from(subChats)
          .where(eq(subChats.id, input.subChatId))
          .get();
        if (row?.cliSessionId && (row.messageCount ?? 0) > 0) {
          // E4 mitigation: skip resume if the session file is gone — avoids a
          // rejection loop where the CLI exits fast on bad --resume and the
          // user retries forever.
          const fileOk = !row.cliSessionFile || existsSync(row.cliSessionFile);
          if (fileOk) {
            resumeSessionId = row.cliSessionId;
            console.log(
              `[buildCliBootstrap] resume-injected sub=${input.subChatId} sessionId=${resumeSessionId} messages=${row.messageCount}`
            );
          } else {
            console.warn(
              `[buildCliBootstrap] resume-skipped reason=session-file-missing sub=${input.subChatId} file=${row.cliSessionFile}`
            );
            // Clear stale references so the next spawn doesn't retry.
            db.update(subChats)
              .set({ cliSessionId: null, cliSessionFile: null, cliSessionDetectedAt: null })
              .where(eq(subChats.id, input.subChatId))
              .run();
          }
        }
        if (!resumeSessionId && input.harness === 'claude-cli') {
          // On `restart` we ALWAYS allocate a fresh UUID, even if cliSessionId
          // is set. Re-passing `--session-id <old-uuid>` when the JSONL still
          // exists on disk leaves claude's behavior undefined (the flag sets
          // the id but doesn't trigger resume; what claude does when the file
          // already exists is unspecified). A fresh UUID guarantees a clean
          // start. Clearing cliSessionFile + cliSessionDetectedAt keeps the
          // row consistent — the locator will populate them after the new
          // spawn writes its first record.
          const reuseExisting = row?.cliSessionId && input.trigger !== 'restart';
          if (reuseExisting) {
            // Pre-existing id but messageCount=0 (e.g. the user closed the
            // pane before sending a first message). Re-use it so a --session-id
            // re-spawn lands on the same JSONL the next ingest will discover.
            claimedSessionId = row.cliSessionId ?? undefined;
            console.log(`[buildCliBootstrap] claim-reused sub=${input.subChatId} sessionId=${claimedSessionId}`);
          } else {
            claimedSessionId = randomUUID();
            db.update(subChats)
              .set({ cliSessionId: claimedSessionId, cliSessionFile: null, cliSessionDetectedAt: null })
              .where(eq(subChats.id, input.subChatId))
              .run();
            console.log(
              `[buildCliBootstrap] claim-allocated sub=${input.subChatId} sessionId=${claimedSessionId} trigger=${input.trigger}`
            );
          }
        }
      }
      const { buildBootstrap } = await import('../../cli-harness');
      // Advisor mode (claude-cli only): setting the env var on every spawn —
      // not just when chunks are injected — means the advisor tool stays active
      // across reattach/restart even though `/advisor` is only re-sent with the
      // initial prompt.
      const advisorEnabled = input.harness === 'claude-cli' && input.advisorModel != null;
      const result = await buildBootstrap(
        input.harness,
        input.subChatId,
        resolvedCwd,
        resumeSessionId,
        claimedSessionId,
        advisorEnabled
      );

      // Inject the initial user message as initialInputChunks so each write
      // reaches the CLI TUI as an independent PTY read (prevents the TUI from
      // treating \r characters mid-chunk as newlines instead of submits).
      //
      // Chunk layout for claude-cli / plan mode (three writes):
      //   [0] "/plan\r"            → submits the slash command, switches mode
      //   [1] bracketed-paste body → text lands in the TUI input buffer
      //   [2] "\r"                 → standalone Enter submits the message
      //
      // For other modes or harnesses: two writes (body + "\r").
      const isInitial = input.trigger === 'initial';
      const isRestart = input.trigger === 'restart';
      console.log(
        `[buildCliBootstrap] trigger=${input.trigger} sub=${input.subChatId} inject=${isInitial || isRestart}`
      );
      if (result && !('kind' in result) && (isInitial || isRestart)) {
        const db = getDatabase();
        const subChatRow = db
          .select({
            mode: subChats.mode,
            openspecChangeId: subChats.openspecChangeId,
            bootstrappedAt: subChats.bootstrappedAt
          })
          .from(subChats)
          .where(eq(subChats.id, input.subChatId))
          .get();

        // Defense-in-depth: skip injection on repeat 'initial' if already bootstrapped.
        if (isInitial && subChatRow?.bootstrappedAt != null) {
          console.log(`[buildCliBootstrap] skip-injection reason=already-bootstrapped sub=${input.subChatId}`);
        } else {
          // For 'initial': also check plan/review/tasks guard (skip if work has already progressed).
          // For 'restart': bypass plan/review/tasks guard — user explicitly wants a fresh start.
          let skipDueToProgress = false;
          if (isInitial) {
            const [planExists, reviewExists, tasksData] = await Promise.all([
              hasPlan(input.subChatId),
              hasReview(input.subChatId),
              readTasks(input.subChatId)
            ]);
            const tasksExist = tasksData !== null;
            if (planExists || reviewExists || tasksExist) {
              console.log(
                `[buildCliBootstrap] skip-injection reason=already-progressed sub=${input.subChatId} plan=${planExists} review=${reviewExists} tasks=${tasksExist}`
              );
              skipDueToProgress = true;
            }
          }

          if (!skipDueToProgress) {
            // OpenSpec-bound sub-chats: the first stored user message is `/opsx:propose <id> …`,
            // which is stateful (the change directory under openspec/changes/<id> is the source
            // of truth). Re-injecting it on restart would re-run propose and clobber the user's
            // in-progress work. The renderer's pendingOpenSpecMessageAtom path dispatches it
            // exactly once at create time; restart relies on the CLI reading the change folder.
            if (subChatRow?.openspecChangeId) {
              console.log(
                `[buildCliBootstrap] skip-injection reason=openspec-bound sub=${input.subChatId} change=${subChatRow.openspecChangeId}`
              );
              return result;
            }
            const firstMsg = db
              .select({ parts: messages.parts })
              .from(messages)
              .where(and(eq(messages.subChatId, input.subChatId), eq(messages.role, 'user')))
              .orderBy(asc(messages.idx))
              .limit(1)
              .get();
            if (firstMsg) {
              let parts: FirstMessagePart[] = [];
              try {
                parts = JSON.parse(firstMsg.parts) as FirstMessagePart[];
              } catch {
                // ignore parse errors — no initialInputChunks injected
              }
              const text = parts.find((p) => p.type === 'text')?.text?.trim();
              // Attachments (images written to the session pasted dir, dropped files
              // by path) so the CLI can read them — see collectAttachmentPaths.
              const attachmentPaths = await collectAttachmentPaths(parts, input.subChatId, resolvedCwd);
              if (text || attachmentPaths.length > 0) {
                const isPlanMode = subChatRow?.mode === 'plan';
                // Assemble the single bootstrap string: optional plan-mode MCP
                // reminder, the instruction text, then an attachments block listing
                // absolute paths the CLI should read.
                const segments: string[] = [];
                if (isPlanMode) segments.push(cliMcpReminder(input.subChatId));
                if (text) segments.push(text);
                if (attachmentPaths.length > 0) {
                  segments.push(
                    `Attached files (read these as needed):\n${attachmentPaths.map((p) => `- ${p}`).join('\n')}`
                  );
                }
                const body = segments.join('\n\n');
                // Encode body: bracketed-paste when multi-line, plain text otherwise.
                const normalized = body.replace(/\r\n/g, '\n');
                const bodyChunk = normalized.includes('\n') ? `\x1b[200~${normalized}\x1b[201~` : normalized;
                // Assemble the ordered PTY writes (space+CR, /model, /plan,
                // /advisor, body) — see buildCliInitialInputChunks.
                const chunks = buildCliInitialInputChunks({
                  harness: input.harness,
                  isPlanMode,
                  bodyChunk,
                  claudeModelCommand: input.claudeModelCommand,
                  advisorModel: input.advisorModel
                });
                result.initialInputChunks = chunks;
                result.mcpReminderInjected = isPlanMode;
                if (isRestart) {
                  // Restart re-injects every time (no bootstrappedAt guard, no stamp):
                  // the user explicitly asked to relaunch and re-send the first prompt.
                  // The main-side write fires after the banner goes quiet (idleDetection
                  // silenceMs gate) and triggers onTurnStart, so it lands at the prompt.
                  console.log(
                    `[buildCliBootstrap] force-inject reason=user-restart sub=${input.subChatId} mode=${subChatRow?.mode ?? 'unknown'} chunks=${chunks.length} harness=${input.harness} reminder=${isPlanMode} attachments=${attachmentPaths.length}`
                  );
                } else {
                  console.log(
                    `[buildCliBootstrap] initialInputChunks injected sub=${input.subChatId} mode=${subChatRow?.mode ?? 'unknown'} chunks=${chunks.length} harness=${input.harness} reminder=${isPlanMode} attachments=${attachmentPaths.length}`
                  );
                  // Stamp bootstrappedAt on first successful injection.
                  db.update(subChats).set({ bootstrappedAt: new Date() }).where(eq(subChats.id, input.subChatId)).run();
                  console.log(`[buildCliBootstrap] mark-bootstrapped sub=${input.subChatId}`);
                }
              }
            }
          }
        }
      }

      return result;
    }),

  /** Query the current OpenSpec state for a workspace. */
  openspecState: publicProcedure
    .input(
      z.object({
        chatId: z.string(),
        tools: z.array(z.enum(['claude', 'codex'])).default(['claude', 'codex'])
      })
    )
    .query(async ({ input }) => {
      const db = getDatabase();
      const chat = db.select().from(chats).where(eq(chats.id, input.chatId)).get();
      if (!chat) throw new Error('Workspace not found');

      const project = db.select().from(projects).where(eq(projects.id, chat.projectId)).get();
      if (!project) throw new Error('Project not found for workspace');

      const targetRoot = chat.worktreePath || project.path;

      const { detectOpenspecState } = await import('../../../lib/openspec/init-detection');
      const result = await detectOpenspecState(targetRoot, input.tools);

      const persistedTools = chat.openspecTools ? (JSON.parse(chat.openspecTools) as ('claude' | 'codex')[]) : null;

      return { ...result, targetRoot, persistedTools };
    }),

  // ── Single-writer ownership ────────────────────────────────────────────────

  claimOwnership: publicProcedure
    .input(z.object({ subChatId: z.string(), paneId: z.string(), windowId: z.number().int() }))
    .mutation(({ input }) => {
      return claimOwnership(input);
    }),

  releaseOwnership: publicProcedure
    .input(z.object({ subChatId: z.string(), paneId: z.string(), windowId: z.number().int() }))
    .mutation(({ input }) => {
      releaseOwnership(input.subChatId, input.windowId, input.paneId);
    }),

  takeOverOwnership: publicProcedure
    .input(z.object({ subChatId: z.string(), paneId: z.string(), windowId: z.number().int() }))
    .mutation(({ input }) => {
      takeOverOwnership(input);
    }),

  getOwnership: publicProcedure.input(z.object({ subChatId: z.string() })).query(({ input }) => {
    return getOwner(input.subChatId);
  }),

  ownership: publicProcedure.input(z.string().min(1)).subscription(({ input: subChatId }) => {
    return observable<{ subChatId: string; owner: { windowId: number; paneId: string } | null }>((emit) => {
      const unsubscribe = addOwnershipListener((event) => {
        if (event.subChatId === subChatId) {
          emit.next({ subChatId, owner: event.owner });
        }
      });
      return unsubscribe;
    });
  }),

  getCurrentTasks: publicProcedure.input(z.object({ subChatId: z.string() })).query(async ({ input }) => {
    const data = await readTasks(input.subChatId);
    if (!data) return { exists: false as const };
    return { exists: true as const, tasks: data.tasks, meta: data.meta };
  }),

  getMcpFileChanges: publicProcedure.input(z.object({ subChatId: z.string() })).query(async ({ input }) => {
    const data = await readFileChanges(input.subChatId);
    if (!data) return { exists: false as const };
    return { exists: true as const, entries: data.entries };
  }),

  /**
   * Merged event stream: fires whenever write_plan, write_tasks, update_task_status,
   * write_review, or notify_files_changed MCP tools write an artifact for this sub-chat.
   * Use this in the sidebar to invalidate all widgets in one place rather than
   * subscribing to each artifact type separately.
   */
  artifactWritten: publicProcedure.input(z.string().min(1)).subscription(({ input: subChatId }) => {
    return observable<{
      subChatId: string;
      kind: 'plan' | 'tasks' | 'review' | 'files-changed';
      filePath?: string;
      renamed?: { subChatRenamed?: string; parentChatRenamed?: string };
    }>((emit) => {
      const unsubPlan = onPlanWritten((event) => {
        if (event.subChatId === subChatId) {
          emit.next({
            subChatId,
            kind: 'plan',
            filePath: event.filePath,
            ...(event.renamed ? { renamed: event.renamed } : {})
          });
        }
      });
      const unsubTasks = onTasksWritten((event) => {
        if (event.subChatId === subChatId) emit.next({ subChatId, kind: 'tasks', filePath: event.filePath });
      });
      const unsubReview = onReviewWritten((event) => {
        if (event.subChatId === subChatId) emit.next({ subChatId, kind: 'review' });
      });
      const unsubFiles = onFileChangesNotified((event) => {
        if (event.subChatId === subChatId) emit.next({ subChatId, kind: 'files-changed' });
      });
      return () => {
        unsubPlan();
        unsubTasks();
        unsubReview();
        unsubFiles();
      };
    });
  }),

  /**
   * Same as {@link artifactWritten} but scoped to a parent `chatId`. Emits
   * events for ANY sub-chat that belongs to this chat, with the originating
   * `subChatId` in the payload. Solves the cold-mount race where the renderer
   * has not yet written `activeSubChatId` and would otherwise subscribe with
   * the wrong key — making every artifact event silently drop until the user
   * clicks a tab. The sidebar uses this as its primary stream and keys atoms
   * by `event.subChatId`.
   */
  artifactWrittenForChat: publicProcedure.input(z.string().min(1)).subscription(({ input: chatId }) => {
    return observable<{
      subChatId: string;
      kind: 'plan' | 'tasks' | 'review' | 'files-changed';
      filePath?: string;
      renamed?: { subChatRenamed?: string; parentChatRenamed?: string };
    }>((emit) => {
      const db = getDatabase();
      const belongsToChat = (subChatId: string): boolean => {
        try {
          const row = db.select({ chatId: subChats.chatId }).from(subChats).where(eq(subChats.id, subChatId)).get() as
            { chatId: string } | undefined;
          return row?.chatId === chatId;
        } catch {
          return false;
        }
      };
      const unsubPlan = onPlanWritten((event) => {
        if (belongsToChat(event.subChatId)) {
          emit.next({
            subChatId: event.subChatId,
            kind: 'plan',
            filePath: event.filePath,
            ...(event.renamed ? { renamed: event.renamed } : {})
          });
        }
      });
      const unsubTasks = onTasksWritten((event) => {
        if (belongsToChat(event.subChatId)) {
          emit.next({ subChatId: event.subChatId, kind: 'tasks', filePath: event.filePath });
        }
      });
      const unsubReview = onReviewWritten((event) => {
        if (belongsToChat(event.subChatId)) {
          emit.next({ subChatId: event.subChatId, kind: 'review' });
        }
      });
      const unsubFiles = onFileChangesNotified((event) => {
        if (belongsToChat(event.subChatId)) {
          emit.next({ subChatId: event.subChatId, kind: 'files-changed' });
        }
      });
      return () => {
        unsubPlan();
        unsubTasks();
        unsubReview();
        unsubFiles();
      };
    });
  }),

  /**
   * Subscription: fires when an MCP request_user_input tool call arrives for this sub-chat.
   * The renderer subscribes, inserts into pendingUserQuestionsAtom, and renders AgentUserQuestion.
   */
  cliUserQuestion: publicProcedure.input(z.string().min(1)).subscription(({ input: subChatId }) => {
    return observable<{ requestId: string; subChatId: string; questions: CliUserQuestionEntry[] }>((emit) => {
      const unsub = onCliUserQuestion((event) => {
        if (event.subChatId === subChatId) {
          emit.next(event);
        }
      });
      return unsub;
    });
  }),

  /**
   * Subscription: fires when a pending CLI question expires (host backstop fired,
   * or claude-code abandoned the call). The renderer flips the widget to a
   * disabled "Expired" state. Carries requestId so the renderer can ignore a
   * stale expiry for a question that was already superseded.
   */
  cliUserQuestionExpired: publicProcedure.input(z.string().min(1)).subscription(({ input: subChatId }) => {
    return observable<{ requestId: string; subChatId: string }>((emit) => {
      const unsub = onCliUserQuestionExpired((event) => {
        if (event.subChatId === subChatId) {
          emit.next(event);
        }
      });
      return unsub;
    });
  }),

  /**
   * Subscription: fires when a pending CLI question is cleared (teardown /
   * supersede). The renderer removes the widget outright.
   */
  cliUserQuestionCleared: publicProcedure.input(z.string().min(1)).subscription(({ input: subChatId }) => {
    return observable<{ requestId: string; subChatId: string }>((emit) => {
      const unsub = onCliUserQuestionCleared((event) => {
        if (event.subChatId === subChatId) {
          emit.next(event);
        }
      });
      return unsub;
    });
  }),

  /**
   * Query: the current outstanding CLI question for a sub-chat, or null. Used to
   * rehydrate the widget when a panel remounts after the one-shot cliUserQuestion
   * event already fired (close→reopen, renderer cold start).
   */
  getPendingCliQuestion: publicProcedure.input(z.string().min(1)).query(({ input: subChatId }) => {
    return getPendingForSubChat(subChatId);
  }),

  /**
   * Mutation: called by the renderer when the user answers or skips a CLI user-input request.
   * Resolves the awaiting MCP tool call so the CLI process unblocks.
   */
  resolveCliUserQuestion: publicProcedure
    .input(
      z.object({
        requestId: z.string().min(1),
        answers: z.record(z.string()).optional(),
        skip: z.boolean().optional()
      })
    )
    .mutation(({ input }) => {
      const entry = pendingCliQuestions.get(input.requestId);
      if (!entry) {
        console.log(`[chats.resolveCliUserQuestion] already-resolved requestId=${input.requestId}`);
        return { ok: false as const, reason: 'already-resolved' as const };
      }
      entry.resolve(input.skip ? null : (input.answers ?? null));
      console.log(`[chats.resolveCliUserQuestion] resolved requestId=${input.requestId} skip=${Boolean(input.skip)}`);
      return { ok: true as const };
    })
});
