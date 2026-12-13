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
import {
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
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
} from './managed-agent-provider';
import type { ManagedToolResultReader } from './managed-tool-result-types';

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
  compression?: ContextCompressionControls;
  contextRevision?: string;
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
}

const DRAWER_WIDTH_CLASSES =
  'shadow-2xl data-[vaul-drawer-direction=right]:w-[min(520px,calc(100vw-16px))] data-[vaul-drawer-direction=right]:sm:max-w-[520px] data-[vaul-drawer-direction=left]:w-[min(520px,calc(100vw-16px))] data-[vaul-drawer-direction=left]:sm:max-w-[520px]';
const DRAWER_FULLSCREEN_CLASSES =
  'data-[vaul-drawer-direction=right]:w-full data-[vaul-drawer-direction=right]:sm:max-w-none data-[vaul-drawer-direction=right]:rounded-none data-[vaul-drawer-direction=right]:border-0 data-[vaul-drawer-direction=right]:pt-[env(safe-area-inset-top)] data-[vaul-drawer-direction=right]:pr-[env(safe-area-inset-right)] data-[vaul-drawer-direction=right]:pb-[env(safe-area-inset-bottom)] data-[vaul-drawer-direction=right]:pl-[env(safe-area-inset-left)] data-[vaul-drawer-direction=left]:w-full data-[vaul-drawer-direction=left]:sm:max-w-none data-[vaul-drawer-direction=left]:rounded-none data-[vaul-drawer-direction=left]:border-0 data-[vaul-drawer-direction=left]:pt-[env(safe-area-inset-top)] data-[vaul-drawer-direction=left]:pr-[env(safe-area-inset-right)] data-[vaul-drawer-direction=left]:pb-[env(safe-area-inset-bottom)] data-[vaul-drawer-direction=left]:pl-[env(safe-area-inset-left)]';

export function ManagedRightPanel({
  reader,
  provider,
  capabilities,
  running,
  sessionId,
  clientId,
  compression,
  contextRevision,
  initialItemId,
  openRequestId,
  initialKind,
  onClose,
  restoreFocus,
  floating = false,
}: ManagedRightPanelProps) {
  const { t, language } = useI18n();
  const diagnosticsText = useManagedDiagnosticsText();
  const canDock = useIsLargeScreen('(min-width: 1001px)') && !floating;
  const [tabs, setTabs] = useState<ManagedRightPanelTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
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
                  />
                ) : null,
            },
          ]
        : []),
      // S3–S8: add one contribution per slice here, from its own module.
    ],
    [t, diagnosticsText, reader, capabilities, provider],
  );

  const openTab = useCallback(
    (kind: string, itemId?: string) => {
      const contribution = contributions.find((entry) => entry.kind === kind);
      if (!contribution) return;
      const id = contribution.tabId(itemId);
      setTabs((current) =>
        current.some((tab) => tab.id === id)
          ? current
          : [...current, { id, kind, itemId }],
      );
      setActiveTabId(id);
    },
    [contributions],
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
    const index = tabs.findIndex((tab) => tab.id === tabId);
    const next = tabs.filter((tab) => tab.id !== tabId);
    setTabs(next);
    if (activeTabId === tabId) {
      setActiveTabId(
        next.length > 0
          ? (next[Math.min(index, next.length - 1)]?.id ?? null)
          : null,
      );
    }
  };

  // A capability can drop while its tab is open (summary reload); the
  // contribution then leaves the list, so derive the visible tab set from it.
  const visibleTabs = tabs.filter((tab) =>
    contributions.some((entry) => entry.kind === tab.kind),
  );
  const tabDescriptors: RightPanelTabDescriptor[] = visibleTabs.map((tab) => {
    const contribution = contributions.find((entry) => entry.kind === tab.kind);
    return {
      id: tab.id,
      title: contribution?.title ?? tab.id,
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
  const activeContribution = contributions.find(
    (entry) => entry.kind === activeTab?.kind,
  );

  const shell = (
    <RightPanelShell
      tabs={tabDescriptors}
      activeTabId={activeTab?.id ?? null}
      onSelectTab={setActiveTabId}
      onCloseTab={closeTab}
      menuEntries={menuEntries}
      emptyActions={emptyActions}
      variant={canDock ? 'docked' : 'drawer'}
      fullscreen={fullscreen}
      onToggleFullscreen={
        canDock ? undefined : () => setFullscreen((value) => !value)
      }
      onClose={() => {
        restoreFocus?.();
        onClose();
      }}
    >
      {activeTab && activeContribution
        ? activeContribution.render(activeTab, host)
        : null}
    </RightPanelShell>
  );

  if (canDock) return shell;
  return (
    <Drawer
      open
      direction={languageDirection(language) === 'rtl' ? 'left' : 'right'}
      shouldScaleBackground={false}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DrawerContent
        overlayProps={{ className: 'bg-black/35 backdrop-blur-[1px]' }}
        className={
          fullscreen ? DRAWER_FULLSCREEN_CLASSES : DRAWER_WIDTH_CLASSES
        }
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          restoreFocus?.();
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
