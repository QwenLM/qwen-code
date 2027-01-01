/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  FileDiffIcon,
  FolderIcon,
  GaugeIcon,
  LayersIcon,
  ListIcon,
  PackageIcon,
  TerminalSquareIcon,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useIsLargeScreen } from '../../hooks/useIsLargeScreen';
import type { ContextCompressionControls } from '../../hooks/useContextUsageControls';
import { languageDirection, useI18n } from '../../i18n';
import { setBoundedMapEntry } from '../../utils/bounded-map';
import {
  RIGHT_PANEL_DRAWER_FULLSCREEN_CLASSES,
  RIGHT_PANEL_DRAWER_WIDTH_CLASSES,
  RightPanelShell,
  type RightPanelEmptyAction,
  type RightPanelMenuEntry,
  type RightPanelTabDescriptor,
} from '../right-panel/RightPanelShell';
import shellStyles from '../artifacts/ArtifactPanel.module.css';
import { Drawer, DrawerContent, DrawerTitle } from '../ui/drawer';
import { ManagedContextUsagePanel } from './ManagedContextUsagePanel';
import { ManagedFilesTab } from './ManagedFilesTab';
import { ManagedTerminalPanel } from './ManagedTerminalPanel';
import {
  TableComposerProvider,
  type TableComposer,
} from '../table-selection/TableSelectionAction';
import { ManagedToolResultCatalog } from './ManagedToolResultCatalog';
import { ManagedToolResultsTab } from './ManagedToolResultsTab';
import { ManagedUsageTab } from './ManagedUsageTab';
import { shelfMessages } from '../messages/result-shelf-messages';
import type { Message } from '../../adapters/types';
import { useManagedDiagnosticsText } from './managed-diagnostics-messages';
import {
  readPersistedManagedPanelSession,
  useManagedRightPanelLayout,
  writePersistedManagedPanelSession,
  type ManagedPanelFiles,
  type ManagedRightPanelLayout,
} from './use-managed-right-panel-layout';
import type { TraceUrlBuilder } from '../artifacts/tool-phase-detail';
import { managedTrajectoryContribution } from '../../trajectory/managed-trajectory-contribution';
import type { ManagedTrajectoryNavigation } from '../../trajectory/use-managed-trajectory-navigation';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
} from './managed-agent-provider';
import type { ManagedToolResultReader } from './managed-tool-result-types';
import { useRightPanelPluginExtensions } from '../../plugins/RightPanelSlots';

const MAX_OPEN_TABS = 20;

/**
 * Managed consumer of the shared right-panel shell. Tab state belongs to the
 * mounted session (the page remounts this component per session and closes it
 * on session switch), so a tab never borrows another session's data.
 *
 * Extension contract (S3–S8): each slice owns its data layer and tab content
 * in its own module and adds exactly one contribution to the list below — one
 * import plus one array entry. Contributions gate on capabilities/provider
 * fields, never on host mode; they receive the neutral Managed host and must
 * not call daemon APIs. No placeholder entries are added ahead of time.
 */

export interface ManagedRightPanelHost {
  reader?: ManagedToolResultReader;
  tableComposer?: TableComposer;
  provider: ManagedAgentProvider;
  /** Session capability flags for contribution gating; absent while loading. */
  capabilities?: ManagedAgentSessionSummary['capabilities'];
  /** Loaded session messages for metadata-only projections. */
  messages?: readonly Message[];
  /** Opens an item-scoped tool-result viewer for a catalog entry. */
  openToolResult?: (itemId: string) => void;
  /** Host transcript readiness so the catalog suppresses premature empty copy. */
  transcriptState?: 'loading' | 'ready' | 'error';
  /** Whether the session is running, for contribution polling cadence. */
  running: boolean;
  sessionId: string;
  clientId: string;
  currentModel?: string;
  compression?: ContextCompressionControls;
  contextRevision?: string;
  /** Bidirectional chat <-> trajectory navigation bridge for this session. */
  trajectoryNavigation?: ManagedTrajectoryNavigation;
  /** True while this keep-alive tab is the visible active tab. */
  active?: boolean;
  /** Optional host callback mapping a validated W3C traceId to an http(s) URL. */
  buildTraceUrl?: TraceUrlBuilder;
}

export interface ManagedRightPanelTab {
  id: string;
  kind: string;
  itemId?: string;
}

