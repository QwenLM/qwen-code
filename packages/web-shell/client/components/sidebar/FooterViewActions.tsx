/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReactNode } from 'react';
import { Columns2Icon, FolderKanbanIcon, LayoutGridIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import styles from './WebShellSidebar.module.css';

interface FooterViewActionsProps {
  railLayout: boolean;
  activePage: string;
  sessionsOverviewVisible?: boolean;
  workspacesOverviewVisible?: boolean;
  splitViewVisible?: boolean;
  daemonStatus: ReactNode;
  onOpenSessions: () => void;
  onOpenWorkspacesOverview: () => void;
  onOpenSplitView: () => void;
}

export function FooterViewActions({
  railLayout,
  activePage,
  sessionsOverviewVisible,
  workspacesOverviewVisible,
  splitViewVisible,
  daemonStatus,
  onOpenSessions,
  onOpenWorkspacesOverview,
  onOpenSplitView,
}: FooterViewActionsProps) {
  const { t } = useI18n();
  return (
    <>
      {sessionsOverviewVisible && (
        <button
          className={styles.collapseButton}
          type="button"
          title={t('sidebar.sessionsOverview')}
          aria-label={t('sidebar.sessionsOverview')}
          aria-current={
            railLayout && activePage === 'sessions' ? 'page' : undefined
          }
          onClick={onOpenSessions}
        >
          <LayoutGridIcon size={16} strokeWidth={1.2} />
          {railLayout && <span>{t('sidebar.sessionsOverview')}</span>}
        </button>
      )}
      {workspacesOverviewVisible && (
        <button
          className={styles.collapseButton}
          type="button"
          data-testid="footer-workspaces-overview"
          title={t('sidebar.manageWorkspaces')}
          aria-label={t('sidebar.manageWorkspaces')}
          aria-current={
            railLayout && activePage === 'workspaces' ? 'page' : undefined
          }
          onClick={onOpenWorkspacesOverview}
        >
          <FolderKanbanIcon size={16} strokeWidth={1.2} />
          {railLayout && <span>{t('sidebar.manageWorkspaces')}</span>}
        </button>
      )}
      {splitViewVisible && (
        <button
          className={styles.collapseButton}
          type="button"
          title={t('sidebar.splitView')}
          aria-label={t('sidebar.splitView')}
          onClick={onOpenSplitView}
        >
          <Columns2Icon size={16} strokeWidth={1.2} />
          {railLayout && <span>{t('sidebar.splitView')}</span>}
        </button>
      )}
      {daemonStatus}
    </>
  );
}
