// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';

const sonner = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock('sonner', () => ({ toast: sonner }));

import { SETUP_LOG_TAIL_CHARS, showWorktreeSetupFailure, tailSetupLog } from './worktree-setup-failure-toast';

type ToastOptions = {
  description?: ReactNode;
  duration?: number;
  action: { label: string; onClick: () => void };
  cancel: { label: string; onClick: () => void };
};

function lastToast(): { title: string; options: ToastOptions } {
  const [title, options] = sonner.error.mock.calls.at(-1)!;
  return { title, options };
}

describe('tailSetupLog [worktree-setup/toast]', () => {
  it('returns short logs unchanged and keeps newlines', () => {
    expect(tailSetupLog('line one\r\nline two')).toBe('line one\nline two');
  });

  it('keeps the END of a long log (where the error is) cut at a line boundary', () => {
    const log = Array.from({ length: 2000 }, (_, i) => `line ${i}`).join('\n');
    const out = tailSetupLog(log, 200);
    expect(out).toContain('earlier characters omitted');
    expect(out.endsWith('line 1999')).toBe(true);
    expect(out).not.toContain('line 0\n');
    // no half line right after the omission notice
    expect(out.split('\n')[1]).toMatch(/^line \d+$/);
  });
});

describe('showWorktreeSetupFailure [worktree-setup/toast]', () => {
  beforeEach(() => {
    sonner.error.mockReset();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('titles the toast by failure kind and stays until dismissed', () => {
    showWorktreeSetupFailure({ kind: 'setup-failed', message: 'boom', projectId: 'p1' }, vi.fn());
    const { title, options } = lastToast();
    expect(title).toBe('Worktree setup failed');
    expect(options.duration).toBe(Infinity);

    showWorktreeSetupFailure({ kind: 'create-failed', message: 'boom', projectId: 'p1' }, vi.fn());
    expect(lastToast().title).toBe('Worktree creation failed');
  });

  it('renders the log in a focusable, scrollable log region that preserves newlines and shows the tail', () => {
    const huge = `${'x'.repeat(SETUP_LOG_TAIL_CHARS * 3)}\ngyp ERR! build error\nnot ok error: install script exited with 1`;
    showWorktreeSetupFailure({ kind: 'setup-failed', message: huge, projectId: 'p1' }, vi.fn());

    render(<>{lastToast().options.description}</>);

    const log = screen.getByRole('log', { name: 'Setup output' });
    expect(log.textContent).toContain('gyp ERR! build error\nnot ok error: install script exited with 1');
    expect(log.textContent!.length).toBeLessThan(SETUP_LOG_TAIL_CHARS + 200);
    expect(log.tabIndex).toBe(0);
  });

  it('"Copy log" copies the FULL untrimmed output', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const huge = `${'y'.repeat(SETUP_LOG_TAIL_CHARS * 2)}\nthe-end`;

    showWorktreeSetupFailure({ kind: 'setup-failed', message: huge, projectId: 'p1' }, vi.fn());
    const { cancel } = lastToast().options;
    expect(cancel.label).toBe('Copy log');
    cancel.onClick();

    expect(writeText).toHaveBeenCalledWith(huge);
  });

  it('"Open settings" invokes the provided handler', () => {
    const onOpenSettings = vi.fn();
    showWorktreeSetupFailure({ kind: 'setup-failed', message: 'x', projectId: 'p1' }, onOpenSettings);
    const { action } = lastToast().options;
    expect(action.label).toBe('Open settings');
    action.onClick();
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it('omits the description when the message is empty', () => {
    showWorktreeSetupFailure({ kind: 'setup-failed', message: '   ', projectId: 'p1' }, vi.fn());
    expect(lastToast().options.description).toBeUndefined();
    fireEvent.click(document.body);
  });
});