export interface ManagedRightPanelContribution {
  kind: string;
  title: string;
  hint: string;
  icon: ReactNode;
  tabId: (itemId?: string) => string;
  render: (tab: ManagedRightPanelTab, host: ManagedRightPanelHost) => ReactNode;
}

export interface ManagedRightPanelProps {
  reader?: ManagedToolResultReader;
  tableComposer?: TableComposer;
  files?: ManagedPanelFiles;
  provider: ManagedAgentProvider;
  capabilities?: ManagedAgentSessionSummary['capabilities'];
  messages?: readonly Message[];
  transcriptState?: 'loading' | 'ready' | 'error';
  running: boolean;
  sessionId: string;
  clientId: string;
  currentModel?: string;
  compression?: ContextCompressionControls;
  contextRevision?: string;
  trajectoryNavigation?: ManagedTrajectoryNavigation;
  initialItemId?: string;
  /** Monotonic request token so re-requesting the same item refocuses or reopens its tab. */
  openRequestId?: number;
  /** Contribution kind to open on mount; defaults to tool_results. */
  initialKind?: string;
  /** Select a result inside the panel without replacing its external focus target. */
  onOpenResult?: (itemId: string) => void;
  onClose: () => void;
  restoreFocus?: () => void;
  /** Render as a drawer even on large screens (the wide task panel owns the dock). */
  floating?: boolean;
  /** Keep mounted across transient page-hide dips; portaled drawer closes visually while false. */
  interactive?: boolean;
  /** Persist open tabs and active tab in localStorage for session reload restoration. */
  persistSessionState?: boolean;
  /** Host-managed docked width/fullscreen layout state (falls back to local state). */
  layout?: ManagedRightPanelLayout;
  /** Session-scoped terminal id when the terminal contribution is opened. */
  terminalId?: string;
  /** Lazily allocates or returns the session's stable terminal id. */
  ensureTerminalId?: () => string;
  /** Invoked when the user explicitly closes the Terminal tab and releases the PTY. */
  onTerminalReleased?: () => void;
  /** Optional host callback mapping a validated W3C traceId to an http(s) URL. */
  buildTraceUrl?: TraceUrlBuilder;
  /** Opens the existing read-only workspace Git change view for this session. */
  onOpenChanges?: (trigger: HTMLButtonElement | null) => void;
}

