import { toast } from 'sonner';

/** How much of the install/setup log to show inline; errors are at the END of the log. */
export const SETUP_LOG_TAIL_CHARS = 4000;

/**
 * Keep the tail of a (possibly huge) setup log. Whitespace/newlines are preserved —
 * collapsing them into one line made node-gyp / bun output unreadable. When trimmed,
 * the cut is moved to the next line boundary so we never show a half line.
 */
export function tailSetupLog(message: string, maxChars: number = SETUP_LOG_TAIL_CHARS): string {
  const normalized = message.replace(/\r\n?/g, '\n').trim();
  if (normalized.length <= maxChars) return normalized;
  let tail = normalized.slice(normalized.length - maxChars);
  const firstNewline = tail.indexOf('\n');
  if (firstNewline >= 0 && firstNewline < tail.length - 1) tail = tail.slice(firstNewline + 1);
  const omitted = normalized.length - tail.length;
  return `… ${omitted.toLocaleString()} earlier characters omitted (use “Copy log” for the full output)\n${tail}`;
}

function SetupLog({ text }: { text: string }) {
  return (
    <pre
      role="log"
      aria-label="Setup output"
      tabIndex={0}
      className="mt-1 max-h-48 overflow-y-auto overflow-x-hidden whitespace-pre-wrap break-words rounded bg-muted/50 p-2 font-mono text-[11px] leading-snug text-foreground allow-text-selection">
      {text}
    </pre>
  );
}

export interface WorktreeSetupFailure {
  kind: 'create-failed' | 'setup-failed';
  message: string;
  projectId: string;
}

/**
 * Surface a worktree creation/setup failure. The description is a bounded,
 * scrollable log (not an unbounded paragraph), the toast stays until dismissed
 * (a 10 s auto-dismiss is too short to read or copy an install log), and the
 * full, untrimmed output is available through "Copy log".
 */
export function showWorktreeSetupFailure(failure: WorktreeSetupFailure, onOpenSettings: () => void) {
  const title = failure.kind === 'create-failed' ? 'Worktree creation failed' : 'Worktree setup failed';
  const fullLog = failure.message.replace(/\r\n?/g, '\n').trim();

  console.warn(`[worktree-setup] failure kind=${failure.kind} project=${failure.projectId} logChars=${fullLog.length}`);

  return toast.error(title, {
    description: fullLog ? <SetupLog text={tailSetupLog(fullLog)} /> : undefined,
    duration: Infinity,
    action: { label: 'Open settings', onClick: onOpenSettings },
    cancel: {
      label: 'Copy log',
      onClick: () => {
        void navigator.clipboard
          .writeText(fullLog)
          .catch((err) => console.warn('[worktree-setup] copy log failed:', err instanceof Error ? err.message : err));
      }
    }
  });
}
