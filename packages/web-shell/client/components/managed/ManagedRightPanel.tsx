/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { GaugeIcon, LayersIcon, PackageIcon } from 'lucide-react';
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
import { ManagedToolResultsTab } from './ManagedToolResultsTab';
import { ManagedUsageTab } from './ManagedUsageTab';
import { useManagedDiagnosticsText } from './managed-diagnostics-messages';
import { managedTrajectoryContribution } from '../../trajectory/managed-trajectory-contribution';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
} from './managed-agent-provider';
import type { ManagedToolResultReader } from './managed-tool-result-types';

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
  provider: ManagedAgentProvider;
  /** Session capability flags for contribution gating; absent while loading. */
  capabilities?: ManagedAgentSessionSummary['capabilities'];
  /** Whether the session is running, for contribution polling cadence. */
  running: boolean;
  sessionId: string;
  clientId: string;
  currentModel?: string;
  compression?: ContextCompressionControls;
  contextRevision?: string;
  /** True while this keep-alive tab is the visible active tab. */
  active?: boolean;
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
  provider: ManagedAgentProvider;
  capabilities?: ManagedAgentSessionSummary['capabilities'];
  running: boolean;
  sessionId: string;
  clientId: string;
  currentModel?: string;
  compression?: ContextCompressionControls;
  contextRevision?: string;
  initialItemId?: string;
  /** Monotonic request token so re-requesting the same item refocuses or reopens its tab. */
  openRequestId?: number;
  /** Contribution kind to open on mount; defaults to tool_results. */
  initialKind?: string;
  onClose: () => void;
  restoreFocus?: () => void;
  /** Render as a drawer even on large screens (the wide task panel owns the dock). */
  floating?: boolean;
  /** Keep mounted across transient page-hide dips; portaled drawer closes visually while false. */
  interactive?: boolean;
}