function fallbackTerminalId(): string {
  if (
    typeof crypto !== 'undefined' &&
    typeof crypto.randomUUID === 'function'
  ) {
    return crypto.randomUUID();
  }
  return `term-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function ManagedRightPanel({
  reader,
  tableComposer,
  files,
  provider,
  capabilities,
  messages,
  transcriptState,
  running,
  sessionId,
  clientId,
  currentModel,
  compression,
  contextRevision,
  trajectoryNavigation,
  initialItemId,
  openRequestId,
  initialKind,
  onOpenResult,
  onClose,
  restoreFocus,
  floating = false,
  interactive = true,
  persistSessionState = false,
  layout,
  terminalId,
  ensureTerminalId,
  onTerminalReleased,
  buildTraceUrl,
  onOpenChanges,
}: ManagedRightPanelProps) {
  const { t, language } = useI18n();
  const isRtl = languageDirection(language) === 'rtl';
  const diagnosticsText = useManagedDiagnosticsText();
  const canDock = useIsLargeScreen('(min-width: 1001px)') && !floating;
  const fallbackContainerRef = useRef<HTMLDivElement | null>(null);
  const menuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const localLayout = useManagedRightPanelLayout({
    containerRef: fallbackContainerRef,
    interactive,
    isRtl,
    active: true,
  });
  const panelLayout = layout ?? localLayout;
  const sessionKey = `${provider.storageKey}:${sessionId}`;
  const persistedInitial = useMemo(
    () =>
      persistSessionState
        ? readPersistedManagedPanelSession(sessionKey)
        : undefined,
    [persistSessionState, sessionKey],
  );
  const [tabs, setTabs] = useState<ManagedRightPanelTab[]>(() =>
    persistedInitial ? [...persistedInitial.tabs] : [],
  );
  const [activeTabId, setActiveTabId] = useState<string | null>(
    () => persistedInitial?.activeTabId ?? null,
  );
  // An explicit open supersedes the restored selection. Do not activate the
  // old viewer for one render while the open effect selects the requested tab.
  const hasExplicitTarget = Boolean(initialKind || initialItemId);
  const [initialTargetPending, setInitialTargetPending] = useState(
    hasExplicitTarget && Boolean(persistedInitial?.tabs.length),
  );
  const [activeTabFocusRequest, setActiveTabFocusRequest] = useState(0);
  // Opened tab bodies stay mounted (keep-alive), so bound how many a single
  // session can accumulate: past the cap, evict the least-recently-used
  // inactive tab. Daemon bounds cross-session tab state at LRU 20; this is the
  // in-session analogue for mounted artifact lists and paged bytes. The map's
  // insertion order IS recency order (setBoundedMapEntry re-records on touch).
  const tabsRef = useRef<ManagedRightPanelTab[]>(tabs);
  tabsRef.current = tabs;
  const activeTabIdRef = useRef<string | null>(activeTabId);
  activeTabIdRef.current = activeTabId;
  const tabRecencyRef = useRef(
    new Map<string, true>(tabs.map((tab) => [tab.id, true] as const)),
  );
  const terminalReleaseRef = useRef<(() => void) | null>(null);
  const localTerminalIdRef = useRef<string | undefined>(terminalId);
  if (terminalId) localTerminalIdRef.current = terminalId;
  const resolveTerminalId = useCallback(() => {
    const allocated = ensureTerminalId?.();
    if (allocated) {
      localTerminalIdRef.current = allocated;
      return allocated;
    }
    if (!localTerminalIdRef.current) {
      localTerminalIdRef.current = fallbackTerminalId();
    }
    return localTerminalIdRef.current;
  }, [ensureTerminalId]);
  const touchTab = useCallback((id: string) => {
    setBoundedMapEntry(tabRecencyRef.current, id, true, MAX_OPEN_TABS);
  }, []);
  // Autofocus the drawer only when the panel genuinely opened as a drawer,
  // not on a docked -> floating hand-over triggered by opening the task panel.
  const mountedAsDrawerRef = useRef(!canDock);
  const prevCanDockRef = useRef(canDock);
  useEffect(() => {
    const prev = prevCanDockRef.current;
    prevCanDockRef.current = canDock;
    if (!prev && canDock) {
      panelLayout.setFullscreen(false);
    }
  }, [canDock, panelLayout]);
  // Distinguish real panel close (including an external host toggle unmounting
  // this component) from a floating -> docked hand-over or an interactive dip,
  // both of which keep ManagedRightPanel mounted while Radix FocusScope unmounts.
  const closingRef = useRef(false);
  const unmountedRef = useRef(false);
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
    };
  }, []);
  useEffect(() => {
    if (!canDock) closingRef.current = false;
  }, [canDock]);
  const closePanel = useCallback(() => {
    closingRef.current = true;
    panelLayout.setFullscreen(false);
    if (persistSessionState) {
      writePersistedManagedPanelSession(sessionKey, {
        open: false,
        tabs: tabsRef.current,
        activeTabId: activeTabIdRef.current,
      });
    }
    onClose();
    if (canDock) restoreFocus?.();
  }, [
    canDock,
    onClose,
    panelLayout,
    persistSessionState,
    restoreFocus,
    sessionKey,
  ]);
  const host: ManagedRightPanelHost = {
    reader,
    tableComposer,
    provider,
    capabilities,
    messages,
    transcriptState,
    running,
    sessionId,
    clientId,
    currentModel,
    compression,
    contextRevision,
    trajectoryNavigation,
    buildTraceUrl,
  };
  const hasOpenTerminalTab = tabs.some((tab) => tab.kind === 'terminal');

  const contributions = useMemo<ManagedRightPanelContribution[]>(
    () => [
      ...(reader !== undefined
        ? [
            {
              kind: 'tool_results',
              title: t('managed.result.outputs'),
              hint: t('managed.result.description'),
              icon: (
                <PackageIcon
                  className={shellStyles.tabIconSvg}
                  strokeWidth={1.6}
                />
              ),
              tabId: (itemId?: string) => `tool_results:${itemId ?? 'all'}`,
              render: (
                tab: ManagedRightPanelTab,
                panelHost: ManagedRightPanelHost,
              ) =>
                panelHost.reader ? (
                  <TableComposerProvider
                    value={panelHost.tableComposer}
                    blocked={!panelHost.active}
                  >
                    <ManagedToolResultsTab
                      active={panelHost.active}
                      reader={panelHost.reader}
                      sessionId={panelHost.sessionId}
                      clientId={panelHost.clientId}
                      itemId={tab.itemId}
                    />
                  </TableComposerProvider>
                ) : null,
            },
          ]
        : []),
      ...(reader !== undefined && messages !== undefined
        ? [
            {
              kind: 'tool_result_catalog',
              title: shelfMessages[language].title,
              hint: t('managed.result.description'),
              icon: (
                <ListIcon
                  className={shellStyles.tabIconSvg}
                  strokeWidth={1.6}
                />
              ),
              tabId: () => 'tool_result_catalog',
              render: (
                _tab: ManagedRightPanelTab,
                panelHost: ManagedRightPanelHost,
              ) => (
                <ManagedToolResultCatalog
                  active={panelHost.active ?? true}
                  transcriptState={panelHost.transcriptState}
                  messages={panelHost.messages ?? []}
                  sessionId={panelHost.sessionId}
                  onOpenResult={(itemId) => panelHost.openToolResult?.(itemId)}
                />
              ),
            },
          ]
        : []),
      // S4: one contribution, gated on the diagnostics capability/provider.
      ...(capabilities?.diagnostics && provider.diagnostics
        ? [
            {
              kind: 'usage',
              title: t('tokenUsage.title'),
              hint: t('tokenUsage.open'),
              icon: (
                <GaugeIcon
                  className={shellStyles.tabIconSvg}
                  strokeWidth={1.6}
                />
              ),
              tabId: () => 'usage',
              render: (
                _tab: ManagedRightPanelTab,
                panelHost: ManagedRightPanelHost,
              ) =>
                panelHost.provider.diagnostics ? (
                  <ManagedUsageTab
                    diagnostics={panelHost.provider.diagnostics}
                    sessionId={panelHost.sessionId}
                    clientId={panelHost.clientId}
                    currentModel={panelHost.currentModel}
                    active={panelHost.active}
                    running={panelHost.running}
                    revision={panelHost.contextRevision}
                    componentTimingsEnabled={
                      panelHost.capabilities?.componentTimings === true
                    }
                  />
                ) : null,
            },
          ]
        : []),
      // S5: one contribution, gated on the diagnostics capability/provider.
      ...(capabilities?.diagnostics && provider.diagnostics
        ? [
            {
              kind: 'context',
              title: t('contextUsage.title'),
              hint: diagnosticsText('contextTabHint'),
              icon: (
                <LayersIcon
                  className={shellStyles.tabIconSvg}
                  strokeWidth={1.6}
                />
              ),
              tabId: () => 'context:usage',
              render: (
                _tab: ManagedRightPanelTab,
                panelHost: ManagedRightPanelHost,
              ) =>
                panelHost.provider.diagnostics ? (
                  <ManagedContextUsagePanel
                    provider={panelHost.provider.diagnostics}
                    sessionId={panelHost.sessionId}
                    clientId={panelHost.clientId}
                    compression={panelHost.compression}
                    revision={panelHost.contextRevision}
                    active={panelHost.active}
                  />
                ) : null,
            },
          ]
        : []),
      ...(files &&
      files.api === provider.workspaceFiles &&
      files.sessionId === sessionId &&
      (files.readOnly || capabilities?.workspaceTurns === true)
        ? [
            {
              kind: 'files',
              title: t('files.title'),
              hint: files.readOnly
                ? t('sidebar.workspaceReadOnly')
                : t('files.description'),
              icon: (
                <FolderIcon
                  className={shellStyles.tabIconSvg}
                  strokeWidth={1.6}
                />
              ),
              tabId: () => 'files',
              render: (
                _tab: ManagedRightPanelTab,
                panelHost: ManagedRightPanelHost,
              ) => (
                <ManagedFilesTab
                  key={`${files.key}:${panelHost.clientId}`}
                  api={files.api}
                  sessionId={panelHost.sessionId}
                  clientId={panelHost.clientId}
                  readOnly={files.readOnly}
                  draftKey={
                    files.readOnly
                      ? undefined
                      : `${files.key}:${panelHost.clientId}`
                  }
                />
              ),
            },
          ]
        : []),
      // S3–S8: add one contribution per slice here, from its own module.
      ...(typeof provider.getTranscript === 'function'
        ? [managedTrajectoryContribution(t)]
        : []),
      // Terminal contribution: stays mounted across transient capability dips
      // while the tab is open so a polling blip never releases a live PTY.
      ...(provider.terminal &&
      (capabilities?.terminal === true || hasOpenTerminalTab)
        ? [
            {
              kind: 'terminal',
              title: t('terminal.title'),
              hint: t('terminal.title'),
              icon: (
                <TerminalSquareIcon
                  className={shellStyles.tabIconSvg}
                  strokeWidth={1.6}
                />
              ),
              tabId: () => 'terminal',
              render: (
                _tab: ManagedRightPanelTab,
                panelHost: ManagedRightPanelHost,
              ) =>
                panelHost.provider.terminal ? (
                  <ManagedTerminalPanel
                    terminal={panelHost.provider.terminal}
                    sessionId={panelHost.sessionId}
                    terminalId={resolveTerminalId()}
                    clientId={panelHost.clientId}
                    embedded
                    active={panelHost.active}
                    releaseOnUnmount={false}
                    onRegisterRelease={(release) => {
                      terminalReleaseRef.current = release;
                    }}
                    onClose={() => closeTabRef.current('terminal')}
                    restoreFocus={() => restoreFocus?.()}
                  />
                ) : null,
            },
          ]
        : []),
    ],
    [
      t,
      language,
      diagnosticsText,
      reader,
      messages,
      files,
      sessionId,
      capabilities,
      provider,
      hasOpenTerminalTab,
      resolveTerminalId,
      restoreFocus,
    ],
  );

  const openTab = useCallback(
    (kind: string, itemId?: string, focusTab = false) => {
      const contribution = contributions.find((entry) => entry.kind === kind);
      if (!contribution) return;
      if (contribution.kind === 'terminal') {
        resolveTerminalId();
      }
      const id = contribution.tabId(itemId);
      const current = tabsRef.current;
      const exists = current.some((tab) => tab.id === id);
      let next = exists
        ? current
        : [...current, { id, kind: contribution.kind, itemId }];
      if (!exists && next.length > MAX_OPEN_TABS) {
        // Oldest map key is the LRU victim; the active tab is always touched
        // last, so it is never the oldest. Eviction stays outside the state
        // updater to keep the updater pure.
        const victim = tabRecencyRef.current.keys().next().value;
        if (victim !== undefined) {
          next = next.filter((tab) => tab.id !== victim);
        }
      }
      tabsRef.current = next;
      setTabs(next);
      touchTab(id);
      setActiveTabId(id);
      if (focusTab) setActiveTabFocusRequest((value) => value + 1);
    },
    [contributions, resolveTerminalId, touchTab],
  );

  const openToolResult = useCallback(
    (itemId: string) => openTab('tool_results', itemId, true),
    [openTab],
  );

  const selectTab = useCallback(
    (id: string) => {
      touchTab(id);
      setActiveTabId(id);
    },
    [touchTab],
  );

  // Open on mount, when the requested scope changes, or when the host issues a
  // new open request for the same scope — not when a lazy catalog rebuilds `t`
  // (and thus openTab), which would yank the user's active tab back.
  const openedInitialRef = useRef<
    { itemId?: string; kind?: string; requestId?: number } | undefined
  >(undefined);
  useEffect(() => {
    const opened = openedInitialRef.current;
    if (
      opened &&
      opened.itemId === initialItemId &&
      opened.kind === initialKind &&
      opened.requestId === openRequestId
    )
      return;
    const hasRestoredVisible =
      !opened &&
      tabsRef.current.some((tab) =>
        contributions.some((entry) => entry.kind === tab.kind),
      );
    openedInitialRef.current = {
      itemId: initialItemId,
      kind: initialKind,
      requestId: openRequestId,
    };
    if (!hasExplicitTarget && hasRestoredVisible) return;
    openTab(initialKind ?? 'tool_results', initialItemId, hasExplicitTarget);
    setInitialTargetPending(false);
  }, [
    contributions,
    hasExplicitTarget,
    openTab,
    initialItemId,
    initialKind,
    openRequestId,
  ]);

  const closeTab = useCallback(
    (tabId: string) => {
      // Read the mirror, not the render-time state: two closes dispatched in one
      // task must compose, not resurrect the first closed tab.
      const current = tabsRef.current;
      const index = current.findIndex((tab) => tab.id === tabId);
      // A second close of the same tab in one task (double click) must be a
      // no-op: the mirror no longer holds it, and a -1 index would otherwise
      // pick a bogus fallback instead of leaving the first close's neighbour.
      if (index === -1) return;
      const closing = current[index];
      if (closing?.kind === 'trajectory') {
        // Closing the active Tab unmounts ManagedTrajectoryView without its
        // active-effect cleanup; cancel any unspent jump so reopening a
        // Trajectory Tab later never replays an obsolete target.
        trajectoryNavigation?.consume();
      }
      if (closing?.kind === 'terminal') {
        // Explicit terminal tab close releases the remote PTY and discards
        // the cached terminalId so a future open starts a fresh shell.
        terminalReleaseRef.current?.();
        terminalReleaseRef.current = null;
        localTerminalIdRef.current = undefined;
        onTerminalReleased?.();
      }
      const next = current.filter((tab) => tab.id !== tabId);
      tabsRef.current = next;
      tabRecencyRef.current.delete(tabId);
      setTabs(next);
      if (activeTabIdRef.current === tabId) {
        const fallbackId =
          next.length > 0
            ? (next[Math.min(index, next.length - 1)]?.id ?? null)
            : null;
        // The neighbour the user lands on is a view too: refresh its recency so
        // it is not the next LRU victim.
        if (fallbackId) touchTab(fallbackId);
        setActiveTabId(fallbackId);
      }
    },
    [onTerminalReleased, touchTab, trajectoryNavigation],
  );
  const closeTabRef = useRef(closeTab);
  closeTabRef.current = closeTab;

  // A capability can drop while its tab is open (summary reload); the
  // contribution then leaves the list, so derive the visible tab set from it.
  const visibleTabs = tabs.filter((tab) =>
    contributions.some((entry) => entry.kind === tab.kind),
  );
  const tabDescriptors: RightPanelTabDescriptor[] = visibleTabs.map((tab) => {
    const contribution = contributions.find((entry) => entry.kind === tab.kind);
    const baseTitle = contribution?.title ?? tab.id;
    return {
      id: tab.id,
      title: tab.itemId ? `${baseTitle} · ${tab.itemId}` : baseTitle,
      icon: contribution?.icon,
    };
  });
  // Unlike the daemon add menu (which opens fresh tabs and hides open kinds),
  // managed entries focus-or-open idempotently, so every available
  // contribution stays listed.
  const changesIcon = (
    <FileDiffIcon className={shellStyles.tabIconSvg} strokeWidth={1.6} />
  );
  const changesHint = `${t('branchPicker.label')} · ${t('sidebar.workspaceDiff')} (${t('sidebar.workspaceReadOnly')})`;
  const menuEntries: RightPanelMenuEntry[] = [
    ...contributions.map((contribution) => ({
      key: contribution.kind,
      icon: contribution.icon,
      label: contribution.title,
      onSelect: () => openTab(contribution.kind, undefined, true),
    })),
    ...(onOpenChanges
      ? [
          {
            key: 'changes',
            icon: changesIcon,
            label: t('gitDiff.title'),
            onSelect: () => onOpenChanges(menuTriggerRef.current),
          },
        ]
      : []),
  ];
  const activeTab =
    visibleTabs.find((tab) => tab.id === activeTabId) ?? visibleTabs[0];
  const pluginPanel = useRightPanelPluginExtensions({
    builtinTabs: visibleTabs,
    builtinActiveTabId: activeTab?.id ?? null,
    currentSessionId: sessionId,
    resetKey: sessionKey,
    onSelectBuiltinTab: selectTab,
    onCloseBuiltinTab: closeTab,
    onClosePanel: closePanel,
  });
  const allMenuEntries: RightPanelMenuEntry[] = [
    ...menuEntries,
    ...pluginPanel.pluginMenuEntries,
  ];
  const emptyActions: RightPanelEmptyAction[] = [
    ...contributions.map((contribution) => ({
      key: contribution.kind,
      icon: contribution.icon,
      title: contribution.title,
      hint: contribution.hint,
      onSelect: () => openTab(contribution.kind, undefined, true),
    })),
    ...(onOpenChanges
      ? [
          {
            key: 'changes',
            icon: changesIcon,
            title: t('gitDiff.title'),
            hint: changesHint,
            onSelect: () => onOpenChanges(null),
          },
        ]
      : []),
    ...pluginPanel.pluginEmptyActions,
  ];

  useEffect(() => {
    if (!persistSessionState || closingRef.current) return;
    writePersistedManagedPanelSession(sessionKey, {
      open: true,
      tabs,
      activeTabId: activeTab?.id ?? activeTabId,
    });
  }, [activeTab?.id, activeTabId, persistSessionState, sessionKey, tabs]);

  const resizeHandle =
    canDock && !panelLayout.fullscreen ? (
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={t('common.rightPanel')}
        aria-valuemin={panelLayout.minWidth}
        aria-valuemax={panelLayout.maxWidth}
        aria-valuenow={panelLayout.width}
        tabIndex={0}
        onPointerDown={panelLayout.startResize}
        onKeyDown={panelLayout.handleResizeKeyDown}
        style={{
          position: 'absolute',
          top: 0,
          bottom: 0,
          insetInlineStart: -3,
          width: 6,
          cursor: 'col-resize',
          zIndex: 10,
        }}
        className="bg-transparent transition-colors hover:bg-primary/30 focus-visible:bg-primary/40 focus-visible:outline-none"
      />
    ) : undefined;

  const shell = (
    <RightPanelShell
      tabs={[...tabDescriptors, ...pluginPanel.pluginTabDescriptors]}
      activeTabId={pluginPanel.effectiveActiveTabId}
      onSelectTab={pluginPanel.handleSelectTab}
      onCloseTab={pluginPanel.handleCloseTab}
      menuEntries={allMenuEntries}
      menuTriggerRef={menuTriggerRef}
      emptyActions={emptyActions}
      variant={canDock ? 'docked' : 'drawer'}
      panelWidth={
        canDock && !panelLayout.fullscreen ? panelLayout.width : undefined
      }
      fullscreen={panelLayout.fullscreen}
      onToggleFullscreen={panelLayout.toggleFullscreen}
      tabpanelAccessibility
      onClose={closePanel}
      focusActiveTabRequest={activeTabFocusRequest}
      resizeHandle={resizeHandle}
    >
      {tabs.map((tab) => {
        const contribution = contributions.find(
          (entry) => entry.kind === tab.kind,
        );
        if (!contribution) return null;
        const isActive =
          !pluginPanel.isPluginTabActive && tab.id === activeTab?.id;
        return (
          <div key={tab.id} className="h-full" hidden={!isActive}>
            {contribution.render(tab, {
              ...host,
              openToolResult: onOpenResult ?? openToolResult,
              active: interactive && isActive && !initialTargetPending,
            })}
          </div>
        );
      })}
      {pluginPanel.renderActivePluginTab()}
    </RightPanelShell>
  );

  if (canDock) {
    if (panelLayout.fullscreen) {
      return (
        <div
          ref={fallbackContainerRef}
          className="fixed inset-0 z-40 flex min-h-0 flex-col bg-background"
          role="dialog"
          aria-label={t('common.rightPanel')}
          data-managed-right-panel-fullscreen
        >
          {shell}
        </div>
      );
    }
    return shell;
  }
  return (
    <Drawer
      open={interactive}
      autoFocus={mountedAsDrawerRef.current}
      direction={isRtl ? 'left' : 'right'}
      shouldScaleBackground={false}
      onOpenChange={(open) => {
        if (!open) {
          closingRef.current = true;
          panelLayout.setFullscreen(false);
          if (persistSessionState) {
            writePersistedManagedPanelSession(sessionKey, {
              open: false,
              tabs: tabsRef.current,
              activeTabId: activeTabIdRef.current,
            });
          }
          onClose();
        }
      }}
    >
      <DrawerContent
        overlayProps={{ className: 'bg-black/35 backdrop-blur-[1px]' }}
        className={
          panelLayout.fullscreen
            ? RIGHT_PANEL_DRAWER_FULLSCREEN_CLASSES
            : RIGHT_PANEL_DRAWER_WIDTH_CLASSES
        }
        onCloseAutoFocus={(event) => {
          if (!closingRef.current && !unmountedRef.current) return;
          closingRef.current = false;
          if (!restoreFocus) return;
          event.preventDefault();
          restoreFocus();
        }}
        onEscapeKeyDown={(event) => {
          if (event.isComposing || event.keyCode === 229) {
            event.preventDefault();
            return;
          }
          if (!panelLayout.fullscreen) return;
          event.preventDefault();
          panelLayout.setFullscreen(false);
        }}
      >
        <DrawerTitle className="sr-only">{t('common.rightPanel')}</DrawerTitle>
        <div className="flex min-h-0 flex-1">{shell}</div>
      </DrawerContent>
    </Drawer>
  );
}
