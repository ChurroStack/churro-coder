import { useEffect, useRef } from 'react';
import { useAtomValue } from 'jotai';
import type { IDockviewPanelProps } from 'dockview-react';
import { Button } from '@/components/ui/button';
import { Kbd } from '@/components/ui/kbd';
import { useHarnessSendDispatcher } from '../../agents/hooks/use-harness-send-dispatcher';
import { useSubChatMode } from '../../agents/hooks/use-sub-chat-mode';
import { useWorkflowState } from '../../agents/hooks/use-workflow-state';
import { useAgentSubChatStore } from '../../agents/stores/sub-chat-store';
import { planContentCacheAtomFamily } from '../../details-sidebar/atoms';
import { PlanSection } from '../../details-sidebar/sections/plan-section';
import { FindBar } from '../../find/find-bar';
import { markCurrentFindScope } from '../../find/constants';
import { useDomTextFind } from '../../find/use-dom-text-find';
import { useFindScope } from '../../find/use-find-scope';
import type { PlanPanelEntity } from '../atoms';

/**
 * Full-panel view of a plan. The "Approve" button routes through
 * `useHarnessSendDispatcher` so CLI-harness subChats write the approve
 * instruction to their embedded terminal instead of the builtin agent queue.
 */
export function PlanPanel({ params, api, containerApi }: IDockviewPanelProps<PlanPanelEntity>) {
  // Cmd+F support. Without a registered find scope the global Cmd+F handler
  // (agents-hotkeys-manager) falls back to chat search, whose bar lives in the
  // chat panel — hidden while this tab is active — so the plan was unsearchable.
  // The scope element must be the always-mounted outer div: PlanSection returns
  // early while loading, and useFindScope only wires its listeners once.
  const scopeRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const findScope = useFindScope(scopeRef, true);
  const planCache = useAtomValue(planContentCacheAtomFamily(params.chatId));
  const domFind = useDomTextFind({
    rootRef: contentRef,
    contentKey: `${params.planPath ?? ''}:${planCache?.content ?? ''}`,
    enabled: true
  });

  // Claim the find cursor when this tab becomes active, so Cmd+F doesn't go to
  // another visible scope (terminal / diff) that still holds "current".
  useEffect(() => {
    const claim = () => {
      if (scopeRef.current) markCurrentFindScope(scopeRef.current);
    };
    if (api.isActive) claim();
    const disposable = api.onDidActiveChange((e) => {
      if (e.isActive) claim();
    });
    return () => disposable.dispose();
  }, [api]);

  const activeSubChatId = useAgentSubChatStore((s) => s.activeSubChatId);
  // Reading mode for the active sub-chat tracks the approve-button visibility
  // automatically when the user toggles between plan and agent modes.
  const { mode } = useSubChatMode(activeSubChatId ?? '');
  const { dispatchBuildPlan } = useHarnessSendDispatcher(activeSubChatId ?? '');

  // For CLI harnesses the `mode` column reflects the creation-time choice, not
  // the CLI's live plan/execute toggle — so a session sitting on a freshly
  // written, unapproved plan can be `mode === 'execute'` and would otherwise
  // hide Approve. Fall back to the workflow plan signal: `attention` means a
  // plan exists, has no tasks yet, and isn't approved — exactly when Approve is
  // the meaningful action.
  const workflow = useWorkflowState(params.chatId, activeSubChatId ?? null);
  const planNeedsApproval = workflow?.plan?.status === 'attention';
  const showApprove = mode === 'plan' || planNeedsApproval;

  const handleApprove = () => {
    const id = useAgentSubChatStore.getState().activeSubChatId;
    if (!id) return;
    dispatchBuildPlan();
    // After approving, navigate back to the chat for this sub-chat (so the
    // user sees the agent start working) and close this plan panel — there
    // is nothing more to review.
    const chatPanel = containerApi.getPanel(`chat:${id}`);
    if (chatPanel) chatPanel.api.setActive();
    api.close();
  };

  return (
    <div ref={scopeRef} className="relative flex flex-col h-full w-full overflow-hidden border-t border-border">
      {showApprove && (
        <div className="flex items-center justify-end gap-2 px-3 h-9 border-b border-border bg-muted/30 flex-shrink-0">
          <Button
            size="sm"
            onClick={handleApprove}
            className="h-6 px-3 text-xs font-medium rounded transition-transform duration-150 active:scale-[0.97]">
            Approve
            <Kbd className="ml-1 text-primary-foreground/70">⌘↵</Kbd>
          </Button>
        </div>
      )}
      <FindBar
        isOpen={findScope.isOpen}
        query={domFind.query}
        current={domFind.current}
        total={domFind.total}
        selectionVersion={findScope.selectionVersion}
        searchCompleted={domFind.searchCompleted}
        onQueryChange={domFind.setQuery}
        onClose={() => {
          findScope.setIsOpen(false);
          domFind.close();
        }}
        onNext={domFind.next}
        onPrev={domFind.prev}
      />
      <div ref={contentRef} className="flex-1 min-h-0 overflow-hidden">
        <PlanSection chatId={params.chatId} planPath={params.planPath} isExpanded />
      </div>
    </div>
  );
}
