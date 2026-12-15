/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { ChevronLeftIcon, ListChecksIcon } from 'lucide-react';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { AttentionQueueBar } from './AttentionQueueBar';
import { AttentionQueueDrawer } from './AttentionQueueDrawer';
import { PrTriagePanel } from './PrTriagePanel';
import { buildAttentionQueue, type AttentionItemKind } from './triage-model';
import { useLoadedWorkspaceSessions } from './use-triage-sessions';

export interface AttentionQueueCoordinatorProps {
  enabled: boolean;
  lockedWorkspaceCwd?: string;
  onOpenSession: (sessionId: string, workspaceCwd: string) => void;
  onOpenPrTriage?: () => void;
}

export function AttentionQueueCoordinator({
  enabled,
  lockedWorkspaceCwd,
  onOpenSession,
  onOpenPrTriage,
}: AttentionQueueCoordinatorProps) {
  const workspace = useWorkspace();
  const sessions = useLoadedWorkspaceSessions({
    enabled,
    lockedWorkspaceCwd,
  });
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [preferredKind, setPreferredKind] = useState<
    AttentionItemKind | undefined
  >(undefined);

  const items = useMemo(
    () =>
      enabled
        ? buildAttentionQueue(sessions, {
            workspaces: workspace.capabilities?.workspaces,
            fallbackWorkspaceCwd:
              lockedWorkspaceCwd ||
              workspace.workspaceCwd ||
              workspace.capabilities?.workspaceCwd,
          })
        : [],
    [
      enabled,
      lockedWorkspaceCwd,
      sessions,
      workspace.capabilities?.workspaceCwd,
      workspace.capabilities?.workspaces,
      workspace.workspaceCwd,
    ],
  );

  const handleOpenQueue = useCallback((kind?: AttentionItemKind) => {
    setPreferredKind(kind);
    setDrawerOpen(true);
  }, []);

  if (!enabled) return null;

  return (
    <>
      <AttentionQueueBar
        items={items}
        onOpenQueue={handleOpenQueue}
        onOpenPrTriage={onOpenPrTriage}
      />
      {(drawerOpen || items.length > 0) && (
        <AttentionQueueDrawer
          open={drawerOpen}
          onOpenChange={setDrawerOpen}
          items={items}
          preferredKind={preferredKind}
          onOpenSession={onOpenSession}
          onOpenPrTriage={onOpenPrTriage}
        />
      )}
    </>
  );
}

export interface PrTriageNavEntry {
  key: string;
  label: string;
  active: boolean;
  testId?: string;
  icon: ReactNode;
  onClick: () => void;
}

export function pushPrTriageNavEntry(
  entries: PrTriageNavEntry[],
  activePage: string,
  t: (key: string) => string,
  openNavigation: (open: (() => void) | undefined) => void,
  onOpenPrTriage: (() => void) | undefined,
): void {
  if (!onOpenPrTriage) return;
  entries.push({
    key: 'prTriage',
    label: t('triage.nav.prTriage'),
    active: activePage === 'prTriage',
    testId: 'sidebar-pr-triage-nav',
    icon: <ListChecksIcon size={16} strokeWidth={1.2} />,
    onClick: () => openNavigation(onOpenPrTriage),
  });
}

export interface PrTriageViewProps {
  active: boolean;
  lockedWorkspaceCwd?: string;
  onBack?: () => void;
  onOpenSession: (sessionId: string, workspaceCwd: string) => void;
  onCurrentSessionRemoved?: (removed: {
    sessionId: string;
    workspaceCwd: string;
  }) => unknown;
}

export function PrTriageView({
  active,
  lockedWorkspaceCwd,
  onBack,
  onOpenSession,
  onCurrentSessionRemoved,
}: PrTriageViewProps) {
  const { t } = useI18n();
  if (!active) return null;

  return (
    <div
      data-testid="pr-triage-page"
      className="absolute inset-0 z-20 flex flex-col overflow-hidden bg-background"
    >
      {onBack && (
        <div className="flex min-h-[46px] shrink-0 items-center gap-2.5 border-b border-border px-4 py-2 sm:px-5">
          <button
            type="button"
            onClick={onBack}
            aria-label={t('common.back')}
            title={t('common.back')}
            className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <ChevronLeftIcon
              size={18}
              className="rtl:-scale-x-100"
              aria-hidden="true"
            />
          </button>
          <div className="text-sm font-semibold text-foreground">
            {t('triage.panel.title')}
          </div>
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-6 sm:py-5">
        <PrTriagePanel
          lockedWorkspaceCwd={lockedWorkspaceCwd}
          hideTitle={Boolean(onBack)}
          onOpenSession={onOpenSession}
          onSessionArchived={(sessionId, workspaceCwd) => {
            void onCurrentSessionRemoved?.({ sessionId, workspaceCwd });
          }}
        />
      </div>
    </div>
  );
}
