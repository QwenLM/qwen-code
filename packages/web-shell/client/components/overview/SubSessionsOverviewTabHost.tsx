/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type ComponentProps,
  type MutableRefObject,
  type UIEvent,
} from 'react';
import { GitForkIcon } from 'lucide-react';
import {
  useConnection,
  useDaemonSessionOwnerGuard,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { SessionOverviewPanel } from '../LazyPages';
import { PageBoundary } from '../PageBoundary';
import {
  isSubSessionsOverviewTabValid,
  type SubSessionsOverviewPanelTabData,
} from './sub-sessions-overview-tab';
import type { ArtifactPanelTab } from '../artifacts/ArtifactPanel';
import styles from './SubSessionsOverviewTabHost.module.css';

export type { SubSessionsOverviewPanelTabData } from './sub-sessions-overview-tab';

type OverviewPanelProps = ComponentProps<typeof SessionOverviewPanel>;

export interface SubSessionsOverviewTabContext {
  tasks: NonNullable<OverviewPanelProps['parentScope']>['tasks'];
  refresh: NonNullable<OverviewPanelProps['parentScope']>['refresh'];
  workspaceCwd?: OverviewPanelProps['workspaceCwd'];
  catalogSummaries?: OverviewPanelProps['catalogSummaries'];
  managedMode?: boolean;
  onOpenSession: OverviewPanelProps['onOpenSession'];
  onOpenSessionInPanel?: OverviewPanelProps['onOpenSessionInPanel'];
  focusRequestRef?: MutableRefObject<SubSessionsOverviewPanelTabData | null>;
}

export function SubSessionsOverviewTabIcon({
  className,
}: {
  className?: string;
}) {
  return <GitForkIcon className={className} strokeWidth={1.6} />;
}

/**
 * `App.tsx` rebuilds the context object (and its inline `refresh` closure) on
 * every render, including each streamed token. Normalize it to a stable object
 * so a mounted-but-hidden overview host skips those re-renders while still
 * calling the freshest `refresh`.
 */
function useStableOverviewContext(
  context: SubSessionsOverviewTabContext | undefined,
): SubSessionsOverviewTabContext | undefined {
  const refreshRef = useRef(context?.refresh);
  refreshRef.current = context?.refresh;
  const stableRefresh = useCallback(() => {
    refreshRef.current?.();
  }, []);
  const hasContext = Boolean(context);
  const tasks = context?.tasks;
  const workspaceCwd = context?.workspaceCwd;
  const catalogSummaries = context?.catalogSummaries;
  const managedMode = context?.managedMode;
  const onOpenSession = context?.onOpenSession;
  const onOpenSessionInPanel = context?.onOpenSessionInPanel;
  const focusRequestRef = context?.focusRequestRef;
  return useMemo(
    () =>
      hasContext && tasks && onOpenSession
        ? {
            tasks,
            refresh: stableRefresh,
            workspaceCwd,
            catalogSummaries,
            managedMode,
            onOpenSession,
            onOpenSessionInPanel,
            focusRequestRef,
          }
        : undefined,
    [
      catalogSummaries,
      focusRequestRef,
      hasContext,
      managedMode,
      onOpenSession,
      onOpenSessionInPanel,
      stableRefresh,
      tasks,
      workspaceCwd,
    ],
  );
}

function SubSessionsOverviewTabHostImpl({
  tab,
  active,
  context,
  onCloseTab,
}: {
  tab: SubSessionsOverviewPanelTabData;
  active: boolean;
  context: SubSessionsOverviewTabContext;
  onCloseTab: (tabId: string) => void;
}) {
  const { sessionId, workspaceCwd } = useConnection();
  const guard = useDaemonSessionOwnerGuard();
  const hostRef = useRef<HTMLDivElement>(null);
  const openRequestRef = useRef(0);
  const savedScrollTopRef = useRef(0);
  const pendingTabFocusRef = useRef(false);

  // Leaving the overview must invalidate pending lookups even if we return
  // to the same mounted tab before the remote daemon replies.
  useLayoutEffect(() => {
    return () => {
      openRequestRef.current += 1;
    };
  }, [active]);

  // Re-apply scrollTop after leaving `hidden` (`display: none`), which resets
  // scroll offsets on descendant overflow containers in browsers.
  useLayoutEffect(() => {
    if (!active) return;
    const scrollEl = hostRef.current?.querySelector<HTMLElement>(
      '[data-web-shell-parent-overview-scroll]',
    );
    if (scrollEl && savedScrollTopRef.current > 0) {
      scrollEl.scrollTop = savedScrollTopRef.current;
    }
  }, [active]);

  // Opening a child hides this host, so the focused row would drop focus to
  // `document.body`. Hand the keyboard user to the newly selected tab instead.
  useLayoutEffect(() => {
    if (active || !pendingTabFocusRef.current) return;
    pendingTabFocusRef.current = false;
    hostRef.current
      ?.closest('aside')
      ?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
      ?.focus({ preventScroll: true });
  }, [active]);

  // Each explicit open upserts a fresh tab object. Consume its request in
  // the App-owned ref so a dock-to-drawer remount cannot replay it.
  const { focusRequestRef } = context;
  useEffect(() => {
    const host = hostRef.current;
    if (!active || !host) return;
    const root = host.getRootNode() as Document | ShadowRoot;
    if (focusRequestRef?.current === tab) {
      focusRequestRef.current = null;
    } else if (root.activeElement !== host) {
      return;
    }
    const coarsePointer =
      typeof window !== 'undefined' &&
      Boolean(window.matchMedia?.('(pointer: coarse)')?.matches);
    if (coarsePointer) {
      host.focus({ preventScroll: true });
      return;
    }
    const focusSearch = (): boolean => {
      const search = host.querySelector<HTMLInputElement>(
        'input[type="search"]',
      );
      if (!search) return false;
      search.focus({ preventScroll: true });
      return true;
    };
    if (focusSearch()) return;
    host.focus({ preventScroll: true });
    if (typeof MutationObserver === 'undefined') return;
    const observer = new MutationObserver(() => {
      if (root.activeElement !== host) {
        observer.disconnect();
        return;
      }
      if (focusSearch()) {
        observer.disconnect();
      }
    });
    observer.observe(host, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [active, focusRequestRef, tab]);

  const valid = isSubSessionsOverviewTabValid(tab, {
    managedMode: Boolean(context.managedMode),
    sessionId,
    workspaceCwd,
    lockedWorkspaceCwd: context.workspaceCwd,
  });
  if (!valid) return null;

  const handleScrollCapture = (event: UIEvent<HTMLDivElement>) => {
    const target = event.target;
    if (
      target instanceof HTMLElement &&
      target.hasAttribute('data-web-shell-parent-overview-scroll')
    ) {
      savedScrollTopRef.current = target.scrollTop;
    }
  };

  return (
    <div
      ref={hostRef}
      tabIndex={-1}
      className={styles.host}
      data-testid="parent-sub-session-overview-tab"
      onScrollCapture={handleScrollCapture}
    >
      <PageBoundary onBack={() => onCloseTab(tab.id)}>
        <SessionOverviewPanel
          parentScope={{
            sessionId: tab.sessionId,
            workspaceCwd: tab.workspaceCwd,
            tasks: context.tasks,
            refresh: context.refresh,
          }}
          workspaceCwd={context.workspaceCwd}
          catalogSummaries={context.catalogSummaries}
          includeOtherWorkspaces={!context.workspaceCwd}
          manageLiveState={false}
          pollingPaused={!active}
          onOpenSession={context.onOpenSession}
          onOpenSessionInPanel={
            context.onOpenSessionInPanel &&
            ((target) => {
              const owner = guard.capture();
              const request = ++openRequestRef.current;
              context.onOpenSessionInPanel?.(target, {
                isCurrent: () =>
                  request === openRequestRef.current && owner.isCurrent(),
                onOpened: () => {
                  pendingTabFocusRef.current = true;
                },
              });
            })
          }
        />
      </PageBoundary>
    </div>
  );
}

const MemoizedSubSessionsOverviewTabHost = memo(SubSessionsOverviewTabHostImpl);

export const SubSessionsOverviewTabHost = MemoizedSubSessionsOverviewTabHost;

export function SubSessionsOverviewTabs({
  tabs,
  activeTabId,
  context,
  onCloseTab,
}: {
  tabs: readonly ArtifactPanelTab[];
  activeTabId: string | undefined;
  context?: SubSessionsOverviewTabContext;
  onCloseTab: (tabId: string) => void;
}) {
  const stableContext = useStableOverviewContext(context);
  if (!stableContext) return null;
  return (
    <>
      {tabs
        .filter(
          (tab): tab is SubSessionsOverviewPanelTabData =>
            tab.kind === 'sub_sessions',
        )
        .map((tab) => (
          <div key={tab.id} className="h-full" hidden={tab.id !== activeTabId}>
            <MemoizedSubSessionsOverviewTabHost
              tab={tab}
              active={tab.id === activeTabId}
              context={stableContext}
              onCloseTab={onCloseTab}
            />
          </div>
        ))}
    </>
  );
}