export function ManagedRightPanel({
  reader,
  provider,
  capabilities,
  running,
  sessionId,
  clientId,
  currentModel,
  compression,
  contextRevision,
  initialItemId,
  openRequestId,
  initialKind,
  onClose,
  restoreFocus,
  floating = false,
  interactive = true,
}: ManagedRightPanelProps) {
  const { t, language } = useI18n();
  const diagnosticsText = useManagedDiagnosticsText();
  const canDock = useIsLargeScreen('(min-width: 1001px)') && !floating;
  const [tabs, setTabs] = useState<ManagedRightPanelTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  // Every open tab body stays mounted (keep-alive), so bound how many a single
  // session can accumulate: past the cap, evict the least-recently-used
  // inactive tab. Daemon bounds cross-session tab state at LRU 20; this is the
  // in-session analogue for mounted artifact lists and paged bytes. The map's
  // insertion order IS recency order (setBoundedMapEntry re-records on touch).
  const tabsRef = useRef<ManagedRightPanelTab[]>([]);
  const tabRecencyRef = useRef(new Map<string, true>());
  const touchTab = useCallback((id: string) => {
    setBoundedMapEntry(tabRecencyRef.current, id, true, MAX_OPEN_TABS);
  }, []);
  // Autofocus the drawer only when the panel genuinely opened as a drawer,
  // not on a docked -> floating hand-over triggered by opening the task panel.
  const mountedAsDrawerRef = useRef(!canDock);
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
    onClose();
    if (canDock) restoreFocus?.();
  }, [canDock, onClose, restoreFocus]);
  // Docked has no fullscreen toggle in S1; leaving drawer fullscreen must not
  // strand the docked panel in a fullscreen state it cannot exit.
  useEffect(() => {
    if (canDock) setFullscreen(false);
  }, [canDock]);
  const host: ManagedRightPanelHost = {
    reader,
    provider,
    capabilities,
    running,
    sessionId,
    clientId,
    currentModel,
    compression,
    contextRevision,
  };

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
                  <ManagedToolResultsTab
                    reader={panelHost.reader}
                    sessionId={panelHost.sessionId}
                    clientId={panelHost.clientId}
                    itemId={tab.itemId}
                  />
                ) : null,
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
      // S3–S8: add one contribution per slice here, from its own module.
      ...(typeof provider.getTranscript === 'function'
        ? [managedTrajectoryContribution(t)]
        : []),
    ],
    [t, diagnosticsText, reader, capabilities, provider],
  );

  const openTab = useCallback(
    (kind: string, itemId?: string) => {
      const contribution = contributions.find((entry) => entry.kind === kind);
      if (!contribution) return;
      const id = contribution.tabId(itemId);
      const current = tabsRef.current;
      const exists = current.some((tab) => tab.id === id);
      let next = exists ? current : [...current, { id, kind, itemId }];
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
    },
    [contributions, touchTab],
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
    openedInitialRef.current = {
      itemId: initialItemId,
      kind: initialKind,
      requestId: openRequestId,
    };
    openTab(initialKind ?? 'tool_results', initialItemId);
  }, [openTab, initialItemId, initialKind, openRequestId]);

  const closeTab = (tabId: string) => {
    // Read the mirror, not the render-time state: two closes dispatched in one
    // task must compose, not resurrect the first closed tab.
    const current = tabsRef.current;
    const index = current.findIndex((tab) => tab.id === tabId);
    // A second close of the same tab in one task (double click) must be a
    // no-op: the mirror no longer holds it, and a -1 index would otherwise
    // pick a bogus fallback instead of leaving the first close's neighbour.
    if (index === -1) return;
    const next = current.filter((tab) => tab.id !== tabId);
    tabsRef.current = next;
    tabRecencyRef.current.delete(tabId);
    setTabs(next);
    if (activeTabId === tabId) {
      const fallbackId =
        next.length > 0
          ? (next[Math.min(index, next.length - 1)]?.id ?? null)
          : null;
      // The neighbour the user lands on is a view too: refresh its recency so
      // it is not the next LRU victim.
      if (fallbackId) touchTab(fallbackId);
      setActiveTabId(fallbackId);
    }
  };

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
  const menuEntries: RightPanelMenuEntry[] = contributions.map(
    (contribution) => ({
      key: contribution.kind,
      icon: contribution.icon,
      label: contribution.title,
      onSelect: () => openTab(contribution.kind),
    }),
  );
  const emptyActions: RightPanelEmptyAction[] = contributions.map(
    (contribution) => ({
      key: contribution.kind,
      icon: contribution.icon,
      title: contribution.title,
      hint: contribution.hint,
      onSelect: () => openTab(contribution.kind),
    }),
  );
  const activeTab =
    visibleTabs.find((tab) => tab.id === activeTabId) ?? visibleTabs[0];

  const shell = (
    <RightPanelShell
      tabs={tabDescriptors}
      activeTabId={activeTab?.id ?? null}
      onSelectTab={selectTab}
      onCloseTab={closeTab}
      menuEntries={menuEntries}
      emptyActions={emptyActions}
      variant={canDock ? 'docked' : 'drawer'}
      fullscreen={fullscreen}
      onToggleFullscreen={
        canDock ? undefined : () => setFullscreen((value) => !value)
      }
      tabpanelAccessibility
      onClose={closePanel}
    >
      {tabs.map((tab) => {
        const contribution = contributions.find(
          (entry) => entry.kind === tab.kind,
        );
        if (!contribution) return null;
        const isActive = tab.id === activeTab?.id;
        return (
          <div key={tab.id} className="h-full" hidden={!isActive}>
            {contribution.render(tab, { ...host, active: isActive })}
          </div>
        );
      })}
    </RightPanelShell>
  );

  if (canDock) return shell;
  return (
    <Drawer
      open={interactive}
      autoFocus={mountedAsDrawerRef.current}
      direction={languageDirection(language) === 'rtl' ? 'left' : 'right'}
      shouldScaleBackground={false}
      onOpenChange={(open) => {
        if (!open) {
          closingRef.current = true;
          onClose();
        }
      }}
    >
      <DrawerContent
        overlayProps={{ className: 'bg-black/35 backdrop-blur-[1px]' }}
        className={
          fullscreen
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
          if (!fullscreen) return;
          event.preventDefault();
          setFullscreen(false);
        }}
      >
        <DrawerTitle className="sr-only">{t('common.rightPanel')}</DrawerTitle>
        <div className="flex min-h-0 flex-1">{shell}</div>
      </DrawerContent>
    </Drawer>
  );
}
