/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useEffect,
  useLayoutEffect,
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
  focusRequest?: number;
}

export function SubSessionsOverviewTabIcon({
  className,
}: {
  className?: string;
}) {
  return <GitForkIcon className={className} strokeWidth={1.6} />;
}

export function SubSessionsOverviewTabHost({
  tab,
  active,
  context,
  onClose,
}: {
  tab: SubSessionsOverviewPanelTabData;
  active: boolean;
  context: SubSessionsOverviewTabContext;
  onClose: () => void;
}) {
  const { sessionId, workspaceCwd } = useConnection();
  const guard = useDaemonSessionOwnerGuard();
  const hostRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);
  const savedScrollTopRef = useRef(0);
  const lastFocusRequestRef = useRef(0);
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

  const focusRequest = context.focusRequest ?? 0;
  useEffect(() => {
    if (!active || focusRequest <= 0) return;
    if (lastFocusRequestRef.current === focusRequest) return;
    lastFocusRequestRef.current = focusRequest;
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
  }, [active, focusRequest]);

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
      <PageBoundary onBack={onClose}>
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
          onOpenSession={context.onOpenSession}
          onOpenSessionInPanel={
            context.onOpenSessionInPanel &&
            ((target) => {
              const owner = ownerRef.current?.guard;
              context.onOpenSessionInPanel?.(target, {
                isCurrent: () =>
                  mountedRef.current && (owner ? owner.isCurrent() : true),
              });
            })
          }
        />
      </PageBoundary>
    </div>
  );
}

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
  if (!context) return null;
  return (
    <>
      {tabs
        .filter(
          (tab): tab is SubSessionsOverviewPanelTabData =>
            tab.kind === 'sub_sessions',
        )
        .map((tab) => (
          <div key={tab.id} className="h-full" hidden={tab.id !== activeTabId}>
            <SubSessionsOverviewTabHost
              tab={tab}
              active={tab.id === activeTabId}
              context={context}
              onClose={() => onCloseTab(tab.id)}
            />
          </div>
        ))}
    </>
  );
}
