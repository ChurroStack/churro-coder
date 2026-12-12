// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import type { IDockviewPanelProps } from 'dockview-react';

vi.mock('../../agents/hooks/use-harness-send-dispatcher', () => ({
  useHarnessSendDispatcher: () => ({ dispatchBuildPlan: vi.fn() })
}));
vi.mock('../../agents/hooks/use-sub-chat-mode', () => ({ useSubChatMode: () => ({ mode: 'agent' }) }));
vi.mock('../../agents/hooks/use-workflow-state', () => ({ useWorkflowState: () => null }));
vi.mock('../../agents/stores/sub-chat-store', () => ({
  useAgentSubChatStore: Object.assign(
    (selector: (s: { activeSubChatId: string | null }) => unknown) => selector({ activeSubChatId: 'sub-1' }),
    {
      getState: () => ({ activeSubChatId: 'sub-1' })
    }
  )
}));
// The real PlanSection pulls in tRPC + the markdown renderer; the find wiring only
// needs rendered text under the panel's content wrapper.
vi.mock('../../details-sidebar/sections/plan-section', () => ({
  PlanSection: () => <p>alpha beta alpha</p>
}));

import { FIND_TRIGGER_EVENT, getCurrentFindScope, markCurrentFindScope } from '../../find/constants';
import { PlanPanel } from './plan-panel';

function renderPlanPanel() {
  const activeListeners: Array<(e: { isActive: boolean }) => void> = [];
  const api = {
    isActive: true,
    close: vi.fn(),
    onDidActiveChange: (cb: (e: { isActive: boolean }) => void) => {
      activeListeners.push(cb);
      return { dispose: vi.fn() };
    }
  };
  const props = {
    params: { chatId: 'chat-1', planPath: '/tmp/plan.md' },
    api,
    containerApi: { getPanel: vi.fn() }
  } as unknown as IDockviewPanelProps<{ chatId: string; planPath: string }>;

  const view = render(
    <Provider store={createStore()}>
      <PlanPanel {...props} />
    </Provider>
  );
  return { ...view, api, activeListeners };
}

// The plan text is the accessible handle for "inside the plan panel". The find-trigger event
// bubbles from it up to the panel's registered scope, exactly like Cmd+F dispatched from the
// focused element (agents-hotkeys-manager → dispatchFindToScope).
const planText = () => screen.getByText('alpha beta alpha');

describe('Plan panel find [plan-search/cmd-f]', () => {
  beforeAll(() => {
    // jsdom does not implement scrollIntoView (called when a match is highlighted).
    Element.prototype.scrollIntoView = vi.fn();
  });
  afterEach(() => cleanup());

  it('registers as the current find scope so Cmd+F reaches the plan, not chat search', () => {
    renderPlanPanel();
    expect(getCurrentFindScope()?.contains(planText())).toBe(true);
  });

  it('opens a find bar when the find trigger reaches the plan, and reports match counts', async () => {
    renderPlanPanel();
    expect(screen.queryByRole('textbox')).toBeNull();

    act(() => {
      planText().dispatchEvent(new CustomEvent(FIND_TRIGGER_EVENT, { bubbles: true }));
    });

    const input = await screen.findByRole('textbox');
    fireEvent.change(input, { target: { value: 'alpha' } });

    expect(await screen.findByText('1 of 2', undefined, { timeout: 2000 })).toBeTruthy();
  });

  it('claims the find cursor when its tab becomes the active dock tab', () => {
    const { activeListeners } = renderPlanPanel();
    // Another surface (e.g. a terminal) took the cursor away.
    const other = document.createElement('div');
    other.setAttribute('data-find-scope-current', 'true');
    document.body.appendChild(other);
    markCurrentFindScope(other);
    expect(getCurrentFindScope()?.contains(planText())).toBe(false);

    act(() => {
      activeListeners.forEach((cb) => cb({ isActive: true }));
    });

    expect(getCurrentFindScope()?.contains(planText())).toBe(true);
    other.remove();
  });
});
