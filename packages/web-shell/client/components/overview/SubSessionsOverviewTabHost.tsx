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
  managedMode?: boolean;
  onOpenSession: OverviewPanelProps['onOpenSession'];
  onOpenSessionInPanel?: OverviewPanelProps['onOpenSessionInPanel'];
  focusRequest?: { tabId: string; seq: number };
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
  const managedMode = context?.managedMode;
  const onOpenSession = context?.onOpenSession;
  const onOpenSessionInPanel = context?.onOpenSessionInPanel;
  const focusRequest = context?.focusRequest;
  return useMemo(
    () =>
      hasContext && tasks && onOpenSession
        ? {
            tasks,
            refresh: stableRefresh,
            workspaceCwd,
            managedMode,
            onOpenSession,
            onOpenSessionInPanel,
            focusRequest,
          }
        : undefined,
    [
      focusRequest,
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
  const mountedRef = useRef(true);
  const savedScrollTopRef = useRef(0);
  const lastFocusRequestRef = useRef(0);
  const pendingTabFocusRef = useRef(false);
  const ownerKey = `${tab.sessionId}\0${tab.workspaceCwd}`;
  const ownerRef = useRef<{
    key: string;
    guard: ReturnType<typeof guard.capture>;
  } | null>(null);
  if (!ownerRef.current || ownerRef.current.key !== ownerKey) {
    ownerRef.current = { key: ownerKey, guard: guard.capture() };
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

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

  // Only a request bound to this tab may pull focus; a counter alone would let
  // a remounted host for session A consume a request made in session B.
  const requested =
    context.focusRequest?.tabId === tab.id ? context.focusRequest.seq : 0;
  useEffect(() => {
    if (!active || requested <= 0) return;
    if (lastFocusRequestRef.current === requested) return;
    lastFocusRequestRef.current = requested;
    const host = hostRef.current;
    if (!host) return;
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
      const root = host.getRootNode() as Document | ShadowRoot;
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
  }, [active, requested]);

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
          includeOtherWorkspaces={!context.workspaceCwd}
          manageLiveState={false}
          pollingPaused={!active}
          onOpenSession={context.onOpenSession}
          onOpenSessionInPanel={
            context.onOpenSessionInPanel &&
            ((target) => {
              const owner = ownerRef.current?.guard;
              context.onOpenSessionInPanel?.(target, {
                isCurrent: () =>
                  mountedRef.current && (owner ? owner.isCurrent() : true),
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
